// The step between "the review ended" and "the job is recorded done": decide what the review is
// worth on GitHub, write it if that is a private draft, and hand back what the store should record.
// `claimAndReview` calls it from one place and is the only caller of `store.finish`; this module
// never touches the store.
//
//   PanelResult ─ panelVerdict ─► verdict + findings (lenses that ran, files not opened, the chair's gate)
//   pull request ─ readPullDetails, readCommitMessages ─► facts, title, description, commits
//   the panel's diff ─ changedFilesOf, scanPreTrust ─► files, pre-trust scan
//        │
//        ▼  decidePublication (approval off: optIn = { approve: false, repositoryId: null })
//   silent │ draft │ needs-you(draft allowed) │ needs-you(no draft)
//        │
//        ├─ dry ──► decide and record only: a dry notification row, a history sentence; no writer is built
//        └─ live ─► draft / needs-you with draft: publish() ─► one createPendingReview
//                   everything else: no write, a notice (or nothing)
//
// The result is what `finish` records in one transaction: the notification row, the outcome row
// and a few fixed words. Nothing here ever calls submit, dismiss or delete on the writer, and every
// sentence is PRowlet's own: nothing from the model, the pull request or GitHub reaches one.

import { changedFilesOf } from './changedFiles.js'
import { countFindings } from './notifyEvent.js'
import {
  needsYouNotification,
  noFindingsNotification,
  dryDraftNotification,
  publisherNotification,
} from './notifications.js'
import type { NewNotification, NotifiedJob } from './notifications.js'
import { panelVerdict } from './panelVerdict.js'
import type { PanelResult } from './panelResult.js'
import { scanPreTrust } from './pretrust.js'
import type { PreTrustResult } from './pretrust.js'
import { NEEDS_YOU_SUMMARIES, decidePublication } from './publication-policy.js'
import type { Decision, PullFacts as PolicyFacts } from './publication-types.js'
import { publish } from './publisher.js'
import type { PublishFindings, PublishOutcome } from './publisher.js'
import {
  findPendingReview,
  readCommitMessages,
  readLivePull,
  readPullDetails,
} from './publishFacts.js'
import type { Sleep } from './publishFacts.js'
import type { DraftWriter } from './review-writer-types.js'
import type { GithubHttp, NewOutcome } from './watch-ports.js'
import type { HistoryEvent, ReviewJob, WatchState } from './watch-types.js'

export type PublishStepInput = {
  job: ReviewJob
  /** What the review panel concluded. */
  panel: PanelResult
  /** The unified diff the panel read: the changed files and the pre-trust scan are made from it. */
  diff: string
  /** The description and commit messages the panel's reviewer read, uncut: scanned as well as the fresh read. */
  pullText?: { body: string; commitMessages: readonly string[] }
  dry: boolean
  /** The watcher's state: the signed-in login, the owner's teams, the pause switch. */
  state: Pick<WatchState, 'login' | 'teamIds' | 'paused'>
  notified: NotifiedJob
  now: number
  /** Read-only: every read the step makes goes through it. */
  http: GithubHttp
  /** Builds the review writer. Called only when a draft is about to be written, never in a dry run. */
  writer: () => DraftWriter
  /** Waits before the one retry of a transient read; tests pass one that does not wait. */
  sleep: Sleep
}

export type PublishStepResult = {
  /** Written in the same `finish` transaction as the job's state. */
  notification?: NewNotification
  outcome?: NewOutcome
  /** Fixed words for the history line and the summary line; empty when there is nothing to add. */
  note: string
  /** Extra history sentences (fixed words and a review id's digits). */
  events: string[]
  /** The pending review that exists on GitHub for this job, so a failed store write can still say where it is. */
  reviewId: number | null
}

/** A review the policy cannot place goes to the owner in these words. */
const UNEXPECTED_SUMMARY =
  'PRowlet could not decide what to post for this review, so it needs your own review.'
const WRITE_FAILED_SUMMARY = 'The draft could not be written, so it needs your own review.'
const TOO_LONG_SUMMARY = 'The review is too long to post as a draft, so it needs your own review.'
/** Write failures after which GitHub may still have created the review. */
const AMBIGUOUS: ReadonlySet<string> = new Set(['network', 'server', 'bad_response', 'internal'])
const ACCESS_SUMMARY =
  'GitHub refused PRowlet access to the pull request (a login or permission problem), so it needs your own review.'
const EARLIER_DRAFT_SUMMARY =
  'An earlier PRowlet draft on this pull request is still pending, so this review could not be posted; it needs your own review.'
const CHECK_FAILED_SUMMARY =
  "PRowlet could not check the pull request's pending reviews, so it needs your own review."
const COMMITS_UNREAD_SUMMARY =
  "PRowlet could not read the pull request's full commit list, so it needs your own review."
const NONE_FOUND_SUMMARY =
  'PRowlet could not find the pending review GitHub says is already on the pull request, so it needs your own review.'
const NOT_OURS_SUMMARY =
  'A pending review that PRowlet did not make is already on the pull request, so it needs your own review.'
const BAD_INPUT_SUMMARY =
  'PRowlet could not post the draft (the publisher refused its input), so it needs your own review.'

const needsYou = (
  reason: 'malformed_facts' | 'malformed_verdict',
  summary: string = NEEDS_YOU_SUMMARIES[reason],
): Extract<Decision, { kind: 'needs-you' }> => ({
  kind: 'needs-you',
  reason,
  summary,
  draftAllowed: false,
})

type Plan = {
  decision: Decision
  findings: PublishFindings
  /** The lenses that ran and the files the review did not open: the draft's footer says both. */
  lensesRan: readonly string[]
  notOpened: readonly string[]
  /** The base repository's id, null when the pull request could not be read. */
  repositoryId: string | null
  viewer: string | null
}

const total = (f: PublishFindings): number => f.blocking.length + f.dropped.length + f.nits.length

const countsOf = (f: PublishFindings) => countFindings([...f.blocking, ...f.dropped, ...f.nits])

/** Whether a decision would leave a draft: a draft decision, or a needs-you that allows one, with something to say. */
function wouldDraft(decision: Decision, findings: PublishFindings): boolean {
  if (total(findings) === 0) return false
  return decision.kind === 'draft' || (decision.kind === 'needs-you' && decision.draftAllowed)
}

const NO_FINDINGS: PublishFindings = { blocking: [], dropped: [], nits: [] }

async function plan(input: PublishStepInput): Promise<Plan> {
  const { job, panel, state, http } = input
  const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
  const verdict = panelVerdict(panel)
  if (!verdict.ok) {
    return {
      decision: needsYou('malformed_verdict'),
      findings: NO_FINDINGS,
      lensesRan: [],
      notOpened: [],
      repositoryId: null,
      viewer: null,
    }
  }
  const read = await readPullDetails(http, repo, job.number, input.sleep)
  if (!read.ok) {
    return {
      decision: needsYou(
        'malformed_facts',
        read.reason === 'access' ? ACCESS_SUMMARY : NEEDS_YOU_SUMMARIES.malformed_facts,
      ),
      findings: verdict.findings,
      lensesRan: verdict.verdict.lensesRan,
      notOpened: verdict.verdict.notOpened,
      repositoryId: null,
      viewer: null,
    }
  }
  const details = read.details
  const commits = await readCommitMessages(http, repo, job.number, details.commitCount, input.sleep)
  const fresh = scanPreTrust({
    title: details.rawTitle,
    body: details.rawBody,
    commitMessages: commits.messages,
    diff: input.diff,
  })
  // The text can change between the panel's read and this one: a hit in either counts.
  const earlier =
    input.pullText === undefined
      ? null
      : scanPreTrust({
          title: input.job.title,
          body: input.pullText.body,
          commitMessages: [...input.pullText.commitMessages],
          diff: '',
        })
  const scan: PreTrustResult =
    earlier === null
      ? fresh
      : { hit: fresh.hit || earlier.hit, signals: [...fresh.signals, ...earlier.signals] }
  // A commit list that could not be read in full is not a clean one.
  const preTrust: PreTrustResult = commits.complete
    ? scan
    : {
        hit: true,
        signals: [...scan.signals, { source: 'commit', kind: 'limit', code: 'scan-truncated' }],
      }
  const association = details.approval.authorAssociation
  const facts: PolicyFacts = {
    authorLogin: details.pull.author.login,
    viewerLogin: state.login,
    authorAssociation: association === 'unknown' ? null : association,
    fork: details.approval.fork,
    requestedOnlyViaTeam: job.via === 'team',
    teamsListable: state.teamIds !== null,
    repositoryId: details.approval.baseRepositoryId,
  }
  const decided = decidePublication({
    verdict: verdict.verdict,
    currentHead: details.pull.headSha,
    facts,
    optIn: { approve: false, repositoryId: null },
    labels: [...details.pull.labels],
    paused: state.paused,
    files: changedFilesOf(input.diff),
    preTrust,
  })
  // When only the commit list was unreadable, the hidden-characters sentence would misstate why.
  const decision: Decision =
    decided.kind === 'needs-you' &&
    decided.reason === 'pretrust_hit' &&
    !commits.complete &&
    !scan.hit &&
    scan.signals.length === 0
      ? { ...decided, summary: COMMITS_UNREAD_SUMMARY }
      : decided
  return {
    decision,
    findings: verdict.findings,
    lensesRan: verdict.verdict.lensesRan,
    notOpened: verdict.verdict.notOpened,
    repositoryId: details.approval.baseRepositoryId,
    viewer: state.login,
  }
}

function dryEffect(input: PublishStepInput, p: Plan): PublishStepResult {
  const { decision, findings } = p
  const { notified, now } = input
  const done = { events: [], reviewId: null }
  switch (decision.kind) {
    case 'silent':
      return decision.noFindingsDue
        ? {
            ...done,
            notification: noFindingsNotification(notified, now, true),
            note: `would tell you there were no findings (${decision.reason})`,
          }
        : { ...done, note: `would stay silent (${decision.reason})` }
    case 'approve':
      return { ...done, note: 'approving is switched off, so nothing would be posted' }
    case 'draft':
    case 'needs-you': {
      const drafts = wouldDraft(decision, findings)
      if (decision.kind === 'draft') {
        return {
          ...done,
          notification: dryDraftNotification(notified, countsOf(findings), now),
          note: `would leave a private draft (${decision.reason})`,
        }
      }
      return {
        ...done,
        notification: needsYouNotification(notified, decision.summary, now, true),
        note: drafts
          ? `would leave a private draft and tell you it needs you (${decision.reason})`
          : `would tell you it needs you, with no draft (${decision.reason})`,
      }
    }
  }
}

/** A needs-you notice with no review to point at, and its outcome row when the repository id is known. */
function notice(
  input: PublishStepInput,
  p: Plan,
  summary: string,
  note: string,
  events: string[] = [],
  recordOutcome = true,
): PublishStepResult {
  return {
    notification: needsYouNotification(input.notified, summary, input.now, false),
    ...(p.repositoryId === null || !recordOutcome
      ? {}
      : {
          outcome: {
            kind: 'needs_you' as const,
            reviewId: null,
            postedHead: input.job.headSha,
            repositoryId: p.repositoryId,
          },
        }),
    note,
    events,
    reviewId: null,
  }
}

/** Nothing was written and nothing needs saying beyond the sentence. */
const quiet = (note: string): PublishStepResult => ({ note, events: [], reviewId: null })

/** A pending review exists for this job: record it, and tell the owner in the decision's own terms. */
function recorded(
  input: PublishStepInput,
  p: Plan,
  reviewId: number,
  note: string,
): PublishStepResult {
  const { decision } = p
  const draftOnly = decision.kind === 'draft'
  const id = String(reviewId)
  const counts = countsOf(p.findings)
  const notification = /^[0-9]{1,15}$/.test(id)
    ? publisherNotification(
        {
          kind: draftOnly ? 'draft_ready' : 'needs_you',
          job: input.notified,
          reviewId: id,
          counts,
          ...(decision.kind === 'needs-you' ? { summary: decision.summary } : {}),
          dry: false,
        },
        input.now,
      )
    : needsYouNotification(input.notified, UNEXPECTED_SUMMARY, input.now, false)
  return {
    notification,
    ...(p.repositoryId === null
      ? {}
      : {
          outcome: {
            kind: draftOnly ? ('draft' as const) : ('needs_you' as const),
            reviewId,
            postedHead: input.job.headSha,
            repositoryId: p.repositoryId,
          },
        }),
    note: `${note} as review ${reviewId}`,
    events: [],
    reviewId,
  }
}

const reasonOf = (decision: Decision): string => decision.reason

async function liveEffect(
  input: PublishStepInput,
  p: Plan,
  trace: { reviewId: number | null },
): Promise<PublishStepResult> {
  const { decision, findings } = p
  const { job, http, notified, now } = input
  const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
  switch (decision.kind) {
    case 'silent':
      return decision.noFindingsDue
        ? {
            notification: noFindingsNotification(notified, now, false),
            note: '',
            events: [],
            reviewId: null,
          }
        : quiet(`stayed silent (${decision.reason})`)
    case 'approve':
      return quiet('approving is switched off: nothing was written')
    case 'draft':
    case 'needs-you':
      break
  }
  if (!wouldDraft(decision, findings) || p.viewer === null) {
    if (decision.kind === 'needs-you') {
      return notice(input, p, decision.summary, `needs you, no draft (${decision.reason})`)
    }
    return quiet(`nothing was written (${reasonOf(decision)})`)
  }

  const result: PublishOutcome = await publish({
    decision,
    reviewedHead: job.headSha,
    job: { repo, number: job.number, head: job.headSha },
    findings,
    lensesRan: p.lensesRan,
    notOpened: p.notOpened,
    ownerLogin: p.viewer,
    viewerLogin: p.viewer,
    readPull: (r, n) => readLivePull(http, r, n, input.sleep),
    writer: input.writer(),
  })
  switch (result.kind) {
    case 'drafted': {
      trace.reviewId = result.reviewId
      const what =
        decision.kind === 'draft'
          ? `left a private draft (${decision.reason})`
          : `left a private draft and it needs you (${decision.reason})`
      return recorded(input, p, result.reviewId, what)
    }
    case 'pending_review_exists': {
      // A crash can leave PRowlet's own pending review on GitHub with no record of it: take it over.
      const found = await findPendingReview(http, repo, job.number, p.viewer, job.headSha)
      if (found.kind === 'own') {
        trace.reviewId = found.id
        return recorded(
          input,
          p,
          found.id,
          'found its own pending review on the pull request and recorded it',
        )
      }
      if (found.kind === 'earlier') {
        return notice(
          input,
          p,
          EARLIER_DRAFT_SUMMARY,
          'an earlier PRowlet draft is still pending on the pull request: nothing written',
          [],
          // No outcome row: the earlier draft stays the newest record, so the head-move pass waits
          // for the owner instead of re-reviewing at every push.
          false,
        )
      }
      if (found.kind === 'unreadable') {
        return notice(
          input,
          p,
          CHECK_FAILED_SUMMARY,
          'the pending reviews could not be read: nothing written',
        )
      }
      if (found.kind === 'none') {
        return notice(
          input,
          p,
          NONE_FOUND_SUMMARY,
          'the pending review GitHub reported was not in the list: nothing written',
        )
      }
      return notice(input, p, NOT_OURS_SUMMARY, result.sentence)
    }
    case 'write_failed': {
      // These may mean GitHub made the review and the answer was lost: look before declaring failure.
      if (AMBIGUOUS.has(result.failure)) {
        const found = await findPendingReview(http, repo, job.number, p.viewer, job.headSha)
        if (found.kind === 'own') {
          trace.reviewId = found.id
          return recorded(
            input,
            p,
            found.id,
            'the write was cut short, but its pending review is on the pull request: recorded it',
          )
        }
      }
      return notice(
        input,
        p,
        WRITE_FAILED_SUMMARY,
        `the draft could not be written (${result.failure})`,
      )
    }
    case 'review_too_long':
      return notice(input, p, TOO_LONG_SUMMARY, result.sentence)
    case 'bad_input':
      return notice(input, p, BAD_INPUT_SUMMARY, result.sentence, [
        'the publisher refused its input: this is a PRowlet fault, not a pull request one',
      ])
    case 'own_pull_request':
    case 're_review_needed':
    case 'closed':
    case 'now_a_draft':
    case 'pull_request_gone':
    case 'facts_failed':
      return quiet(result.sentence)
    case 'silent':
    case 'needs_you_no_write':
    case 'approval_not_enabled':
      return quiet(result.sentence)
  }
}

/**
 * Decides, and in a live run writes, what a finished review is worth on GitHub. It never throws: a
 * fault inside it ends as a needs-you notice (naming the pending review, if one was already made).
 */
export async function publishStep(input: PublishStepInput): Promise<PublishStepResult> {
  const trace: { reviewId: number | null } = { reviewId: null }
  try {
    const p = await plan(input)
    return input.dry ? dryEffect(input, p) : await liveEffect(input, p, trace)
  } catch {
    return unexpected(input, trace.reviewId)
  }
}

function unexpected(input: PublishStepInput, reviewId: number | null): PublishStepResult {
  const note = 'could not decide what to post'
  const id = reviewId === null ? null : String(reviewId)
  const notification =
    id !== null && /^[0-9]{1,15}$/.test(id)
      ? publisherNotification(
          {
            kind: 'needs_you',
            job: input.notified,
            reviewId: id,
            summary: UNEXPECTED_SUMMARY,
            dry: input.dry,
          },
          input.now,
        )
      : needsYouNotification(input.notified, UNEXPECTED_SUMMARY, input.now, input.dry)
  return {
    notification,
    note: input.dry ? `would tell you it needs you, with no draft (${note})` : note,
    events:
      reviewId === null
        ? []
        : [
            `a pending review exists on the pull request as review ${reviewId}, but PRowlet's decision step failed after writing it`,
          ],
    reviewId,
  }
}

/** The history rows for a step's extra sentences, tied to the review's pull request. */
export function stepEvents(
  step: PublishStepResult,
  target: { repo: string; number: number; headSha: string },
): HistoryEvent[] {
  return step.events.map((detail) => ({ kind: 'review_done' as const, ...target, detail }))
}
