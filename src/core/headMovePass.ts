// The head-move pass: for the pull requests PRowlet spoke on, notice that the head moved since and
// do what the owner chose for each stored outcome. `decideHeadMoves` (headMoves.ts) decides; this
// module reads and applies. It holds no writer: the only things it changes are PRowlet's own state
// database (forget an outcome, queue a re-review, raise a notification, add a history line), and
// every GitHub read goes through the read-only port.
//
//   store.listOutcomePulls(50) ─► per pull request:
//        listOutcomes ─► records            one pull read ─► facts (no reviews in the facts: no approval exists)
//                  └────────────┬───────────────────────────┘
//                         decideHeadMoves
//                               │
//        forget ─────► forgetOutcomes (hides the rows, deletes nothing)
//        re_review ──► one queued job for the new head, flagged `rereview` (never a head with a job already);
//                      held while PRowlet's own earlier draft is still pending, and after a needs-you not
//                      queued once the owner is off the reviewer list without having reviewed it (one reviews read)
//        needs_you ──► one notification per record, fixed sentence
//        wait, none ─► nothing
//        withdraw ───► never applied: a history line says so
//
// A GitHub read that fails is soft: the pull request is skipped this pass and tried again at the
// next one, with one fixed history line per pass naming how many. Nothing from GitHub or the model
// reaches a notification sentence or a history line: only fixed words, and the pull request's own
// title in the notification's title field, as every other notification carries it.

import { getPull } from './github-api.js'
import { GithubError } from './github-errors.js'
import { decideHeadMoves } from './headMoves.js'
import type {
  HeadMoveDecision,
  HeadMoveFacts,
  HeadMoveMalformedReason,
  HeadMoveNeedsYouReason,
  HeadMoveRecord,
} from './headMoves.js'
import { asciiLower } from './marker.js'
import { findViewerReviews } from './publishFacts.js'
import { needsYouNotification } from './notifications.js'
import type { Clock } from './ports.js'
import type { GithubHttp, StoredOutcome, WatchStore } from './watch-ports.js'
import type { HistoryEvent, PullFacts, QueuedJob } from './watch-types.js'

/** The most pull requests one pass looks at. */
export const MAX_PULLS_PER_PASS = 50

/** How often `start` runs the pass. */
export const HEAD_MOVE_EVERY_MS = 5 * 60_000

export type HeadMovePassDeps = {
  /**
   * Read-only: one pull request read per pull request it looks at, and one reviews read before re-reviewing a
   * needs-you item that came with a draft or while the owner is no longer a requested reviewer.
   */
  http: GithubHttp
  store: Pick<
    WatchStore,
    | 'getState'
    | 'listOutcomePulls'
    | 'listOutcomes'
    | 'forgetOutcomes'
    | 'getCheck'
    | 'saveCheck'
    | 'listJobs'
    | 'raiseNotification'
    | 'addEvent'
  >
  clock: Clock
  /** A dry run queues nothing and raises nothing: it writes one history line saying what it would have done. */
  dry: boolean
  /**
   * What the last pass logged, kept by the caller and updated by the pass, so a line that would repeat
   * is not written again until it changes. A caller without one logs every time.
   */
  memory?: { unread: string; dry: string; wait: string; removed?: Set<string> }
}

export type HeadMovePassReport = {
  /** Pull requests looked at. */
  pulls: number
  forgotten: number
  queued: number
  notified: number
  /** Pull requests not checked because a read failed or the pass ended early (they are tried again next pass). */
  unread: number
  /** In a dry run: the re-reviews and needs-you notices it would have made. */
  wouldQueue: number
  wouldNotify: number
}

const OWNER_REVIEW = 'so it needs your own review.'
const CANNOT_TELL = 'PRowlet could not tell what changed on this pull request'

/** The fixed sentence for each reason a stored record goes to the owner. */
const NEEDS_YOU_SENTENCES: Readonly<Record<HeadMoveNeedsYouReason | 'record', string>> = {
  record: `A record PRowlet kept about this pull request is unreadable, ${OWNER_REVIEW}`,
  facts_missing: `${CANNOT_TELL}, ${OWNER_REVIEW}`,
  facts_mismatch: `This pull request is no longer in the repository PRowlet reviewed it in, ${OWNER_REVIEW}`,
  facts_malformed: `${CANNOT_TELL}, ${OWNER_REVIEW}`,
  state_unknown: `${CANNOT_TELL}, ${OWNER_REVIEW}`,
  stored_head_malformed: `A record PRowlet kept about this pull request is unreadable, ${OWNER_REVIEW}`,
  current_head_malformed: `${CANNOT_TELL}, ${OWNER_REVIEW}`,
  viewer_unknown: `${CANNOT_TELL}, ${OWNER_REVIEW}`,
  approval_review_missing: `PRowlet cannot confirm its earlier approval on this pull request, ${OWNER_REVIEW}`,
  approval_review_ambiguous: `PRowlet cannot confirm its earlier approval on this pull request, ${OWNER_REVIEW}`,
  approval_author_not_viewer: `PRowlet cannot confirm its earlier approval on this pull request, ${OWNER_REVIEW}`,
  approval_state_unexpected: `PRowlet cannot confirm its earlier approval on this pull request, ${OWNER_REVIEW}`,
  approval_marker_mismatch: `PRowlet cannot confirm its earlier approval on this pull request, ${OWNER_REVIEW}`,
  approval_review_malformed: `PRowlet cannot confirm its earlier approval on this pull request, ${OWNER_REVIEW}`,
}

function sentenceFor(reason: HeadMoveNeedsYouReason | HeadMoveMalformedReason): string {
  return reason === 'record_malformed' || reason === 'record_kind_unknown'
    ? NEEDS_YOU_SENTENCES.record
    : NEEDS_YOU_SENTENCES[reason]
}

const DRY_LINE = (queue: number, notify: number, reasons: string[]): string =>
  `head moves (dry run): would queue ${queue} ${queue === 1 ? 're-review' : 're-reviews'} and raise ${notify} ${notify === 1 ? 'needs-you notice' : 'needs-you notices'}${
    reasons.length === 0 ? '' : ` (${reasons.join(', ')})`
  }; nothing was queued or raised`
const WAIT_LINE = (n: number): string =>
  `head moves: ${n} ${n === 1 ? 're-review waits' : 're-reviews wait'} because PRowlet's earlier draft is still pending`
const UNREAD_LINE = (n: number): string =>
  `head moves: ${n} ${n === 1 ? 'pull request' : 'pull requests'} could not be checked; tried again at the next pass`
const WITHDRAW_LINE =
  'head moves: a withdrawal was asked for and is not carried out by this version'
const QUEUED_LINE = 'the head moved after PRowlet spoke: a fresh review is queued'
const NEEDS_YOU_LINE = 'the head moved and PRowlet could not act on its own: it needs you'
const FORGOT_LINE = 'the pull request is closed or merged: PRowlet stopped watching its outcome'
const REMOVED_LINE =
  'the head moved after a needs-you, but you are no longer a requested reviewer and did not review it: no re-review is queued'
const NO_LOGIN_LINE = 'head moves: the signed-in login is not known yet, so the pass waited'

function toRecord(o: StoredOutcome): HeadMoveRecord {
  return {
    repositoryId: o.repositoryId,
    repo: o.repo,
    number: o.number,
    kind: o.kind,
    reviewId: o.reviewId,
    postedHead: o.postedHead,
    postedAt: Number.isFinite(o.outcomeAt) ? new Date(o.outcomeAt).toISOString() : '',
  }
}

function toFacts(pull: PullFacts): HeadMoveFacts | null {
  if (pull.repositoryId === null) return null
  return {
    repositoryId: pull.repositoryId,
    repo: pull.repo,
    number: pull.number,
    state: pull.merged ? 'merged' : pull.state,
    isDraft: pull.draft,
    headSha: pull.headSha,
    reviews: [],
  }
}

/** Failures that say the next read will fail too: the rest of the pass waits. */
const SHARED_FAULT: ReadonlySet<string> = new Set([
  'network',
  'auth',
  'token_unavailable',
  'rate_limited',
])

type Read = { ok: true; pull: PullFacts } | { ok: false; stopPass: boolean }

async function read(http: GithubHttp, repo: string, number: number): Promise<Read> {
  try {
    const pull = await getPull(http, repo, number)
    return pull === null ? { ok: false, stopPass: false } : { ok: true, pull }
  } catch (error) {
    return { ok: false, stopPass: error instanceof GithubError && SHARED_FAULT.has(error.kind) }
  }
}

/** What applying one pull request's decisions needs. */
type PullContext = {
  deps: HeadMovePassDeps
  report: HeadMovePassReport
  repo: string
  number: number
  pull: PullFacts
  outcomes: StoredOutcome[]
  records: HeadMoveRecord[]
  /** The needs-you reason codes a dry run would have raised. */
  reasons: Set<string>
  login: string
  /** `repo#number` of each pull request not checked this pass. */
  unread: string[]
  /** Re-reviews held back because PRowlet's earlier draft is still pending. */
  waiting: { count: number }
  /** Every job, read once and only if a re-review needs it. */
  allJobs: () => QueuedJob[]
  log: (event: Omit<HistoryEvent, 'kind'>) => void
}

/** The stored job a decision's record came from: a malformed one comes back as given, the others are copies matched by head (one job per head). */
function jobIdOf(c: PullContext, record: unknown): number | null {
  const same = (c.records as unknown[]).indexOf(record)
  if (same >= 0) return c.outcomes[same]?.jobId ?? null
  const head = (record as Partial<HeadMoveRecord> | null)?.postedHead
  return c.outcomes.find((o) => o.postedHead === head)?.jobId ?? null
}

/** Whether GitHub still lists the owner as a requested reviewer, directly or through one of their teams. */
function stillRequested(c: PullContext): boolean {
  const me = asciiLower(c.login)
  if (c.pull.requestedUsers.some((u) => asciiLower(u) === me)) return true
  const teams = c.deps.store.getState().teamIds
  // Teams that cannot be listed cannot prove he was removed from a team request: treated as still asked.
  if (teams === null) return c.pull.requestedTeamIds.length > 0
  return c.pull.requestedTeamIds.some((id) => teams.includes(id))
}

/**
 * Whether a re-review after a needs-you record is held back or dropped. One reviews read serves both rules:
 *
 * - hold: the record came with a private draft and PRowlet's own pending review is still on the pull request
 *   (GitHub would refuse a second one, so a re-review would be paid for and not posted), or the reviews could
 *   not be read. Tried again next pass.
 * - stop: the owner is no longer a requested reviewer and never submitted a review of the pull request, so
 *   someone took them off it. Nothing is queued for this head; no later pass reads again for it.
 *
 * A pull request that still asks for the owner needs no read unless the record came with a draft.
 */
async function reReviewAllowed(
  c: PullContext,
  record: HeadMoveRecord,
  head: string,
): Promise<boolean> {
  if (record.kind !== 'needs_you') return true
  const asked = stillRequested(c)
  const key = `${c.repo}#${c.number}@${head}`
  const memory = c.deps.memory
  if (!asked && memory?.removed?.has(key) === true) return false
  if (asked && record.reviewId === null) return true
  const found = await findViewerReviews(c.deps.http, c.repo, c.number, c.login, c.pull.headSha)
  if (found.pending.kind === 'unreadable') {
    c.unread.push(`${c.repo}#${c.number}`)
    return false
  }
  if (
    record.reviewId !== null &&
    (found.pending.kind === 'own' || found.pending.kind === 'earlier')
  ) {
    c.waiting.count++
    return false
  }
  if (asked || found.submitted) return true
  if (memory !== undefined) {
    memory.removed ??= new Set()
    if (!memory.removed.has(key)) {
      memory.removed.add(key)
      c.log({ repo: c.repo, number: c.number, headSha: head, detail: REMOVED_LINE })
    }
  } else {
    c.log({ repo: c.repo, number: c.number, headSha: head, detail: REMOVED_LINE })
  }
  return false
}

async function queueReReview(c: PullContext, head: string, record: HeadMoveRecord): Promise<void> {
  const { store, clock } = c.deps
  const { repo, number, pull } = c
  const existing = c.allJobs()
  // Any job for this head, in any state, means it was asked for or done: never queued again.
  if (
    existing.some(
      (j) => asciiLower(j.repo) === asciiLower(repo) && j.number === number && j.headSha === head,
    )
  ) {
    return
  }
  if (!(await reReviewAllowed(c, record, head))) return
  if (c.deps.dry) {
    c.report.wouldQueue++
    return
  }
  const earlier = existing.find((j) => j.id === jobIdOf(c, record))
  const previous = store.getCheck(repo, number)
  const saved = store.saveCheck(
    {
      repo,
      number,
      seenUpdatedAt: previous?.seenUpdatedAt ?? null,
      verdict: 'accepted',
      reason: null,
      baseline: previous?.baseline === true,
      checkedAt: clock.now(),
      fingerprint: previous?.fingerprint ?? null,
      detail: null,
    },
    {
      repo,
      number,
      headSha: head,
      baseSha: pull.baseSha,
      baseRef: pull.baseRef,
      title: pull.title,
      author: pull.author.login,
      via: earlier?.via ?? 'user',
      state: 'queued',
      source: 'search',
      rereview: true,
    },
  )
  if (saved.job !== 'inserted') return
  c.report.queued++
  c.log({ repo, number, headSha: head, detail: QUEUED_LINE })
}

function raiseNeedsYou(
  c: PullContext,
  decision: Extract<HeadMoveDecision, { kind: 'needs_you' }>,
): void {
  const { store, clock } = c.deps
  const jobId = jobIdOf(c, decision.record)
  const stored = c.outcomes.find((o) => o.jobId === jobId)
  if (jobId === null || stored === undefined) return
  if (c.deps.dry) {
    c.report.wouldNotify++
    c.reasons.add(decision.reason)
    return
  }
  const base = needsYouNotification(
    { jobId, repo: c.repo, number: c.number, headSha: stored.postedHead, title: c.pull.title },
    sentenceFor(decision.reason),
    clock.now(),
    false,
  )
  // One episode per stored record: a later pass that decides the same again raises nothing.
  if (store.raiseNotification({ ...base, episode: `head_move:${jobId}` }) === null) return
  c.report.notified++
  c.log({ repo: c.repo, number: c.number, headSha: null, detail: NEEDS_YOU_LINE })
}

async function apply(c: PullContext, decision: HeadMoveDecision): Promise<void> {
  const { repo, number } = c
  switch (decision.kind) {
    case 'forget':
      if (c.deps.store.forgetOutcomes(repo, number, c.deps.clock.now()) > 0) {
        c.report.forgotten++
        c.log({ repo, number, headSha: null, detail: FORGOT_LINE })
      }
      return
    case 're_review':
      await queueReReview(c, decision.head, decision.record)
      return
    case 'needs_you':
      raiseNeedsYou(c, decision)
      return
    case 'withdraw':
      c.log({ repo, number, headSha: null, detail: WITHDRAW_LINE })
      return
    case 'wait':
    case 'none':
      return
  }
}

/** Runs one pass. It never throws: a fault ends as one fixed history line, and the pull request waits for the next pass. */
export async function headMovePass(deps: HeadMovePassDeps): Promise<HeadMovePassReport> {
  const report: HeadMovePassReport = {
    pulls: 0,
    forgotten: 0,
    queued: 0,
    notified: 0,
    unread: 0,
    wouldQueue: 0,
    wouldNotify: 0,
  }
  const { store, clock } = deps
  const log = (event: Omit<HistoryEvent, 'kind'>): void => {
    try {
      store.addEvent({ kind: 'head_move', ...event }, clock.now())
    } catch {
      // a history row is a courtesy; the state change it describes is already saved
    }
  }
  let pulls: { repo: string; number: number }[]
  let login: string | null
  try {
    login = store.getState().login
    pulls = store.listOutcomePulls(MAX_PULLS_PER_PASS)
  } catch {
    return report
  }
  if (pulls.length === 0) {
    if (deps.memory !== undefined) deps.memory.unread = ''
    return report
  }
  if (login === null) {
    log({ repo: null, number: null, headSha: null, detail: NO_LOGIN_LINE })
    return report
  }
  let jobs: QueuedJob[] | undefined
  const allJobs = (): QueuedJob[] => (jobs ??= store.listJobs())
  const unread: string[] = []
  const reasons = new Set<string>()
  const waiting = { count: 0 }

  for (const [at, { repo, number }] of pulls.entries()) {
    report.pulls++
    try {
      const outcomes = store.listOutcomes(repo, number)
      if (outcomes.length === 0) continue
      const got = await read(deps.http, repo, number)
      const facts = got.ok ? toFacts(got.pull) : null
      if (!got.ok || facts === null || asciiLower(got.pull.repo) !== asciiLower(repo)) {
        unread.push(`${repo}#${number}`)
        if (!got.ok && got.stopPass) {
          // the rest would fail the same way: they are not checked either
          for (const rest of pulls.slice(at + 1)) unread.push(`${rest.repo}#${rest.number}`)
          break
        }
        continue
      }
      const records = outcomes.map(toRecord)
      const c: PullContext = {
        deps,
        report,
        repo,
        number,
        pull: got.pull,
        outcomes,
        records,
        reasons,
        login,
        unread,
        waiting,
        allJobs,
        log,
      }
      for (const decision of decideHeadMoves({ records, facts: [facts], viewerLogin: login })) {
        await apply(c, decision)
      }
      jobs = undefined
    } catch {
      unread.push(`${repo}#${number}`)
    }
  }
  report.unread = unread.length
  const memory = deps.memory
  const unreadKey = unread.join(' ')
  if (unread.length > 0 && (memory === undefined || memory.unread !== unreadKey)) {
    log({ repo: null, number: null, headSha: null, detail: UNREAD_LINE(unread.length) })
  }
  if (memory !== undefined) memory.unread = unreadKey
  const waitLine = waiting.count === 0 ? '' : WAIT_LINE(waiting.count)
  if (waitLine !== '' && (memory === undefined || memory.wait !== waitLine)) {
    log({ repo: null, number: null, headSha: null, detail: waitLine })
  }
  if (memory !== undefined) memory.wait = waitLine
  if (deps.dry) {
    const line =
      report.wouldQueue + report.wouldNotify === 0
        ? ''
        : DRY_LINE(report.wouldQueue, report.wouldNotify, [...reasons].sort())
    if (line !== '' && (memory === undefined || memory.dry !== line)) {
      log({ repo: null, number: null, headSha: null, detail: line })
    }
    if (memory !== undefined) memory.dry = line
  }
  return report
}
