// The head-move pass: for the pull requests PRowlet spoke on, notice that the head moved since (or that
// the owner told it to stop, or that the pull request closed) and do what the owner chose for each stored
// outcome. `decideHeadMoves` (headMoves.ts) decides; this module reads and applies. Its two writes on GitHub
// are the dismissal of PRowlet's own approval (withdraw.ts) and the approval of a held review once the pull
// request's state allows it (publisher.ts); every other change is to PRowlet's own state database (forget an
// outcome, queue a re-review, raise a notification, add a history line), and every GitHub read goes through the
// read-only port.
//
//   listOutcomePulls(50) + listApprovalHolds(50) ─► per pull request:
//        listOutcomes ─► records       one pull read ─► facts       the viewer's reviews, read only when an
//                  └──────────────────────┬──────────────────────  approved record may need withdrawing
//                                  decideHeadMoves
//                                         │
//        forget ─────► forgetOutcomes (hides the rows, deletes nothing)
//        re_review ──► one queued job for the new head, flagged `rereview` (never a head with a job already);
//                      held while PRowlet's own earlier draft is still pending, and after a needs-you not
//                      queued once the owner is off the reviewer list without having reviewed it (one reviews read)
//        needs_you ──► one notification per record, fixed sentence
//        wait, none ─► nothing
//        withdraw ───► dismiss the approval (head moved, told to stop, closed unmerged); a failed dismissal raises a
//                      needs-you notification and is tried again at the next pass; a closed pull request is then forgotten
//
//   each open approval hold (a Comment held back from approval by the pull request's state alone), same head:
//        gone, moved, owner not asked ─► the hold ends
//        every gate over facts read now holds ─► the approval record, one approval, the outcome becomes `approved`
//        a gate does not hold ─► the hold waits for the next pass (no model pass, no new review)
//
// A GitHub read that fails is soft: the pull request is skipped this pass and tried again at the
// next one, with one fixed history line per pass naming how many. Nothing from GitHub or the model
// reaches a notification sentence or a history line: only fixed words, and the pull request's own
// title in the notification's title field, as every other notification carries it.

import { NO_APPROVE_LABEL, approvalBlock } from './approvalGates.js'
import { approvalsOn } from './approvalSwitch.js'
import { stillRequested } from './gate.js'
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
import { findViewerReviews, listReviews } from './publishFacts.js'
import { needsYouNotification, publisherNotification } from './notifications.js'
import type { Clock } from './ports.js'
import { APPROVAL_ENABLED } from './publication-policy.js'
import type { PrState } from './prState.js'
import { postHeldApproval } from './publisher.js'
import type { PostSettings } from './publishStep.js'
import type { PassWriter } from './review-writer-types.js'
import { withdrawApproval } from './withdraw.js'
import type { WithdrawWhy } from './withdraw.js'
import type { GithubHttp, StoredApprovalHold, StoredOutcome, WatchStore } from './watch-ports.js'
import type { HistoryEvent, PullFacts, QueuedJob } from './watch-types.js'
import type { HeadMoveReview, WithdrawReason } from './headMoves.js'
import type { NotApprovedWhy } from './approvalGates.js'
import { AMBIGUOUS } from './review-writer-types.js'
import type { WriteFailureKind } from './review-writer-types.js'

/** The most pull requests one pass looks at. */
export const MAX_PULLS_PER_PASS = 50

/** How often `start` runs the pass. */
export const HEAD_MOVE_EVERY_MS = 5 * 60_000

/** What the pass needs to withdraw an approval and to approve a held review; without it the pass changes nothing on GitHub. */
export type ApprovalPassDeps = {
  /** Built only when a write is about to happen: a dry pass, or one with nothing to write, never builds it. */
  writer: () => PassWriter
  /** The pull request's state at its current head (`readPrState`); it may throw, which holds the approval back. */
  readState: (repo: string, number: number) => Promise<PrState>
  /** config.toml read afresh for the repository; null when it cannot be read. */
  readSettings: (repo: string) => Promise<PostSettings | null>
}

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
    | 'listApprovalHolds'
    | 'settleApprovalHold'
    | 'recordApproval'
    | 'logApproval'
    | 'getPin'
    | 'getCheck'
    | 'saveCheck'
    | 'listJobs'
    | 'raiseNotification'
    | 'addEvent'
  >
  clock: Clock
  approval?: ApprovalPassDeps
  /**
   * Replaces `APPROVAL_ENABLED` for the re-decision of a held approval. Only tests pass it; no file under `src`
   * other than this one and the publish step may name it (`tests/lint/policy-switch-override.test.ts`).
   */
  approvalSwitchOverride?: boolean
  /** A dry run queues nothing and raises nothing: it writes one history line saying what it would have done. */
  dry: boolean
  /**
   * What the last pass logged, kept by the caller and updated by the pass, so a line that would repeat
   * is not written again until it changes. A caller without one logs every time.
   */
  memory?: {
    unread: string
    dry: string
    wait: string
    removed?: Set<string>
    /** Jobs whose approval this process already dismissed: not asked of GitHub again. */
    dismissed?: Set<number>
  }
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
  /** Approvals dismissed, and held approvals posted. */
  withdrawn: number
  approved: number
  /** In a dry run: the dismissals and approvals it would have made. */
  wouldWithdraw: number
  wouldApprove: number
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

const DRY_LINE = (report: HeadMovePassReport, reasons: string[]): string => {
  const { wouldQueue: queue, wouldNotify: notify, wouldWithdraw, wouldApprove } = report
  const approvals =
    wouldWithdraw + wouldApprove === 0
      ? ''
      : `, dismiss ${wouldWithdraw} ${wouldWithdraw === 1 ? 'approval' : 'approvals'} and post ${wouldApprove} held ${wouldApprove === 1 ? 'approval' : 'approvals'}`
  return `head moves (dry run): would queue ${queue} ${queue === 1 ? 're-review' : 're-reviews'} and raise ${notify} ${notify === 1 ? 'needs-you notice' : 'needs-you notices'}${approvals}${
    reasons.length === 0 ? '' : ` (${reasons.join(', ')})`
  }; nothing was queued or raised${approvals === '' ? '' : ' or written'}`
}
const WAIT_LINE = (n: number): string =>
  `head moves: ${n} ${n === 1 ? 're-review waits' : 're-reviews wait'} because PRowlet's earlier draft is still pending`
const UNREAD_LINE = (n: number): string =>
  `head moves: ${n} ${n === 1 ? 'pull request' : 'pull requests'} could not be checked; tried again at the next pass`
const WITHDRAWN_LINES: Readonly<Record<WithdrawWhy, string>> = {
  head_moved: 'the head moved after PRowlet approved: its approval was dismissed',
  stopped: 'you told PRowlet to stop approving this pull request: its approval was dismissed',
  closed: 'the pull request was closed without merging: PRowlet dismissed its approval',
}
const WITHDRAW_FAILED_LINE =
  'PRowlet could not dismiss its approval on this pull request; it tries again at the next pass'
const WITHDRAW_FAILED_SENTENCE =
  'PRowlet could not take back its approval of this pull request, so check it yourself; it tries again at the next pass.'
const NO_WRITER_LINE =
  'head moves: a withdrawal was asked for, and this run has no writer to carry it out'
const APPROVED_LINE = 'the pull request state now allows it: PRowlet approved the reviewed commit'
const APPROVAL_FAILED_LINE = 'the approval of a held review could not be posted'
const APPROVAL_FAILED_SENTENCE =
  'PRowlet could not post its approval of this pull request, so it needs your own review.'
const APPROVAL_UNCONFIRMED_SENTENCE =
  'PRowlet may already have approved this pull request but could not confirm it, so check the pull request.'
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
function stillAsked(c: PullContext): boolean {
  return stillRequested(c.pull, { login: c.login, teamIds: c.deps.store.getState().teamIds })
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
  const asked = stillAsked(c)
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
      await applyWithdraw(c, decision)
      return
    case 'wait':
    case 'none':
      return
  }
}

const WITHDRAW_WHY: Readonly<Record<WithdrawReason, WithdrawWhy>> = {
  head_moved_approval_proven: 'head_moved',
  stopped_approval_proven: 'stopped',
  closed_approval_proven: 'closed',
}

/** A notification for a job with a fixed sentence; one episode, so a later pass that fails the same way raises nothing more. */
function raiseNotice(
  c: PullContext,
  jobId: number,
  headSha: string,
  sentence: string,
  episode: string,
): void {
  const { store, clock } = c.deps
  const base = needsYouNotification(
    { jobId, repo: c.repo, number: c.number, headSha, title: c.pull.title },
    sentence,
    clock.now(),
    false,
  )
  if (store.raiseNotification({ ...base, episode }) !== null) c.report.notified++
}

/**
 * Dismisses PRowlet's own approval, proven by the rules to be its approval of the stored head. A pull request closed
 * without merging is forgotten once the dismissal is done. A failed dismissal is loud (a needs-you notification, once)
 * and the approval stays recorded, so the next pass decides to withdraw it again.
 */
async function applyWithdraw(
  c: PullContext,
  decision: Extract<HeadMoveDecision, { kind: 'withdraw' }>,
): Promise<void> {
  const { repo, number } = c
  const approval = c.deps.approval
  const why = WITHDRAW_WHY[decision.reason]
  if (approval === undefined) {
    c.log({ repo, number, headSha: null, detail: NO_WRITER_LINE })
    return
  }
  if (c.deps.dry) {
    c.report.wouldWithdraw++
    return
  }
  const done = await withdrawApproval(approval.writer(), {
    repo,
    number,
    reviewId: decision.reviewId,
    why,
  })
  const jobId = jobIdOf(c, decision.record)
  if (!done.ok) {
    c.log({ repo, number, headSha: null, detail: WITHDRAW_FAILED_LINE })
    if (jobId !== null) {
      raiseNotice(
        c,
        jobId,
        decision.record.postedHead,
        WITHDRAW_FAILED_SENTENCE,
        `withdraw_failed:${jobId}`,
      )
    }
    return
  }
  c.report.withdrawn++
  if (jobId !== null && c.deps.memory !== undefined) {
    ;(c.deps.memory.dismissed ??= new Set()).add(jobId)
  }
  c.log({ repo, number, headSha: null, detail: WITHDRAWN_LINES[why] })
  if (why === 'closed') c.deps.store.forgetOutcomes(repo, number, c.deps.clock.now())
}

/** Whether the owner told PRowlet to stop approving here: a no-approve or skip label, a skipped author, or a repository that no longer approves. */
function toldToStop(pull: PullFacts, settings: PostSettings): boolean {
  const same = (a: string, b: string): boolean => asciiLower(a) === asciiLower(b)
  return (
    !settings.approve ||
    settings.publish !== 'post' ||
    pull.labels.some(
      (l) => same(l, NO_APPROVE_LABEL) || settings.skipLabels.some((s) => same(s, l)),
    ) ||
    settings.skipAuthors.some((a) => same(a, pull.author.login))
  )
}

/** The approval gates over facts read fresh, for one hold: the reason it does not hold yet, or null when every gate does. */
async function holdBlock(c: PullContext, hold: StoredApprovalHold): Promise<NotApprovedWhy | null> {
  const { approval, store, http } = c.deps
  if (approval === undefined) return 'unreadable'
  const fresh = await read(http, c.repo, c.number)
  if (!fresh.ok) return 'unreadable'
  const { pull } = fresh
  let state: PrState | null = null
  try {
    state = await approval.readState(c.repo, c.number)
  } catch {
    // an unreadable state is a gate that does not hold
  }
  const settings = await approval.readSettings(c.repo)
  let ownerSwitch: boolean
  let paused: boolean
  let pin: string | null
  try {
    const watcher = store.getState()
    ownerSwitch = approvalsOn(watcher)
    paused = watcher.paused
    pin = store.getPin(c.repo)
  } catch {
    return 'unreadable'
  }
  if (settings === null) return 'unreadable'
  const same = (a: string, b: string): boolean => asciiLower(a) === asciiLower(b)
  const closed = pull.state !== 'open' || pull.merged
  if (closed) return 'head_moved'
  return approvalBlock({
    codeSwitch: c.deps.approvalSwitchOverride ?? APPROVAL_ENABLED,
    ownerSwitch,
    optedIn:
      settings.approve &&
      pin !== null &&
      pin === hold.repositoryId &&
      pull.repositoryId === hold.repositoryId,
    posting: settings.publish === 'post',
    paused,
    skipped:
      pull.labels.some((l) => settings.skipLabels.some((s) => same(s, l))) ||
      settings.skipAuthors.some((a) => same(a, pull.author.login)),
    requested: stillRequested(pull, { login: c.login, teamIds: store.getState().teamIds }),
    labelBlocks: pull.labels.some((l) => same(l, NO_APPROVE_LABEL)),
    // the review that was held had its intent lens: only such a review is held
    intentRan: true,
    reviewedHead: hold.headSha,
    currentHead: pull.headSha,
    state,
    staleAcknowledged: settings.acceptStaleApproval,
  })
}

/** An approval of the held head exists on GitHub: record it as the job's outcome and tell the owner. */
function recordHeldApproval(c: PullContext, hold: StoredApprovalHold, reviewId: number): void {
  const { store, clock } = c.deps
  const now = clock.now()
  const id = String(reviewId)
  const notification = /^[0-9]{1,15}$/.test(id)
    ? publisherNotification(
        {
          kind: 'approved',
          job: {
            jobId: hold.jobId,
            repo: c.repo,
            number: c.number,
            headSha: hold.headSha,
            title: c.pull.title,
          },
          reviewId: id,
          dry: false,
        },
        now,
      )
    : undefined
  store.recordApproval(hold.jobId, reviewId, now, notification)
  c.report.approved++
  c.log({ repo: c.repo, number: c.number, headSha: hold.headSha, detail: APPROVED_LINE })
}

/** The review GitHub holds as PRowlet's approval of the head, or null. */
async function approvalOnGithub(c: PullContext, hold: StoredApprovalHold): Promise<number | null> {
  const found = await findViewerReviews(c.deps.http, c.repo, c.number, c.login, hold.headSha)
  return found.postedState === 'APPROVED' ? found.postedForHead : null
}

/**
 * One held approval, every pass until it ends. It ends when the pull request closed, its head moved or the owner is no
 * longer asked; otherwise it waits until every approval gate holds over facts read right now, then writes the record
 * and the approval. One attempt per head: a head that has a record is never approved again, only looked for.
 */
async function reDecide(c: PullContext, hold: StoredApprovalHold): Promise<void> {
  const { store, clock } = c.deps
  if (c.deps.approval === undefined) return
  const open = c.pull.state === 'open' && !c.pull.merged
  if (!open || asciiLower(c.pull.headSha) !== asciiLower(hold.headSha) || !stillAsked(c)) {
    if (!c.deps.dry) store.settleApprovalHold(hold.jobId, clock.now())
    return
  }
  if ((await holdBlock(c, hold)) !== null) return
  if (c.deps.dry) {
    c.report.wouldApprove++
    return
  }
  const settle = (): void => store.settleApprovalHold(hold.jobId, clock.now())
  const notice = (sentence: string, why: string): void => {
    raiseNotice(c, hold.jobId, hold.headSha, sentence, `approval:${hold.jobId}`)
    c.log({ repo: c.repo, number: c.number, headSha: hold.headSha, detail: why })
    settle()
  }
  const logged = store.logApproval(c.repo, c.number, hold.headSha, clock.now())
  if (logged === 'already') {
    const existing = await approvalOnGithub(c, hold)
    if (existing === null) notice(APPROVAL_UNCONFIRMED_SENTENCE, APPROVAL_FAILED_LINE)
    else recordHeldApproval(c, hold, existing)
    return
  }
  const posted = await postHeldApproval({
    repo: c.repo,
    number: c.number,
    head: hold.headSha,
    ownerLogin: c.login,
    writer: c.deps.approval.writer(),
  })
  if (posted.ok) {
    recordHeldApproval(c, hold, posted.reviewId)
    return
  }
  // A failure that may have approved anyway: look before saying it did not.
  if (AMBIGUOUS.has(posted.kind as WriteFailureKind)) {
    const existing = await approvalOnGithub(c, hold)
    if (existing !== null) {
      recordHeldApproval(c, hold, existing)
      return
    }
    notice(APPROVAL_UNCONFIRMED_SENTENCE, APPROVAL_FAILED_LINE)
    return
  }
  notice(APPROVAL_FAILED_SENTENCE, APPROVAL_FAILED_LINE)
}

/**
 * The facts for the rules, with what an approved record needs: the viewer's reviews (read only when the head moved,
 * the pull request closed or the owner told PRowlet to stop, and an approval of this process's has not already been
 * dismissed) and the stop signal. Null when a read the rules need failed, so the pull request waits for the next pass.
 * Without approval dependencies the facts carry no reviews, as before.
 */
async function withApprovalFacts(
  deps: HeadMovePassDeps,
  pull: PullFacts,
  outcomes: readonly StoredOutcome[],
  facts: HeadMoveFacts,
  login: string,
): Promise<HeadMoveFacts | null> {
  const { approval } = deps
  const approved = outcomes.filter((o) => o.kind === 'approved' && o.reviewId !== null)
  if (approval === undefined || approved.length === 0) return facts
  const open = facts.state === 'open'
  const moved = approved.some((o) => asciiLower(o.postedHead) !== asciiLower(pull.headSha))
  let stop = false
  if (open) {
    const settings = await approval.readSettings(pull.repo)
    stop = settings !== null && toldToStop(pull, settings)
  }
  const dismissed = deps.memory?.dismissed
  const pending = approved.filter((o) => dismissed?.has(o.jobId) !== true)
  const synthetic: HeadMoveReview[] = approved
    .filter((o) => dismissed?.has(o.jobId) === true && o.reviewId !== null)
    .map((o) => ({ id: o.reviewId as number, authorLogin: login, state: 'DISMISSED', body: null }))
  if (pending.length === 0 || !(moved || stop || facts.state === 'closed')) {
    return { ...facts, reviews: synthetic, stop }
  }
  const listed = await listReviews(deps.http, pull.repo, pull.number)
  if (listed === null) return null
  const known = new Set(listed.map((r) => r.id))
  return { ...facts, reviews: [...listed, ...synthetic.filter((r) => !known.has(r.id))], stop }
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
    withdrawn: 0,
    approved: 0,
    wouldWithdraw: 0,
    wouldApprove: 0,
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
  let holds: StoredApprovalHold[] = []
  try {
    login = store.getState().login
    pulls = store.listOutcomePulls(MAX_PULLS_PER_PASS)
    if (deps.approval !== undefined) {
      holds = store.listApprovalHolds(MAX_PULLS_PER_PASS)
      // a pull request with a hold but no approved or needs-you outcome is looked at too
      const seen = new Set(pulls.map((p) => `${asciiLower(p.repo)}#${p.number}`))
      for (const hold of holds) {
        const key = `${asciiLower(hold.repo)}#${hold.number}`
        if (!seen.has(key)) {
          seen.add(key)
          pulls.push({ repo: hold.repo, number: hold.number })
        }
      }
    }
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
      const pullHolds = holds.filter(
        (h) => asciiLower(h.repo) === asciiLower(repo) && h.number === number,
      )
      if (outcomes.length === 0) {
        // a hold whose outcome was forgotten has nothing left to approve
        for (const hold of pullHolds) store.settleApprovalHold(hold.jobId, clock.now())
        continue
      }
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
      const enriched = await withApprovalFacts(deps, got.pull, outcomes, facts, login)
      if (enriched === null) {
        unread.push(`${repo}#${number}`)
        continue
      }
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
      for (const decision of decideHeadMoves({ records, facts: [enriched], viewerLogin: login })) {
        await apply(c, decision)
      }
      for (const hold of pullHolds) await reDecide(c, hold)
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
      report.wouldQueue + report.wouldNotify + report.wouldWithdraw + report.wouldApprove === 0
        ? ''
        : DRY_LINE(report, [...reasons].sort())
    if (line !== '' && (memory === undefined || memory.dry !== line)) {
      log({ repo: null, number: null, headSha: null, detail: line })
    }
    if (memory !== undefined) memory.dry = line
  }
  return report
}
