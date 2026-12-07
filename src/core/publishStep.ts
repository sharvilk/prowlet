// The step between "the review ended" and "the job is recorded done": decide what the review is
// worth on GitHub, write it if that is a private draft, and hand back what the store should record.
// `claimAndReview` calls it from one place and is the only caller of `store.finish`; this module
// never touches the store.
//
//   PanelResult ─ panelVerdict ─► verdict + findings (lenses that ran, files not opened, the chair's gate)
//   pull request ─ readPullDetails, readCommitMessages ─► facts, title, description, commits
//   the panel's diff ─ changedFilesOf, scanPreTrust ─► files, pre-trust scan
//        │
//        ▼  decidePublication (approval off: optIn = { approve: false, repositoryId: null };
//        │                     publish = the repository's `publish` setting)
//   silent │ draft │ comment │ needs-you(draft allowed) │ needs-you(no draft)
//        │
//        ├─ dry ──► decide and record only: a dry notification row, a history sentence; no writer is built
//        └─ live ─► draft / needs-you with draft: publish() ─► one createPendingReview
//                   comment: publish() ─► createPendingReview, a last look (head, pause, setting), submit COMMENT
//                   everything else: no write, a notice (or nothing)
//
// The result is what `finish` records in one transaction: the notification row, the outcome row
// and a few fixed words. Nothing here asks the writer for an approval, a request for changes, a dismissal or a
// deletion, and every sentence is PRowlet's own: nothing from the model, the pull request or GitHub reaches one.

import { changedFilesOf } from './changedFiles.js'
import { countFindings } from './notifyEvent.js'
import {
  needsYouNotification,
  noFindingsNotification,
  dryDraftNotification,
  dryPostedNotification,
  publisherNotification,
} from './notifications.js'
import type { NewNotification, NotifiedJob } from './notifications.js'
import { panelVerdict } from './panelVerdict.js'
import type { PanelResult } from './panelResult.js'
import { scanPreTrust } from './pretrust.js'
import type { PreTrustResult } from './pretrust.js'
import { NEEDS_YOU_SUMMARIES, decidePublication } from './publication-policy.js'
import type { Decision, PullFacts as PolicyFacts } from './publication-types.js'
import { blockingStateLines, renderPrStateLines } from './prState.js'
import type { PrState } from './prState.js'
import { publish } from './publisher.js'
import type { PublishFindings, PublishOutcome, StateNotes, StillWanted } from './publisher.js'
import {
  findPendingReview,
  readCommitMessages,
  readLivePull,
  readPullDetails,
} from './publishFacts.js'
import type { Sleep } from './publishFacts.js'
import type { CommentWriter } from './review-writer-types.js'
import type { GithubHttp, NewOutcome } from './watch-ports.js'
import type { HistoryEvent, ReviewJob, WatchState } from './watch-types.js'
import type { PublishMode } from './watch-scope.js'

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
  /** The repository's `publish` setting as of this turn. */
  publish: PublishMode
  /** Reads the pull request's state at its current head (`readPrState`); it may throw, which the body says in one line. */
  readState: (repo: string, number: number) => Promise<PrState>
  /** Whether PRowlet is paused right now; asked again right before a Comment is submitted. */
  pausedNow: () => boolean
  /** The repository's `publish` setting read afresh from the configuration file; null when it cannot be read. Asked right before a Comment is submitted. */
  publishNow: () => Promise<PublishMode | null>
  /** Builds the review writer. Called only when a review is about to be written, never in a dry run. */
  writer: () => CommentWriter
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
const KEPT_SUMMARIES = {
  head_moved:
    'The pull request changed before the Comment could be posted, so the review stays a private draft; it needs a fresh look.',
  paused:
    'PRowlet was paused before the Comment could be posted, so the review stays a private draft for you to send.',
  setting_changed:
    'The repository no longer posts reviews, so the review stays a private draft for you to send.',
  unreadable:
    'The check right before posting could not be made, so the review stays a private draft for you to send.',
} as const
const SUBMIT_FAILED_SUMMARY =
  'The Comment could not be submitted, so the review stays a private draft for you to send.'
/** The one line the body carries when the pull request's state could not be read. */
export const STATE_UNREAD_LINE = "The pull request's state could not be read."
/** What a team's slug may look like to be named in the body; anything else is not named. */
const TEAM_SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/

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
  /** The lenses that ran and the files the review did not open: the footer says both. */
  lensesRan: readonly string[]
  notOpened: readonly string[]
  /** Deleted files and exempt binary files, named as such in the footer. */
  deleted: readonly string[]
  binary: readonly string[]
  /** Set when the request reached the owner only through a team. */
  team: { slug: string | null } | undefined
  /** The base repository's id, null when the pull request could not be read. */
  repositoryId: string | null
  viewer: string | null
}

const total = (f: PublishFindings): number => f.blocking.length + f.dropped.length + f.nits.length

/** Disputed findings count as questions; every other finding under its own severity. */
const countsOf = (f: PublishFindings) => ({
  ...countFindings([...f.blocking, ...f.nits]),
  ...(f.dropped.length > 0 ? { question: f.dropped.length } : {}),
})

/** Whether a decision would write a review: a Comment always, a draft decision, or a needs-you that allows one, with something to say. */
function wouldWrite(decision: Decision, findings: PublishFindings): boolean {
  if (decision.kind === 'comment') return true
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
      deleted: [],
      binary: [],
      team: undefined,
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
      notOpened: verdict.notRead,
      deleted: verdict.deleted,
      binary: verdict.binary,
      team: undefined,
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
    publish: input.publish,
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
    notOpened: verdict.notRead,
    deleted: verdict.deleted,
    binary: verdict.binary,
    team:
      job.via === 'team' ? { slug: teamSlugOf(details.requestedTeams, state.teamIds) } : undefined,
    repositoryId: details.approval.baseRepositoryId,
    viewer: state.login,
  }
}

/** The slug of the first requested team the owner is on, when it is a plain team name; else null. */
function teamSlugOf(
  requested: readonly { id: number; slug: string | null }[],
  mine: readonly number[] | null,
): string | null {
  const team = requested.find((t) => mine !== null && mine.includes(t.id))
  return team?.slug !== undefined && team.slug !== null && TEAM_SLUG.test(team.slug)
    ? team.slug
    : null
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
    case 'comment':
      return {
        ...done,
        notification: dryPostedNotification(notified, countsOf(findings), now),
        note: `would post a Comment review (${decision.reason})`,
      }
    case 'draft':
    case 'needs-you': {
      const drafts = wouldWrite(decision, findings)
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
  // A pending review that is left for the owner: a draft or a Comment that could not be posted is his to send; a needs-you item says why.
  const draftOnly = decision.kind !== 'needs-you'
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

/** The pull request's state lines for the body; a failed read, or a head other than the reviewed one, is one fixed line. */
async function stateNotesOf(input: PublishStepInput, repo: string): Promise<StateNotes> {
  try {
    const state = await input.readState(repo, input.job.number)
    if (state.headSha === input.job.headSha) {
      return { lines: renderPrStateLines(state), blocking: blockingStateLines(state) }
    }
  } catch {
    // an unreadable state never blocks a review: the body says so
  }
  return { lines: [STATE_UNREAD_LINE], blocking: [STATE_UNREAD_LINE] }
}

/** The check right before a Comment is submitted: PRowlet is not paused and the repository still says `post`. */
async function stillWanted(input: PublishStepInput): Promise<StillWanted> {
  if (input.pausedNow()) return { ok: false, why: 'paused' }
  const mode = await input.publishNow()
  if (mode === null) return { ok: false, why: 'unreadable' }
  return mode === 'post' ? { ok: true } : { ok: false, why: 'setting_changed' }
}

/** A Comment was submitted: tell the owner in the one `posted` notification; nothing is left pending, so no outcome is recorded. */
function posted(input: PublishStepInput, p: Plan, reviewId: number): PublishStepResult {
  const id = String(reviewId)
  const notification = /^[0-9]{1,15}$/.test(id)
    ? publisherNotification(
        {
          kind: 'posted',
          job: input.notified,
          reviewId: id,
          counts: countsOf(p.findings),
          dry: false,
        },
        input.now,
      )
    : needsYouNotification(input.notified, UNEXPECTED_SUMMARY, input.now, false)
  return {
    notification,
    note: `posted a Comment review as review ${reviewId}`,
    events: [],
    reviewId,
  }
}

/** A Comment was decided but the review stays a pending draft: say why, and that it needs the owner. */
function keptAsDraft(
  input: PublishStepInput,
  p: Plan,
  reviewId: number,
  summary: string,
  why: string,
): PublishStepResult {
  const id = String(reviewId)
  const notification = /^[0-9]{1,15}$/.test(id)
    ? publisherNotification(
        {
          kind: 'needs_you',
          job: input.notified,
          reviewId: id,
          summary,
          counts: countsOf(p.findings),
          dry: false,
        },
        input.now,
      )
    : needsYouNotification(input.notified, summary, input.now, false)
  return {
    notification,
    ...(p.repositoryId === null
      ? {}
      : {
          outcome: {
            kind: 'needs_you' as const,
            reviewId,
            postedHead: input.job.headSha,
            repositoryId: p.repositoryId,
          },
        }),
    note: `the Comment was not posted (${why}); left a private draft as review ${reviewId}`,
    events: [],
    reviewId,
  }
}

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
    case 'comment':
    case 'draft':
    case 'needs-you':
      break
  }
  if (!wouldWrite(decision, findings) || p.viewer === null) {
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
    deleted: p.deleted,
    binary: p.binary,
    ...(p.team === undefined ? {} : { team: p.team }),
    stateNotes: await stateNotesOf(input, repo),
    stillWanted: () => stillWanted(input),
    ownerLogin: p.viewer,
    viewerLogin: p.viewer,
    readPull: (r, n) => readLivePull(http, r, n, input.sleep),
    writer: input.writer(),
  })
  switch (result.kind) {
    case 'posted':
      return posted(input, p, result.reviewId)
    case 'kept_as_draft': {
      trace.reviewId = result.reviewId
      return keptAsDraft(input, p, result.reviewId, KEPT_SUMMARIES[result.why], result.why)
    }
    case 'submit_failed': {
      trace.reviewId = result.reviewId
      return keptAsDraft(
        input,
        p,
        result.reviewId,
        SUBMIT_FAILED_SUMMARY,
        `submit failed: ${result.failure}`,
      )
    }
    case 'drafted': {
      trace.reviewId = result.reviewId
      const what =
        decision.kind === 'needs-you'
          ? `left a private draft and it needs you (${decision.reason})`
          : `left a private draft (${decision.reason})`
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
