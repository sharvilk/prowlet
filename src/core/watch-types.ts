// The records the watcher passes around. Everything that comes from GitHub is parsed into these
// before anything else looks at it (github-parse.ts); nothing downstream sees raw JSON.

import type { BreakerState } from './breaker.js'
import { INITIAL_BREAKER } from './breaker.js'
import type { ReviewOrder } from './reviewOrder.js'
import { INITIAL_REVIEW_ORDER } from './reviewOrder.js'
import type { FailureTail } from './limitSignals.js'
import type { ModelUsage } from './usage.js'
import type { UsagePause } from './usageLimit.js'

export type RepoRef = {
  owner: string
  name: string
}

/** A repository's key everywhere in PRowlet: `owner/name` in lower case (GitHub ignores case). */
export type RepoKey = string

/** How the owner was asked: personally, through one of their teams, or both. */
export type RequestedVia = 'user' | 'team' | 'both'

export type PullFacts = {
  repo: RepoKey
  number: number
  title: string
  state: 'open' | 'closed'
  merged: boolean
  draft: boolean
  author: { login: string; isBot: boolean }
  labels: readonly string[]
  requestedUsers: readonly string[]
  requestedTeamIds: readonly number[]
  /** When the pull request was opened (ISO). */
  createdAt: string
  headSha: string
  baseSha: string
  baseRef: string
  /** GitHub's numeric id of the base repository, as text; null when the answer had none or not a positive integer. */
  repositoryId: string | null
}

export type Viewer = {
  login: string
  /** Null when the teams could not be listed (the token lacks the scope): team requests cannot be told apart. */
  teamIds: readonly number[] | null
}

export type SkipReason =
  | 'repo_not_allowed'
  | 'not_open'
  | 'own_pull_request'
  // retired: nothing refuses a bot's pull request any more, but stored rows carry it
  | 'bot_author'
  | 'author_skipped'
  | 'draft'
  | 'skip_label'
  | 'not_requested'
  | 'teams_off'
  | 'teams_unreadable'
  | 'not_found'
  | 'unreadable'
  | 'forbidden'

/** Skips that only say the pull request could not be read: they are no verdict on whether it should be reviewed. */
export const UNDECIDED_SKIPS: ReadonlySet<SkipReason> = new Set<SkipReason>([
  'unreadable',
  'forbidden',
])

/**
 * Refusals by a rule: a setting of the owner's, or one PRowlet had. They can end without anything happening on the pull
 * request, and then for many at once. (A repository that is not watched is not among them: it leaves no row to go by.)
 */
export const RULE_SKIPS: ReadonlySet<SkipReason> = new Set<SkipReason>([
  'bot_author',
  'author_skipped',
  'skip_label',
  'teams_off',
])

/** The only gate refusals a re-review job gets past, at claim and when the watcher records a skip: GitHub drops the owner from the requested reviewers once they have reviewed. */
export const REREVIEW_PASSES: ReadonlySet<SkipReason> = new Set<SkipReason>([
  'not_requested',
  'teams_unreadable',
])

export type GateVerdict = { ok: true; via: RequestedVia } | { ok: false; reason: SkipReason }

/**
 * `superseded`: the pull request has a newer head. `dropped`: the pull request is no longer to be
 * reviewed (a later read refused it); the reason is in `QueuedJob.failure`.
 */
export type QueueState =
  'queued' | 'backlog' | 'reviewing' | 'done' | 'failed' | 'superseded' | 'dropped'

/** Where a candidate came from. */
export type Source = 'notification' | 'search'

/** One review to do: one pull request at one head commit. */
export type QueuedJob = {
  id: number
  repo: RepoKey
  number: number
  headSha: string
  baseSha: string
  baseRef: string
  title: string
  author: string
  via: RequestedVia
  state: QueueState
  source: Source
  /** How many times claiming it failed for a reason specific to this job (not the network, the token or a rate limit). */
  attempts: number
  /** Why it was given up on (state `failed`) or dropped (state `dropped`); null otherwise. */
  failure: string | null
  /** How many findings the review that finished it kept (state `done`); null otherwise. */
  findings: number | null
  /** The review that finished it (state `done`) was a dry run: it is never published as it is, and a live start or `prowlet review` queues it again. */
  dry: boolean
  /** Queued by the head-move pass: the claim-time gate lets it past "not requested" and its team twin, and nothing else. */
  rereview: boolean
  /**
   * A first review that started, so it is finished although its request is used up meanwhile: it counts as a
   * re-review at the claim, and is carried to a new head. Stored as `rereview` 2; absent means false.
   */
  began?: boolean
  /**
   * GitHub listed the owner as a requested reviewer when the job was queued, or the owner asked for the review; a
   * re-review carries it from the job it follows. Rows from before it was recorded read false.
   */
  ownerRequested: boolean
  /**
   * The review this job follows took the owner off GitHub's requested-reviewer list (it posted a Comment or approved), or
   * the owner asked for this head directly. Only then does `ownerRequested` stand in for the list when the follow-up comes
   * to post and approve; after a draft or a needs-you the owner is still on the list and must be there live.
   */
  requestSpent: boolean
  /** How many times the owner asked for this head to be reviewed again (`prowlet review` on a finished review); each ask posts its own Comment. */
  asked: number
  /** The owner asked for this review (`prowlet review`, or a head move of a job they asked for): it is claimed ahead of the ones nobody asked for. */
  promoted: boolean
  /** When it last failed or was given back, which sends it behind the jobs that have not; null when it never did. */
  lastFailedAt: number | null
  createdAt: number
  updatedAt: number
}

/**
 * What was last decided about one pull request, so a search hit that has not changed costs no
 * request. `pending` means found (by a notification or the search) and not yet read and decided.
 */
export type StoredCheck = {
  repo: RepoKey
  number: number
  /** The `updated_at` of the search hit this was decided on; null when it came from a notification. */
  seenUpdatedAt: string | null
  verdict: 'accepted' | 'skipped' | 'pending'
  reason: SkipReason | null
  /** True when the pull request was already open and requested at the first start: never reviewed on its own. */
  baseline: boolean
  checkedAt: number
  /** What the decision depended on (see `decisionFingerprint`); a change re-opens a skip. */
  fingerprint: string | null
  /** GitHub's own words for a refusal that was recorded as a skip. */
  detail: string | null
}

/** A pull request waiting to be read and decided: kept in the database until it is. */
export type PendingCheck = {
  repo: RepoKey
  number: number
  source: Source
  /** Listed by the first-start search. */
  listed: boolean
  /** When GitHub's own data says the owner was asked (ISO); null when it does not say. */
  requestAt: string | null
  seenUpdatedAt: string | null
}

/** What the watcher records when it finds a pull request that may need a review. */
export type PendingInput = {
  repo: RepoKey
  number: number
  source: Source
  listed: boolean
  requestAt: string | null
  /** The notification thread's `updated_at`, so an overlap fetch does not re-open a decided pull request. */
  eventAt: string | null
  seenUpdatedAt: string | null
  /** The rule that alone had left it out, when nothing has happened on it since (`ruleThatWent`). Not kept past the read. */
  leftOutBy?: SkipReason | null
}

export type FailureKind =
  | 'token_unavailable'
  | 'account_unavailable'
  | 'account_mismatch'
  | 'auth'
  | 'forbidden'
  | 'rate_limited'
  | 'network'
  | 'server'
  | 'bad_response'
  | 'bad_request'

/** Why a pass could not finish, in words the command line can show as they are. */
export type WatchFailure = {
  kind: FailureKind
  message: string
  /** When GitHub said how long to wait. */
  retryAfterMs?: number
  /** Set when the request reserve (`reserve_requests`) refused the call, so it is not GitHub's own limit. */
  reserved?: true
}

export type DiscoveryMode = 'notifications' | 'search_only'

/** The watcher's small scalars, kept between passes and between runs. */
export type WatchState = {
  firstStartAt: number | null
  /** False until the first search has finished and listed what was open at the first start. */
  baselineDone: boolean
  /** When the first search finished (ms); null until then. Later than `firstStartAt` when the first passes failed before it. */
  baselineAt: number | null
  /** True when that first search saw every open request (GitHub did not cut it off). */
  baselineComplete: boolean
  /** The allow-list entries ('*' for everything) the complete first search covered. */
  baselineScopes: readonly string[]
  notificationsEtag: string | null
  /** ISO time: threads updated after this are fetched when the ETag changes. */
  notificationsSince: string | null
  /** Set while a long notification window is being read page by page across passes. */
  notificationsResume: { before: string; nextSince: string; etag: string | null } | null
  lastSearchAt: number | null
  /**
   * Where `own_pull_requests` is on (an allow-list entry, or '*'), and when the watcher first saw it on there: the
   * owner's pull requests opened before that wait in the backlog. A place that turns it off is forgotten.
   */
  ownSince: Readonly<Record<string, number>>
  /** The entries of the allow-list where `own_pull_requests` was off at the last look. */
  ownOff: readonly string[]
  /**
   * By entry that had `own_pull_requests` off and no longer does: when that was seen. Its repositories count from then,
   * also when an older place covers them now. At most 100.
   */
  ownBackOn: Readonly<Record<string, number>>
  /** The login whose own pull requests the database holds; kept when the signed-in login is forgotten. */
  ownLogin: string | null
  /** When the search for the owner's own pull requests was last asked, whether or not it answered. */
  lastOwnSearchAt: number | null
  /** When the soonest follow-up of a colleague's pull request that was in its quiet period ends, as the head-move pass last saw it. */
  followUpReadyAt: number | null
  /** By `owner/repo#N`: since when the owner's own review has been giving way to a colleague's head that was about to stand still. */
  ownHeldSince: Readonly<Record<string, number>>
  mode: DiscoveryMode
  modeReason: string | null
  /** When search-only mode last tried the notifications API again. */
  notificationsProbeAt: number | null
  login: string | null
  teamIds: readonly number[] | null
  identityCheckedAt: number | null
  lastFailure: (WatchFailure & { at: number }) | null
  lastPassAt: number | null
  /** The queue-wide pause a usage limit started (kept after it ends, for the back-off); null before any limit and after a review worked. */
  usageLimit: UsagePause | null
  /** Rate-limit signals without a usage limit in a row (a throttle), and until when reviews are held for the latest; null when none. Cleared by a review that works. */
  throttle: { streak: number; until: number } | null
  /** While a running service holds the background passes for `reserve_requests`: until when (ms), the requests GitHub showed as left, the reserve and GitHub's hourly budget when it said; null otherwise. */
  requestReserve: {
    until: number
    remaining: number
    limit: number
    budget: number | null
    /** Saved by a dry run: it has no start row, so ending it writes no end row either. */
    dry?: boolean
  } | null
  /** Set once a run showed an administrator's switch-off: the one notification of the episode has been raised. Cleared by a review that works. */
  adminPause: { at: number } | null
  /** The newest failure whose output was not recognised as a usage limit, kept to learn real wordings; null before any. Overwritten, never grows. */
  lastUnrecognisedFailure: UnrecognisedFailure | null
  /** The raw text of the newest recognised usage limit, kept the same way; null before any. Overwritten, never grows. */
  lastLimitTail: UnrecognisedFailure | null
  /**
   * The owner turned approvals off (`prowlet approvals off`): every would-be approval is a Comment at once. False
   * until then; a stored value that is not `false` counts as off.
   */
  approvalsOff: boolean
  /**
   * The owner turned requesting changes off (`prowlet request-changes off`): no new request is made, a review that
   * would have requested changes is the Comment it would have been. It never takes a standing request back. False
   * until then; a stored value that is not `false` counts as off.
   */
  requestChangesOff: boolean
  /**
   * When the owner last asked for a review themselves (`prowlet review`, Review again), by the id of the job that ask
   * started; no entry for a job that something else queued.
   */
  ownAsks: Readonly<Record<string, number>>
  /** The owner paused reviewing (`prowlet pause`): the watcher still queues, nothing is reviewed until `resume`. */
  paused: boolean
  /** When it was paused (ms); null while not paused. */
  pausedAt: number | null
  /** `usage-limit` when PRowlet paused itself because the limit kept coming back; null for a pause the owner asked for. */
  pausedFor: 'usage-limit' | null
  /** The circuit breaker over reviews that fail for ordinary engine reasons (see breaker.ts). */
  breaker: BreakerState
  /**
   * With two or more places: the large queued jobs a claim passed over because the big review `behind` was under
   * way. It says something only while that job is under review; null before any. Overwritten, at most 100 ids.
   */
  bigWait: { behind: number; ids: readonly number[]; left?: true } | null
  /**
   * With two or more places: the queued jobs whose review failed beside others, each with those others' jobs. It says
   * something only while one of them is under review. Cleared at a start, at most 100 entries.
   */
  restWait: readonly { id: number; beside: readonly number[] }[]
  /** How many reviews have begun, and when each thing that holds reviews back was last recorded (see reviewOrder.ts). */
  reviewOrder: ReviewOrder
  /** The last review that finished, and whether it was a dry run (nothing posted); null before any. */
  lastReview: { at: number; dry: boolean } | null
  /**
   * The last claim-time 5xx that counted as an attempt, for the whole queue, and whether a claim-time
   * read has succeeded since: another one counts only after the window and an answer.
   */
  lastServerAttempt: { at: number; answered: boolean } | null
  /** The PRowlet that last ran `start`: its version, node and command file, and when it began. `init` and `service install` restart a service that differs from the PRowlet running them. `pid` is the process that recorded it (the lock's holder then); `prowlet ask` answers only when the lock holder is that process. */
  startedWith: {
    version: string
    nodePath: string
    cliPath: string
    at: number
    pid?: number
  } | null
  /** Per channel, notifications that another channel delivered but this one did not, since this one last sent. */
  notifyFailures: Record<string, { count: number; firstAt: number; lastAt: number }>
  /**
   * The local API of a running `start`: the port it asked for and why it is not listening (`in_use`: another
   * program holds the port; `failed`: any other reason; `off`: `[window] enabled = false` when the service started, so nothing listens; `no_page`: the API listens but the window's page files
   * could not be read, so there is no window to open), or null while it serves the window. Null before any start and
   * after a clean stop; `pid` is the serving process, and a status is shown only while that process holds the lock,
   * so one left by a killed service is never shown; the next start replaces it.
   */
  windowStatus: {
    port: number
    error: 'in_use' | 'failed' | 'no_page' | 'off' | null
    pid: number
  } | null
}

/** The kept tail of a failure nobody recognised, or of a recognised usage limit (see limitSignals.ts); text from `claude`, shown only to the owner. */
export type UnrecognisedFailure = {
  at: number
  /** `owner/name#number` of the job, lower-case owner/name. */
  job: string
  /** The engine failure kind it was classified as. */
  kind: string
  /** The engine's fixed sentence for the failure, kept beside an answer tail so `status` can show it instead of model prose. */
  detail?: string
  tail: FailureTail
}

/** What a row of `prowlet log` is about; the words shown for each are fixed (core/history.ts). */
export type EventKind =
  | 'pass'
  | 'review_started'
  | 'review_done'
  | 'review_failed'
  | 'review_usage'
  | 'review_requeued'
  | 'unannounced_failures'
  | 'usage_limit'
  | 'circuit_breaker'
  | 'notification'
  | 'requested'
  | 'dropped'
  | 'paused'
  | 'resumed'
  | 'approvals'
  | 'request_changes'
  | 'config_unreadable'
  | 'head_move'
  | 'request_reserve'
  | 'dismissed'
  | 'posted_draft'
  /** The last look before a GitHub write took something out, or refused the write. */
  | 'last_look'
  | 'finding_dismissed'
  | 'finding_undismissed'
  | 'note_added'
  | 'note_removed'

/** One thing PRowlet did: ids and a fixed sentence, never text from a pull request or from the model. */
export type HistoryEvent = {
  kind: EventKind
  repo: RepoKey | null
  number: number | null
  headSha: string | null
  detail: string
}

export type StoredEvent = HistoryEvent & { id: number; at: number }

/** How a review attempt ended, as the usage record keeps it: it ran to its end, it failed, or the owner stopped it. */
export type AttemptOutcome = 'done' | 'failed' | 'stopped'

/** One claude run of one review attempt, as stored. Fields `claude` did not report are null. */
export type StoredPassUsage = {
  jobId: number
  /** 1 for the first attempt at a job, counting every attempt, failed ones included. */
  attempt: number
  pass: string
  at: number
  outcome: AttemptOutcome
  repo: string
  number: number
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  costUsd: number | null
  turns: number | null
  durationMs: number | null
  apiDurationMs: number | null
  /** Per model: name, tokens and cost, as read from the result line. */
  models: ModelUsage[]
}

export type ReviewMd = { text: string; truncated: boolean }

/**
 * What the engine is handed for one review. `title` is text written by another person and is data:
 * the engine must never treat it as an instruction.
 */
/** Why a review may only comment (see `ReviewJob.commentOnly`). */
export type CommentOnlyWhy = 'removed' | 'unread'

export type ReviewJob = {
  jobId: number
  repo: RepoRef
  number: number
  headSha: string
  baseSha: string
  baseRef: string
  title: string
  author: string
  via: RequestedVia
  /** How many times the owner asked for this head to be reviewed again; the review's Comment carries it in its marker. */
  asked: number
  /**
   * The review only comments, never approving or requesting changes: the owner was taken off the requested reviewers by
   * hand before it began (`removed`), or the timeline could not say whether they were (`unread`). Decided at each claim.
   */
  commentOnly?: CommentOnlyWhy
  /** When this review was claimed, in ms: a review the owner writes after it is never approved or gone over. */
  claimedAt?: number
  /** The owner asked for this review (`prowlet review`, or asked again). Such a review is never stopped for a moved head. Absent means false. */
  ownerAsked?: boolean
  /** The repository's default branch: only a pull request into it gets the repository's `REVIEW.md`. */
  defaultBranch: string
}

/** What the watcher knows before it has ever run. */
export const INITIAL_WATCH_STATE: WatchState = {
  firstStartAt: null,
  baselineDone: false,
  baselineAt: null,
  baselineComplete: false,
  baselineScopes: [],
  notificationsEtag: null,
  notificationsSince: null,
  notificationsResume: null,
  lastSearchAt: null,
  ownSince: {},
  ownOff: [],
  ownBackOn: {},
  ownLogin: null,
  lastOwnSearchAt: null,
  followUpReadyAt: null,
  ownHeldSince: {},
  mode: 'notifications',
  modeReason: null,
  notificationsProbeAt: null,
  login: null,
  teamIds: null,
  identityCheckedAt: null,
  lastFailure: null,
  lastPassAt: null,
  usageLimit: null,
  throttle: null,
  requestReserve: null,
  adminPause: null,
  lastUnrecognisedFailure: null,
  lastLimitTail: null,
  approvalsOff: false,
  requestChangesOff: false,
  ownAsks: {},
  paused: false,
  pausedAt: null,
  pausedFor: null,
  breaker: INITIAL_BREAKER,
  reviewOrder: INITIAL_REVIEW_ORDER,
  bigWait: null,
  restWait: [],
  lastReview: null,
  lastServerAttempt: null,
  startedWith: null,
  notifyFailures: {},
  windowStatus: null,
}

/** The `StoreError` code of a state database written by a newer PRowlet than this one. */
export const NEWER_SCHEMA_CODE = 'newer-schema'
