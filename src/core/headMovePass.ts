// The head-move pass: for the pull requests PRowlet spoke on, notice that the head moved since (or that
// the owner told it to stop, or that the pull request closed) and do what the owner chose for each stored
// outcome. `decideHeadMoves` (headMoves.ts) decides; this module reads and applies. Its two writes on GitHub
// are the dismissal of PRowlet's own approval (withdraw.ts) and the approval of a held review once the pull
// request's state allows it (publisher.ts); every other change is to PRowlet's own state database (forget an
// outcome, queue a re-review, raise a notification, add a history line), and every GitHub read goes through the
// read-only port.
//
//   listOutcomePulls(pulls_per_pass) + listApprovalHolds(holds_per_pass) ─► per pull request:
//        one pull read, then first each due hold whose approval may be live (an unconfirmed write, or a held hold whose
//        head already has its approval record): its approval is looked for and, found, recorded, before any decision
//        listOutcomes ─► records       the pull read ─► facts       the viewer's reviews, read only when an
//                  └──────────────────────┬──────────────────────  approved record may need withdrawing
//                                  decideHeadMoves
//                                         │
//        forget ─────► forgetOutcomes (hides the rows, deletes nothing)
//        re_review ──► one queued job for the new head, flagged `rereview` (never a head with a job already);
//                      held while PRowlet's own earlier draft is still pending, and after a needs-you or a draft not
//                      queued once the owner is off the reviewer list without having reviewed it (one reviews read);
//                      with `[rereview] on_new_commits` on, after any outcome (a Comment included), and only once the new
//                      head has been the head for `quiet_minutes` (from when this pass first saw it)
//        needs_you ──► one notification per record, fixed sentence
//        wait, none ─► nothing
//        withdraw ───► dismiss the approval (head or base branch moved, told to stop, closed unmerged); a failed dismissal raises a
//                      needs-you notification and is tried again at the next pass; a closed pull request is then forgotten
//        (no forget at all while the pull request has an open hold whose approval may be live, due or not)
//
//   each open approval hold (a Comment held back from approval by the pull request's state alone, or by another reviewer's request for changes), same head:
//        gone, moved, owner not asked ─► the hold ends
//        every gate over facts read now holds ─► the approval record, one approval, the outcome becomes `approved`
//        a gate does not hold ─► the hold waits for the next pass (no model pass, no new review)
//
// A GitHub read that fails is soft: the pull request is skipped this pass and tried again at the
// next one, with one fixed history line per pass naming how many. Nothing from GitHub or the model
// reaches a notification sentence or a history line: only fixed words, and the pull request's own
// title in the notification's title field, as every other notification carries it.

import { NO_APPROVE_LABEL, hasLabel, onSkipList } from './approvalGates.js'
import {
  holdMayBeLive,
  holdNeedsRead,
  nextHoldCheck,
  outcomeStands,
  reDecideHold,
} from './approvalHolds.js'
import type { ApprovalPassDeps, HoldEnv } from './approvalHolds.js'
import { sameLogin } from './account.js'
import { gate, stillRequested } from './gate.js'
import { isOwnPull } from './publication-policy.js'
import { getPullWithText } from './github-api.js'
import type { PullWithText } from './github-api.js'
import { GithubError } from './github-errors.js'
import { decideHeadMoves } from './headMoves.js'
import { ownCountsFrom, ownScopeOf } from './watch-scope.js'
import type { WatchConfig } from './watch-scope.js'
import type {
  HeadMoveDecision,
  HeadMoveFacts,
  HeadMoveMalformedReason,
  HeadMoveNeedsYouReason,
  HeadMoveRecord,
  HeadMoveReview,
} from './headMoves.js'
import type { Limits } from './limits.js'
import { adoptLostRequests, stepRequest } from './requestPass.js'
import { asciiLower } from './marker.js'
import {
  findViewerReviews,
  listReviews,
  ownerHasNotReviewedSince,
  requestRemovedByHand,
} from './publishFacts.js'
import { needsYouNotification } from './notifications.js'
import type { Clock } from './ports.js'
import type { PostSettings } from './watch-scope.js'
import type { WithdrawWriter } from './review-writer-types.js'
import { withdrawApproval } from './withdraw.js'
import { WITHDRAWN_LINES } from './history.js'
import type {
  GithubHttp,
  StoredApprovalHold,
  StoredChangeRequest,
  StoredOutcome,
  WatchStore,
} from './watch-ports.js'
import type { HistoryEvent, PullFacts, QueuedJob } from './watch-types.js'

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
    | 'endApprovalForBase'
    | 'requeueForNewBase'
    | 'restartQuiet'
    | 'listApprovalHolds'
    | 'hasLiveApprovalHold'
    | 'settleApprovalHold'
    | 'deferApprovalHold'
    | 'leaveApprovalUnconfirmed'
    | 'markApprovalSettled'
    | 'recordApproval'
    | 'patchState'
    | 'touchJobNotifications'
    | 'logApproval'
    | 'approvalLogged'
    | 'listLiveChangeRequests'
    | 'listReviewRecords'
    | 'listPullRetention'
    | 'liveChangeRequest'
    | 'changeRequestIds'
    | 'listLostChangeRequests'
    | 'adoptLostChangeRequest'
    | 'recordChangeRequest'
    | 'settleChangeRequest'
    | 'refuseChangeRequest'
    | 'markOwnDismissal'
    | 'deferChangeRequest'
    | 'listStandingChangeRequests'
    | 'getPin'
    | 'getLatestReviewRecord'
    | 'listDismissals'
    | 'getCheck'
    | 'saveCheck'
    | 'listJobs'
    | 'noteHeadSeen'
    | 'noteRead'
    | 'headSeenAt'
    | 'raiseNotification'
    | 'addEvent'
  >
  clock: Clock
  /** Says where `own_pull_requests` is on; absent, no pull request of the owner's own is followed up. */
  watch?: WatchConfig
  /**
   * `reserve_requests`: while it holds, a pull request that does not stand (no unsettled approval of PRowlet's own, no
   * hold whose approval may be live: unconfirmed, or held with its record written) is not read (it waits for the next pass), and a standing one is read through `approvedHttp`, which
   * the reserve does not guard: a moved head must never leave an approval standing until the hourly reset.
   */
  reserve?: { heldUntil(): number | null; approvedHttp: GithubHttp }
  approval?: ApprovalPassDeps
  /**
   * `[rereview] on_new_commits`: a push to a pull request PRowlet has reviewed brings it back for a follow-up review.
   * Absent or false keeps the earlier behaviour: a Comment or a draft waits for a re-request, and a needs-you or
   * approved outcome is re-reviewed at once.
   */
  onNewCommits?: boolean
  /** Pull requests under review: this pass decides nothing for them. A lost request for changes is still recorded. */
  leave?: readonly { repo: string; number: number }[]
  /** `[rereview] quiet_minutes`: how long the new head must have been the head first (with `onNewCommits`). Absent counts as 0. */
  quietMinutes?: number
  /** `[rereview] keep_review_days`: how long a request on a closed pull request is watched; absent or 0, for ever. */
  keepReviewDays?: number
  /**
   * Replaces the switch in code (`codeSwitch`) for the re-decision of a held approval. Only tests pass it, through
   * `Ports.approvalSwitchOverride` (`tests/lint/policy-switch-override.test.ts` pins where it may be named).
   */
  approvalSwitchOverride?: boolean
  /** `pulls_per_pass`, `reserved_non_approval_pulls` and `holds_per_pass`: how many one pass looks at; null looks at all. */
  limits: Pick<Limits, 'pullsPerPass' | 'reservedNonApprovalPulls' | 'holdsPerPass'>
  /** A dry run queues nothing and raises nothing: it writes one history line saying what it would have done. */
  dry: boolean
  /** The pinned GitHub account: a stored login that is not this one is not known yet, and the pass waits. */
  account: string
  /**
   * What the last pass logged, kept by the caller and updated by the pass, so a line that would repeat
   * is not written again until it changes. A caller without one logs every time.
   */
  memory?: {
    unread: string
    dry: string
    wait: string
    removed?: Set<string>
    /** When each pull request's timeline could last not be read, by `repo#number`. */
    timelineUnread?: Map<string, number>
    /** The wait last set for each request whose pull request could not be read, by the request's job. */
    requestUnread?: Map<number, number>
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
  /** Requests for changes of PRowlet's own taken back, and in a dry run the ones it would take back. */
  cleared: number
  wouldClear: number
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
  const { wouldQueue: queue, wouldNotify: notify, wouldWithdraw, wouldApprove, wouldClear } = report
  const takeBack =
    wouldClear === 0
      ? ''
      : `, take back ${wouldClear} ${wouldClear === 1 ? 'request' : 'requests'} for changes`
  const approvals =
    wouldWithdraw + wouldApprove + wouldClear === 0
      ? ''
      : `, dismiss ${wouldWithdraw} ${wouldWithdraw === 1 ? 'approval' : 'approvals'}${takeBack} and post ${wouldApprove} held ${wouldApprove === 1 ? 'approval' : 'approvals'}`
  return `new commits (dry run): would queue ${queue} new ${queue === 1 ? 'review' : 'reviews'} and tell you ${notify} ${notify === 1 ? 'time' : 'times'} that a pull request needs you${approvals}${
    reasons.length === 0 ? '' : ` (${reasons.join(' ')})`
  }; nothing was queued or raised${approvals === '' ? '' : ' or written'}`
}
const WAIT_LINE = (n: number): string =>
  `${n} new ${n === 1 ? 'review waits' : 'reviews wait'} because PRowlet's earlier draft is still pending`
const UNREAD_LINE = (n: number): string =>
  `${n} ${n === 1 ? 'pull request' : 'pull requests'} could not be checked for new commits, and will be at the next check`
const WITHDRAW_FAILED_LINE =
  'PRowlet could not dismiss its approval on this pull request; it tries again at the next check'
const WITHDRAW_FAILED_SENTENCE =
  'PRowlet could not take back its approval of this pull request, so check it yourself; it tries again at the next pass.'
const NO_WRITER_LINE = 'an approval was to be dismissed, but this run cannot write to GitHub'
const QUEUED_LINE = 'queued a new review: new commits arrived after PRowlet posted'
const FOLLOW_UP_LINE = 'queued a follow-up review: new commits since the last review'
const BASE_QUEUED_LINE =
  'queued a new review of the same commit: the base branch changed after PRowlet approved'
const REQUEST_BASE_QUEUED_LINE =
  "queued a new review of the same commit: the base branch changed while PRowlet's request for changes stands"
const LISTED_LINE =
  'added to the backlog: your pull request has new commits, and it was reviewed before own_pull_requests was turned on'
const NEEDS_YOU_LINE = 'it needs you: new commits arrived and PRowlet could not act on its own'
const FORGOT_LINE = 'PRowlet stopped watching it: the pull request is closed or merged'
const REMOVED_LINE =
  'no new review until you are asked again: new commits arrived after it needed you, but you were taken off its reviewers'
const REMOVED_AFTER_LINE =
  'no follow-up review until you are asked again: new commits arrived after PRowlet posted, but you were taken off its reviewers'
const UNPROVEN_LINE =
  'no follow-up review is queued: new commits arrived, but you are not a requested reviewer now and nothing shows the review was yours to ask for, or you reviewed it yourself since'
const NO_LOGIN_LINE = 'new commits were not checked for: your GitHub login is not known yet'

function toRecord(o: StoredOutcome): HeadMoveRecord {
  return {
    repositoryId: o.repositoryId,
    repo: o.repo,
    number: o.number,
    kind: o.kind,
    reviewId: o.reviewId,
    postedHead: o.postedHead,
    baseRef: o.baseRef,
    baseEnded: o.baseEnded,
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
    baseRef: pull.baseRef,
    reviews: [],
  }
}

/** Failures that say the next read will fail too: the rest of the pass waits. */
const SHARED_FAULT: ReadonlySet<string> = new Set([
  'network',
  'auth',
  'token_unavailable',
  'account_unavailable',
  'account_mismatch',
  'rate_limited',
])

type Read = ({ ok: true } & PullWithText) | { ok: false; stopPass: boolean }

/** The first wait before an unreadable pull request with a request of PRowlet's own is read again, and the longest. */
export const UNREADABLE_REQUEST_FIRST_MS = 5 * 60_000
export const UNREADABLE_REQUEST_MAX_MS = 60 * 60_000

/**
 * A live request whose pull request cannot be read (deleted, no access) is not due again for a while, twice as long
 * each time up to an hour, so that it does not take a place among the first requests of every pass. Without the caller's
 * memory the wait is always the first one.
 */
function deferUnreadable(deps: HeadMovePassDeps, row: StoredChangeRequest): void {
  const memory = deps.memory
  const before = memory?.requestUnread?.get(row.jobId)
  const wait =
    before === undefined
      ? UNREADABLE_REQUEST_FIRST_MS
      : Math.min(before * 2, UNREADABLE_REQUEST_MAX_MS)
  deps.store.deferChangeRequest(row.jobId, deps.clock.now() + wait)
  if (memory === undefined) return
  const waits = (memory.requestUnread ??= new Map())
  // only the requests still live are remembered
  const live = new Set(deps.store.listStandingChangeRequests().map((r) => r.jobId))
  for (const id of waits.keys()) if (!live.has(id)) waits.delete(id)
  waits.set(row.jobId, wait)
}

async function read(http: GithubHttp, repo: string, number: number): Promise<Read> {
  try {
    const got = await getPullWithText(http, repo, number)
    return got === null ? { ok: false, stopPass: false } : { ok: true, ...got }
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
  /** When the soonest quiet period of a colleague's pull request ends, among those this pass read. */
  quiet: { readyAt: number }
  /** `[rereview] on_new_commits` is on: the queued job is a follow-up, and says so. */
  onNewCommits: boolean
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
  return stillRequested(c.pull, { login: c.login, teamIds: c.deps.store.getState().teamIds }, true)
}

/** A timeline that could not be read is not asked for again for this long. */
const TIMELINE_RETRY_MS = 60 * 60_000

/** Whether the owner was taken off by hand; null when the timeline cannot say. Read only when it decides something. */
async function removedByHand(c: PullContext): Promise<boolean | null> {
  const key = `${c.repo}#${c.number}`
  const memory = c.deps.memory
  const failed = memory?.timelineUnread?.get(key)
  if (failed !== undefined && c.deps.clock.now() - failed < TIMELINE_RETRY_MS) return null
  const owner = { login: c.login, teamIds: c.deps.store.getState().teamIds }
  const removed = await requestRemovedByHand(c.deps.http, c.repo, c.number, owner)
  if (removed === null && memory !== undefined) {
    memory.timelineUnread ??= new Map()
    memory.timelineUnread.set(key, c.deps.clock.now())
  }
  return removed
}

/**
 * Whether a re-review after a needs-you or draft record is held back or dropped. One reviews read serves both rules
 * (a draft record always has a review id, so it takes the draft path):
 *
 * - hold: the record came with a private draft and PRowlet's own pending review is still on the pull request
 *   (GitHub would refuse a second one, so a re-review would be paid for and not posted), or the reviews could
 *   not be read. Tried again next pass.
 * - stop: the owner is no longer a requested reviewer and was taken off by hand (`removedByHand`). Nothing is
 *   queued for this head; no later pass reads again for it. When the timeline cannot say, nothing is queued unless
 *   the owner submitted a review of the pull request, and the next pass reads again.
 *
 * A pull request that still asks for the owner needs no read unless the record came with a draft.
 */
async function reReviewAllowed(
  c: PullContext,
  record: HeadMoveRecord,
  head: string,
): Promise<boolean> {
  if (record.kind !== 'needs_you' && record.kind !== 'draft') return true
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
  if (asked) return true
  const removed = await removedByHand(c)
  if (removed === false) return true
  if (removed === true) {
    if (!c.deps.dry) logOnce(c, head, REMOVED_LINE)
    return false
  }
  if (found.submitted) return true
  c.unread.push(`${c.repo}#${c.number}`)
  return false
}

/** One history line per pull request and head for as long as the caller's memory holds it; every time without one. */
function logOnce(c: PullContext, head: string, detail: string, tag = ''): void {
  const memory = c.deps.memory
  const key = `${c.repo}#${c.number}@${head}${tag}`
  if (memory !== undefined) {
    memory.removed ??= new Set()
    if (memory.removed.has(key)) return
    memory.removed.add(key)
  }
  c.log({ repo: c.repo, number: c.number, headSha: head, detail })
}

/**
 * `newBase` is a head that did not move on another base branch: the job that approved it is queued again (there is one
 * job per head), once its approval is over.
 *
 * `own` is a request for changes of PRowlet's own that stands: the job that wrote it is the one this follows, and the
 * follow-up is made whatever `[rereview] on_new_commits` says, since the request itself took the owner off the reviewers.
 * Only a review of the base the pull request has now can take the request back, so a finished job for this head that read
 * another base is queued again, once for each change of base.
 */
async function queueReReview(
  c: PullContext,
  head: string,
  record: HeadMoveRecord,
  own?: { jobId: number },
  newBase = false,
): Promise<void> {
  if (own === undefined && isOwnPull(c.pull.author.login, c.login)) {
    queueOwnFollowUp(c, head, record)
    return
  }
  const { store, clock } = c.deps
  const { repo, number, pull } = c
  const existing = c.allJobs()
  const sameHead = existing.filter(
    (j) => asciiLower(j.repo) === asciiLower(repo) && j.number === number && j.headSha === head,
  )
  // Any job for this head, in any state, means it was asked for or done: never queued again, but for another base.
  const again = newBase
    ? sameHead.find((j) => j.id === jobIdOf(c, record))
    : own === undefined
      ? undefined
      : sameHead.find((j) => j.state === 'done' && !j.dry && j.baseRef !== pull.baseRef)
  if (again === undefined ? newBase || sameHead.length > 0 : again.state !== 'done') return
  if (!(await reReviewAllowed(c, record, head))) return
  // The job the record came from (never a superseded one; a record whose job is gone proves nothing).
  const earlierId = own?.jobId ?? jobIdOf(c, record)
  const earlier = existing.find((j) => j.id === earlierId && j.state !== 'superseded')
  const proven = earlier !== undefined && (earlier.ownerRequested || earlier.asked > 0)
  // A Comment or an approval took the owner off the requested reviewers, and a follow-up that ended as a draft or a
  // needs-you carries that on from the job it followed. The follow-up counts as requested only on the proof that the
  // earlier review was, and only while the owner has not reviewed by hand since PRowlet's last review of theirs.
  const spent =
    record.kind === 'posted' || record.kind === 'approved' || earlier?.requestSpent === true
  if ((c.onNewCommits || own !== undefined) && spent && !stillAsked(c)) {
    // without that proof nothing says the owner asked for this pull request
    const standsIn = proven
      ? await ownerHasNotReviewedSince(c.deps.http, repo, number, c.login, pull.headSha)
      : false
    if (standsIn === null) {
      c.unread.push(`${repo}#${number}`)
      return
    }
    if (!standsIn) {
      if (!c.deps.dry) logOnce(c, head, UNPROVEN_LINE, ':unproven')
      return
    }
  }
  // After a Comment or an approval the owner is off the list either way, so only the timeline tells a request that was
  // used up from one taken back by hand. A timeline that cannot say leaves the follow-up queued. A request for changes
  // of PRowlet's own is followed whatever it says: only a later review can take it back.
  const posted = record.kind === 'posted' || record.kind === 'approved'
  if (posted && own === undefined && !stillAsked(c)) {
    if (c.deps.memory?.removed?.has(`${repo}#${number}@${head}`) === true) return
    if ((await removedByHand(c)) === true) {
      if (!c.deps.dry) logOnce(c, head, REMOVED_AFTER_LINE)
      return
    }
  }
  if (c.deps.dry) {
    c.report.wouldQueue++
    return
  }
  if (again !== undefined) {
    const requeued = store.requeueForNewBase({
      id: again.id,
      baseRef: pull.baseRef,
      baseSha: pull.baseSha,
      now: clock.now(),
    })
    if (!requeued) return
    c.report.queued++
    c.log({
      repo,
      number,
      headSha: head,
      detail: own === undefined ? BASE_QUEUED_LINE : REQUEST_BASE_QUEUED_LINE,
    })
    return
  }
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
      ownerRequested: proven,
      requestSpent: spent,
    },
  )
  if (saved.job !== 'inserted') return
  c.report.queued++
  c.log({
    repo,
    number,
    headSha: head,
    detail: c.onNewCommits || own !== undefined ? FOLLOW_UP_LINE : QUEUED_LINE,
  })
}

/**
 * The follow-up of a pull request of the owner's own. Nobody is asked to review it, so none of the rules about who was
 * asked apply; `[rereview]`, `own_pull_requests`, the draft state and the skip labels do. After a review from before the
 * key was last turned on, the new commits wait in the backlog.
 */
function queueOwnFollowUp(c: PullContext, head: string, record: HeadMoveRecord): void {
  const { store, clock, watch } = c.deps
  const { repo, number, pull } = c
  if (!c.onNewCommits || watch === undefined) return
  const scope = ownScopeOf(watch, pull.repo)
  const { teamIds } = store.getState()
  // nothing is queued that the claim would only drop
  if (scope === null || !gate(pull, { login: c.login, teamIds }, watch).ok) return
  // A job that was taken back before it ran does not count: nothing else would queue this head again.
  const taken = c
    .allJobs()
    .some(
      (j) =>
        asciiLower(j.repo) === asciiLower(repo) &&
        j.number === number &&
        j.headSha === head &&
        j.state !== 'superseded' &&
        j.state !== 'dropped',
    )
  if (taken) return
  if (c.deps.dry) {
    c.report.wouldQueue++
    return
  }
  const since = ownCountsFrom(store.getState(), watch, pull.repo)
  const listed = since === undefined || Date.parse(record.postedAt) < since
  const previous = store.getCheck(repo, number)
  const saved = store.saveCheck(
    {
      repo,
      number,
      seenUpdatedAt: previous?.seenUpdatedAt ?? null,
      verdict: 'accepted',
      reason: null,
      baseline: listed || previous?.baseline === true,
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
      via: 'user',
      state: listed ? 'backlog' : 'queued',
      source: 'search',
      rereview: true,
    },
  )
  if (saved.job !== 'inserted') return
  if (!listed) c.report.queued++
  c.log({ repo, number, headSha: head, detail: listed ? LISTED_LINE : FOLLOW_UP_LINE })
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
    c.reasons.add(sentenceFor(decision.reason))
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
      await queueReReview(
        c,
        decision.head,
        decision.record,
        undefined,
        decision.reason === 'base_moved',
      )
      return
    case 'needs_you':
      // nobody's review of the owner's own pull request is waited for
      if (!isOwnPull(c.pull.author.login, c.login)) raiseNeedsYou(c, decision)
      return
    case 'none':
      // an approval found already dismissed needs no more reads
      if (decision.reason === 'already_dismissed') settledApproval(c, decision.record)
      if (decision.reason === 'new_head_in_quiet_period') noteQuiet(c)
      return
    case 'withdraw':
    case 'wait':
      return
  }
}

/** The claim holds the owner's own reviews back shortly before this one is ready (`ownQueue.ts`). */
function noteQuiet(c: PullContext): void {
  if (isOwnPull(c.pull.author.login, c.login)) return
  const seen = c.deps.store.headSeenAt(c.repo, c.number, c.pull.headSha)
  if (seen === null || seen === undefined) return
  c.quiet.readyAt = Math.min(c.quiet.readyAt, seen + (c.deps.quietMinutes ?? 0) * 60_000)
}

/** Remembers, in the state database, that this record's approval is gone, so its reviews are not read again. */
function settledApproval(c: PullContext, record: HeadMoveRecord): void {
  const jobId = jobIdOf(c, record)
  if (jobId !== null) c.deps.store.markApprovalSettled(jobId, c.deps.clock.now())
}

/**
 * Applies one pull request's decisions in this order: every withdrawal first, then the rest. A pull request is not
 * forgotten while a proven withdrawal for it is unresolved (the dismissal failed), or while `keep` says it has a hold
 * whose approval may be live (its outcome must stay so a found approval can be recorded and taken back), so the next
 * pass tries again; once every withdrawal is done, a pull request closed without merging is forgotten.
 */
async function applyAll(
  c: PullContext,
  decisions: HeadMoveDecision[],
  keep: boolean,
): Promise<void> {
  let unresolved = keep
  let closedWithdrawn = false
  // written before the dismissal, so a pass cut short still knows the approval is over if the base moves back
  const quietAgain = endForBase(c, decisions) && restartQuiet(c)
  for (const decision of decisions) {
    if (decision.kind !== 'withdraw') continue
    const done = await applyWithdraw(c, decision)
    if (!done) unresolved = true
    else if (decision.reason === 'closed_approval_proven' && !c.deps.dry) closedWithdrawn = true
  }
  for (const decision of decisions) {
    if (decision.kind === 'withdraw') continue
    if (decision.kind === 'forget' && unresolved) continue
    if (decision.kind === 're_review' && quietAgain) continue
    await apply(c, decision)
  }
  if (closedWithdrawn && !unresolved) {
    c.deps.store.forgetOutcomes(c.repo, c.number, c.deps.clock.now())
  }
}

/** Records an approval this pass found over because of the base branch. Whether it is the first time it was found. */
function endForBase(c: PullContext, decisions: HeadMoveDecision[]): boolean {
  if (c.deps.dry) return false
  let first = false
  for (const decision of decisions) {
    const over =
      (decision.kind === 'withdraw' && decision.reason === 'base_moved_approval_proven') ||
      // one that GitHub or the owner dismissed first
      (decision.kind === 'none' &&
        decision.reason === 'already_dismissed' &&
        Boolean(decision.record.baseRef) &&
        decision.record.baseRef !== c.pull.baseRef)
    const jobId = over ? jobIdOf(c, decision.record) : null
    if (jobId !== null && c.deps.store.endApprovalForBase(jobId)) first = true
  }
  return first
}

/**
 * With follow-ups on, a change of base waits out the quiet period like a new commit, counted from now; the head did not
 * move, so its own time says nothing. Whether the re-review is to wait.
 */
function restartQuiet(c: PullContext): boolean {
  if (!c.onNewCommits || (c.deps.quietMinutes ?? 0) <= 0) return false
  c.deps.store.restartQuiet(c.repo, c.number, c.pull.headSha, c.deps.clock.now())
  return true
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
): Promise<boolean> {
  const { repo, number } = c
  const approval = c.deps.approval
  if (approval === undefined) {
    c.log({ repo, number, headSha: null, detail: NO_WRITER_LINE })
    return false
  }
  if (c.deps.dry) {
    c.report.wouldWithdraw++
    return true
  }
  let writer: WithdrawWriter
  try {
    writer = approval.writer()
  } catch {
    // No writer is handed out once a stop is asked for: the withdrawal waits for the next pass.
    return false
  }
  const done = await withdrawApproval(writer, {
    repo,
    number,
    reviewId: decision.reviewId,
    why: decision.reason,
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
    return false
  }
  c.report.withdrawn++
  settledApproval(c, decision.record)
  c.log({ repo, number, headSha: null, detail: WITHDRAWN_LINES[decision.reason] })
  return true
}

/** Whether the owner told PRowlet to stop approving here: a no-approve or skip label, a skipped author, or a repository that no longer approves. */
function toldToStop(pull: PullFacts, settings: PostSettings): boolean {
  return (
    !settings.approve ||
    settings.publish !== 'post' ||
    hasLabel(pull.labels, [NO_APPROVE_LABEL]) ||
    onSkipList(settings, { labels: pull.labels, authorLogin: pull.author.login })
  )
}

/**
 * The facts for the rules, with what an approved record needs: the viewer's reviews (read only when the head moved,
 * the pull request closed or the owner told PRowlet to stop, and the approval is not already recorded as withdrawn)
 * and the stop signal. Null when a read the rules need failed, so the pull request waits for the next pass.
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
  let stop = false
  if (open) {
    const settings = await approval.readSettings(pull.repo)
    stop = settings !== null && toldToStop(pull, settings)
  }
  const pending = approved.filter((o) => !o.approvalSettled)
  const moved = pending.some(
    (o) =>
      asciiLower(o.postedHead) !== asciiLower(pull.headSha) ||
      o.baseEnded ||
      (o.baseRef !== '' && o.baseRef !== pull.baseRef),
  )
  const synthetic: HeadMoveReview[] = approved
    .filter((o) => o.approvalSettled && o.reviewId !== null)
    .map((o) => ({ id: o.reviewId as number, authorLogin: login, state: 'DISMISSED', body: null }))
  if (pending.length === 0 || !(moved || stop || facts.state === 'closed')) {
    return { ...facts, reviews: synthetic, stop }
  }
  const listed = await listReviews(deps.http, pull.repo, pull.number)
  if (listed === null) return null
  const known = new Set(listed.map((r) => r.id))
  return { ...facts, reviews: [...listed, ...synthetic.filter((r) => !known.has(r.id))], stop }
}

/**
 * The follow-up facts: whether `on_new_commits` is on, and whether the pull request's head has been its head for the
 * quiet period. The first sight of a head is stored here (a dry run only reads it, and counts a head it has not
 * stored as first seen now); the time is PRowlet's own clock, never a commit's date.
 */
function withFollowUpFacts(
  deps: HeadMovePassDeps,
  pull: PullFacts,
  facts: HeadMoveFacts,
  repo: string,
): HeadMoveFacts {
  const now = deps.clock.now()
  const seen = deps.dry
    ? (deps.store.headSeenAt(repo, pull.number, pull.headSha) ?? now)
    : deps.store.noteHeadSeen(repo, pull.number, pull.headSha, now, facts.state)
  // the quiet wait is told always: a standing request is re-reviewed after it whatever `on_new_commits` says
  const headSettled = now - seen >= (deps.quietMinutes ?? 0) * 60_000
  return deps.onNewCommits === true
    ? { ...facts, onNewCommits: true, headSettled }
    : { ...facts, headSettled }
}

/** The deps of a pull request that stands approved: its reads bypass the request reserve. */
function withoutReserve(deps: HeadMovePassDeps, http: GithubHttp): HeadMovePassDeps {
  return { ...deps, http }
}

/** The context `queueReReview` needs for a pull request that has a request for changes standing, built before the pass has decided its outcomes. */
function requestContext(
  deps: HeadMovePassDeps,
  report: HeadMovePassReport,
  repo: string,
  number: number,
  pull: PullFacts,
  outcomes: StoredOutcome[],
  login: string,
  allJobs: () => QueuedJob[],
  log: PullContext['log'],
  shared: Pick<PullContext, 'reasons' | 'unread' | 'waiting' | 'quiet' | 'onNewCommits'>,
): PullContext {
  return {
    deps,
    report,
    repo,
    number,
    pull,
    outcomes,
    records: outcomes.map(toRecord),
    login,
    allJobs,
    log,
    ...shared,
  }
}

/** Keeps the soonest end of a colleague's quiet period; one still ahead from an earlier pass stands if it is sooner. */
function keepQuietEnd(deps: HeadMovePassDeps, found: number): void {
  try {
    const stored = deps.store.getState().followUpReadyAt
    const ahead = stored !== null && stored > deps.clock.now() ? stored : Infinity
    const soonest = Math.min(ahead, found)
    const next = soonest === Infinity ? null : soonest
    if (next !== stored) deps.store.patchState({ followUpReadyAt: next })
  } catch {
    // the claim then holds nothing back for it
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
    withdrawn: 0,
    approved: 0,
    wouldWithdraw: 0,
    wouldApprove: 0,
    cleared: 0,
    wouldClear: 0,
  }
  const onNewCommits = deps.onNewCommits === true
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
  let requestRows: StoredChangeRequest[] = []
  try {
    login = store.getState().login
    const { pullsPerPass, reservedNonApprovalPulls, holdsPerPass } = deps.limits
    // those under review are taken out before each limit, so that they cost others no place
    pulls = store.listOutcomePulls(
      pullsPerPass,
      reservedNonApprovalPulls ?? 0,
      onNewCommits,
      deps.leave,
    )
    if (deps.approval !== undefined) {
      holds = store.listApprovalHolds(holdsPerPass, clock.now(), deps.leave)
      // a pull request with a hold but no approved or needs-you outcome is looked at too
      const seen = new Set(pulls.map((p) => `${asciiLower(p.repo)}#${p.number}`))
      for (const hold of holds) {
        const key = `${asciiLower(hold.repo)}#${hold.number}`
        if (!seen.has(key)) {
          seen.add(key)
          pulls.push({ repo: hold.repo, number: hold.number })
        }
      }
      // a pull request with a live request for changes of PRowlet's own is looked at too, and first: it must never wait
      requestRows = store.listLiveChangeRequests(pullsPerPass, clock.now(), deps.leave)
      const have = new Set(pulls.map((p) => `${asciiLower(p.repo)}#${p.number}`))
      const fresh = requestRows
        .filter((row) => !have.has(`${asciiLower(row.repo)}#${row.number}`))
        .map((row) => ({ repo: row.repo, number: row.number }))
      pulls = [...fresh, ...pulls]
    }
  } catch {
    return report
  }
  // a request that GitHub made although PRowlet was told it had not (and gave up looking for) is found and tracked
  if (deps.approval !== undefined && login !== null && sameLogin(login, deps.account)) {
    await adoptLostRequests({
      http: deps.http,
      store,
      clock,
      dry: deps.dry,
      login,
      log,
      counts: report,
    })
  }
  if (pulls.length === 0) {
    if (deps.memory !== undefined) deps.memory.unread = ''
    return report
  }
  if (login === null || !sameLogin(login, deps.account)) {
    log({ repo: null, number: null, headSha: null, detail: NO_LOGIN_LINE })
    return report
  }
  let jobs: QueuedJob[] | undefined
  const allJobs = (): QueuedJob[] => (jobs ??= store.listJobs())
  const unread: string[] = []
  const reasons = new Set<string>()
  const waiting = { count: 0 }
  const quiet = { readyAt: Infinity }

  const holdEnv: HoldEnv | null =
    deps.approval === undefined
      ? null
      : {
          http: deps.http,
          store,
          clock,
          approval: deps.approval,
          switchOverride: deps.approvalSwitchOverride,
          dry: deps.dry,
          login,
          report,
          log,
        }

  for (const [at, { repo, number }] of pulls.entries()) {
    report.pulls++
    try {
      const outcomes = store.listOutcomes(repo, number)
      const requestRow = requestRows.find(
        (row) => asciiLower(row.repo) === asciiLower(repo) && row.number === number,
      )
      const pullHolds = holds.filter(
        (h) => asciiLower(h.repo) === asciiLower(repo) && h.number === number,
      )
      if (outcomes.length === 0) {
        // a hold whose outcome was forgotten has nothing left to approve
        for (const hold of pullHolds) store.settleApprovalHold(hold.jobId, clock.now())
        if (requestRow === undefined) continue
      }
      // An approval of PRowlet's own that is not yet settled, or one that may be live (a write that was not confirmed, or
      // a held approval whose head already has its record), is a safety matter: its reads never wait for the request
      // reserve. Every other pull request is left unread while the reserve holds, and so is any other held approval on a
      // standing one.
      const heldUntil = deps.reserve?.heldUntil() ?? null
      const holding = heldUntil !== null
      const mayBeLive = (h: StoredApprovalHold): boolean => holdMayBeLive(store, h)
      const standing =
        outcomes.some(outcomeStands) || pullHolds.some(mayBeLive) || requestRow !== undefined
      const passDeps =
        standing && deps.reserve !== undefined
          ? withoutReserve(deps, deps.reserve.approvedHttp)
          : deps
      const pullEnv: HoldEnv | null =
        holdEnv !== null && passDeps !== deps ? { ...holdEnv, http: passDeps.http } : holdEnv
      // A held approval that a local gate stops (a switch, the pause, the repository's settings) costs no read: it waits.
      // A held approval the pass skips during the hold is deferred to the reset: left due, it would keep its place at the
      // front of the due list and crowd an unconfirmed approval out of a capped pass.
      const readHolds: StoredApprovalHold[] = []
      for (const hold of pullHolds) {
        if (holding && standing && !mayBeLive(hold)) {
          if (!deps.dry) store.deferApprovalHold(hold.jobId, heldUntil)
          continue
        }
        if (pullEnv !== null && (await holdNeedsRead(pullEnv, hold))) readHolds.push(hold)
        else if (!deps.dry) store.deferApprovalHold(hold.jobId, nextHoldCheck(hold, clock.now()))
      }
      const decidesOutcomes = outcomes.some(
        (o) =>
          o.kind === 'approved' ||
          o.kind === 'needs_you' ||
          (onNewCommits && (o.kind === 'posted' || o.kind === 'draft')),
      )
      if (!decidesOutcomes && readHolds.length === 0 && requestRow === undefined) continue
      if (holding && !standing) {
        if (!deps.dry) for (const hold of readHolds) store.deferApprovalHold(hold.jobId, heldUntil)
        unread.push(`${repo}#${number}`)
        continue
      }
      // The turn is kept by the stored name, whether the read works or not, so a pull request that cannot be read does
      // not come first on every pass.
      if (!deps.dry) store.noteRead(repo, number, clock.now())
      const got = await read(passDeps.http, repo, number)
      const base = got.ok ? toFacts(got.pull) : null
      // the head and the state are stored only for a read that answered for this very repository
      const facts =
        got.ok && base !== null && asciiLower(got.pull.repo) === asciiLower(repo)
          ? withFollowUpFacts(passDeps, got.pull, base, repo)
          : null
      if (!got.ok || facts === null) {
        unread.push(`${repo}#${number}`)
        // not a fault of every read: this one pull request cannot be read
        if (requestRow !== undefined && !deps.dry && (got.ok || !got.stopPass)) {
          deferUnreadable(deps, requestRow)
        }
        if (!got.ok && got.stopPass) {
          // the rest would fail the same way: they are not checked either
          for (const rest of pulls.slice(at + 1)) unread.push(`${rest.repo}#${rest.number}`)
          break
        }
        continue
      }
      if (requestRow !== undefined) deps.memory?.requestUnread?.delete(requestRow.jobId)
      // A request for changes of PRowlet's own is decided before anything else on the pull request: a request that is
      // gone must not leave an approval waiting a pass longer.
      if (requestRow !== undefined && passDeps.approval !== undefined) {
        const outcome = await stepRequest(
          {
            http: passDeps.http,
            store,
            clock,
            dry: deps.dry,
            login,
            approval: passDeps.approval,
            headSettled: facts.headSettled === true,
            ...(deps.keepReviewDays === undefined ? {} : { keepReviewDays: deps.keepReviewDays }),
            counts: report,
            log,
            queueReReview: (row) =>
              queueReReview(
                requestContext(
                  passDeps,
                  report,
                  repo,
                  number,
                  got.pull,
                  outcomes,
                  login,
                  allJobs,
                  log,
                  {
                    reasons,
                    unread,
                    waiting,
                    quiet,
                    onNewCommits,
                  },
                ),
                got.pull.headSha,
                {
                  repositoryId: row.repositoryId,
                  repo,
                  number,
                  kind: 'posted',
                  reviewId: row.reviewId,
                  postedHead: row.headSha,
                  postedAt: new Date(row.loggedAt).toISOString(),
                },
                { jobId: row.jobId },
              ),
          },
          requestRow,
          got.pull,
        )
        if (outcome === 'stop') {
          unread.push(`${repo}#${number}`)
          for (const rest of pulls.slice(at + 1)) unread.push(`${rest.repo}#${rest.number}`)
          break
        }
      }
      // A hold whose approval may be live (an unconfirmed write, or a held approval whose head already has its record from
      // an attempt that ended between the record and the outcome) is looked for before the outcomes are decided: an
      // approval found is recorded first, so the decisions below take it back like any other (a closed pull request
      // included, whose outcomes would otherwise be forgotten first).
      const recorded = readHolds.filter(mayBeLive)
      let limited = false
      for (const hold of recorded) {
        if (pullEnv !== null && (await reDecideHold(pullEnv, hold, got)) === 'stop') {
          limited = true
          break
        }
      }
      if (limited) {
        // GitHub is rate limiting: the rest would fail the same way, and nothing is decided for this pull request
        unread.push(`${repo}#${number}`)
        for (const rest of pulls.slice(at + 1)) unread.push(`${rest.repo}#${rest.number}`)
        break
      }
      const current = recorded.length > 0 ? store.listOutcomes(repo, number) : outcomes
      if (current.length === 0) continue
      const records = current.map(toRecord)
      const enriched = await withApprovalFacts(passDeps, got.pull, current, facts, login)
      if (enriched === null) {
        unread.push(`${repo}#${number}`)
        continue
      }
      const c: PullContext = {
        deps: passDeps,
        report,
        repo,
        number,
        pull: got.pull,
        outcomes: current,
        records,
        reasons,
        login,
        unread,
        waiting,
        quiet,
        onNewCommits,
        allJobs,
        log,
      }
      // A hold whose approval may be live and was not settled above (not due, past the cap, or its look found nothing it
      // could rely on) keeps the outcomes: forgotten, a later look could not record the approval to take it back.
      const keep = store.hasLiveApprovalHold(repo, number)
      await applyAll(c, decideHeadMoves({ records, facts: [enriched], viewerLogin: login }), keep)
      for (const hold of readHolds) {
        if (recorded.includes(hold)) continue
        if (pullEnv !== null && (await reDecideHold(pullEnv, hold, got)) === 'stop') {
          limited = true
          break
        }
      }
      jobs = undefined
      if (limited) {
        // GitHub is rate limiting: the rest would fail the same way
        for (const rest of pulls.slice(at + 1)) unread.push(`${rest.repo}#${rest.number}`)
        break
      }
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
  if (!deps.dry) keepQuietEnd(deps, quiet.readyAt)
  const waitLine = waiting.count === 0 ? '' : WAIT_LINE(waiting.count)
  if (waitLine !== '' && (memory === undefined || memory.wait !== waitLine)) {
    log({ repo: null, number: null, headSha: null, detail: waitLine })
  }
  if (memory !== undefined) memory.wait = waitLine
  if (deps.dry) {
    const line =
      report.wouldQueue +
        report.wouldNotify +
        report.wouldWithdraw +
        report.wouldApprove +
        report.wouldClear ===
      0
        ? ''
        : DRY_LINE(report, [...reasons].sort())
    if (line !== '' && (memory === undefined || memory.dry !== line)) {
      log({ repo: null, number: null, headSha: null, detail: line })
    }
    if (memory !== undefined) memory.dry = line
  }
  return report
}
