// What the watcher needs from the outside world, as types: a read-only way to ask GitHub, a source
// of the token, and the place its state lives. The implementations are in the ports folder; tests hand in
// fakes or an in-memory database.

import type { RefusedTool } from './refusedTools.js'
import type { KeptPassRow } from './keptPasses.js'
import type { OutsideDiff } from './outsideDiff.js'
import type { ScanStops } from './pretrust.js'
import type { RepoMemoryRecord } from './repoMemory.js'
import type {
  PendingCheck,
  PendingInput,
  AttemptOutcome,
  HistoryEvent,
  QueueState,
  QueuedJob,
  StoredCheck,
  StoredEvent,
  StoredPassUsage,
  WatchState,
} from './watch-types.js'

/** What one job's waiting and running times are worked out from. */
export type ReviewRunJob = {
  id: number
  /** As stored: outside text, to be cleaned before it is shown. */
  title: string
  state: QueueState
  createdAt: number
  updatedAt: number
  /** When a finished dry run was queued again; null otherwise. */
  revivedAt: number | null
  asked: number
  promoted: boolean
  dry: boolean
  /** Whether it was found while the backlog took what came. */
  enteredBacklog: boolean
  /** When the history says a review of the job's commit started, in any order. */
  starts: number[]
  /** When the history says the owner asked for that commit to be reviewed, in any order. */
  asks: number[]
}

export type ReviewRunFacts = { jobs: ReviewRunJob[]; usage: StoredPassUsage[] }

import type {
  AskUsageRow,
  CancelResult,
  ChatTurn,
  NewChatTurn,
  TurnOutcome,
  TurnPage,
  TurnStage,
} from './chatTurns.js'
import type { Severity } from './findings.js'
import type { ReviewVerdict } from './publication-types.js'
import type { Limits } from './limits.js'
import type { PassUsage } from './usage.js'
import type { NewNotification, StoredNotification, WaitingNotification } from './notifications.js'
import type { UsagePause } from './usageLimit.js'
import type { NotifyKind } from './notifyEvent.js'

/** What GitHub answered. Header names are lower case. `body` is parsed JSON, or text when text was asked for. */
export type HttpResponse = {
  status: number
  headers: Readonly<Record<string, string>>
  body: unknown
}

export type GetOptions = {
  /** Sent as `If-None-Match`; a 304 comes back with no body. */
  etag?: string
  /** Abandons the request when it aborts. */
  signal?: AbortSignal
  /** Do not follow a redirect: the 301, 302, 307 or 308 comes back as the answer. */
  noRedirect?: boolean
  /**
   * The answer is a log, which GitHub serves from another host: its redirect is followed there without the
   * token, and the body is the last this many bytes of the text.
   */
  logTail?: number
}

/**
 * The only way PRowlet talks to GitHub. It can only read: there is no method for anything else, so
 * no code that holds one can post, review, react or mark a notification read.
 */
export type GithubHttp = {
  /** `path` starts with `/` and carries its own query string. Rejects only when the network fails. */
  get(path: string, options?: GetOptions): Promise<HttpResponse>
}

/** The owner's GitHub token, in memory only. */
export type TokenSource = {
  get(): Promise<string>
  /** Forget the token, after GitHub rejected it, so the next call asks again. */
  invalidate(): void
}

/** A job as the watcher first describes it: the store adds its id and times. */
export type NewJob = Omit<
  QueuedJob,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'attempts'
  | 'failure'
  | 'findings'
  | 'dry'
  | 'rereview'
  | 'ownerRequested'
  | 'requestSpent'
  | 'asked'
  | 'promoted'
  | 'lastFailedAt'
> & {
  /** Queued by the head-move pass: the claim-time gate lets it past "not requested" only. Absent means false. */
  rereview?: boolean
  /** With `rereview`: it carries a review that had started to a new head (see `QueuedJob.began`). */
  began?: boolean
  /** With `rereview`: the job it follows was requested by the owner (see `QueuedJob.ownerRequested`), and absent means false. A job that is not a re-review counts as requested unless this is false, as for the owner's own pull request. */
  ownerRequested?: boolean
  /** With `rereview`: the job it follows posted or approved, which took the owner off the requested reviewers (see `QueuedJob.requestSpent`). Absent means false. */
  requestSpent?: boolean
  /** The owner's ask carried over from an earlier head's job that never ran: the new job starts with this many asks. Absent means 0. */
  asked?: number
}

export type SaveResult = {
  job: 'inserted' | 'duplicate' | 'none'
  /** Waiting jobs of the pull request that a refusal retired (see `saveCheck`). */
  dropped: number
  /** Whether a history row was written for the drop (the owner had asked for a job that was retired). */
  told: boolean
}

/** The repository id pinned the first time a repository was read: `repositoryId` is digits as text; null when what is stored is not 1 to 20 digits. */
export type RecordedRepositoryIds = { all: string[]; approvalBacked: string[] }

export type RepoPin = { repo: string; repositoryId: string | null; pinnedAt: number }

/** What GitHub said about one approval of PRowlet's own, asked when the owner asks for the review again. */
export type ApprovalAnswer = {
  jobId: number
  reviewId: number
  answer: 'dismissed' | 'stands' | 'unknown'
}

export type OutcomeKind = 'approved' | 'needs_you' | 'draft' | 'posted'

/** What a finished review did on GitHub. `reviewId` is null only for `needs_you`, which wrote nothing. */
export type NewOutcome = {
  kind: OutcomeKind
  reviewId: number | null
  postedHead: string
  repositoryId: string
  /** A `posted` outcome whose approval was held back by the pull request's state alone or another reviewer's request for changes: the head-move pass re-decides it. */
  holdsApproval?: true
  /** With `holdsApproval`: the review left required files unread, so the held approval is re-checked against `approve_requires_full_read`. */
  heldUnread?: true
  /**
   * With `holdsApproval`: the review listed minors the mode would approve with comments, and only checks that were still
   * running held the approval back. The verdict is what the minors rule is decided on again when the checks finish.
   */
  heldMinors?: HeldMinors
  /** A `needs_you` outcome whose approval may have been posted without being confirmed: the head-move pass reconciles it. */
  unconfirmedApproval?: true
}

/** One finding as the record keeps it: cleaned text, and whether it stood after the verifier (a refuted one is kept, marked). */
export type KeptFinding = {
  id: string
  severity: string
  category: string
  file: string
  line: number | null
  endLine: number | null
  /** The finding's title and explanation, cleaned. */
  text: string
  /** The one sentence that says what to change, cleaned, when the finding had one. It is not part of `text`, so it is in no fingerprint and no comparison of two findings. */
  fix?: string
  /** The finding's diagram as kept, when it had one; `text` ends with it. It was never escaped for Markdown, so the page does not undo any escaping in it. A record made before this field has the diagram inside `text` only. */
  diagram?: string
  kept: boolean
  /** Set when the owner had dismissed this finding when the review was kept: the review does not list it, count it or hold anything for it. A record made before the mark is matched against the pull request's dismissals by fingerprint. */
  dismissed?: true
  /** Set to a note's id when that note of the owner's set this finding aside when the review was kept: it holds nothing while the note exists, and holds again at the next review once the note is gone. */
  noteAside?: string
  lens: string
  verdict: string
  /** Set when the diff did not change the file: the finding has no line. Absent on a record made before such findings were kept. */
  outside?: OutsideDiff
  /** Set when the finding is, or was in an earlier review, outside the diff: deleting its file never clears it. */
  wasOutside?: true
  /** Set when the finding said the change does not do what the pull request claims: a later review keeps it counting as intent when it is a major or a blocker (a tagged minor counts as a minor). */
  claim?: true
  /** Written on every finding above a nit: the "must this be fixed before merging?" answer, or null when nobody answered. Absent on a record made before the question was asked, which reads as null. */
  mustFix?: { must: boolean; why: string; at?: { head: string; text?: string } } | null
  /** The title or description named this risk as accepted when the finding was last asked about; see `Finding`. */
  acceptedInText?: { text: string }
  /** The second check before a request for changes agreed, in this review. A later review does not read it. */
  confirmedTwice?: true
  /** That check judged it and did not agree; see `Finding`. */
  secondAnswer?: 'refused' | 'accepted'
  /** Written on every nit: whether the verifier or the tie-break corrected the finding down to a nit, which holds an approval, there and in a later review, only where the repository sets `lowered_holds_approval = true`. A nit with no such field comes from an older record and is read as lowered. */
  lowered?: boolean
  /** Set when other lenses reported on overlapping lines of the same path: the group's id, shared by every member. Posting folds only the members of a group that the examiner linked as one problem; the record keeps every finding. */
  group?: string
  /** Set when the review posted no comment for it because the point was already answered in a thread of the pull request. It changes nothing about what the finding holds. */
  answered?: true
  /** Set when the cross-examiner said this finding reports the same problem as another one: that finding's id. Only linked findings of one group are posted as one entry. */
  sameAs?: string
  /** Set when the tie-break settled this finding's unit: the severity it chose and its reason, cleaned. */
  tiebreak?: { severity: string; reason: string }
  /** The commit of the review that first raised the finding, and the hash of the title and description it read. Absent on a record made before it was kept. */
  raised?: { head: string; text?: string }
}

/**
 * Which changed files the review opened, and what the cleaning replaced in its text. The stored JSON holds both so
 * that no column is needed for the second.
 */
export type KeptCoverage = {
  /** Set on every record made from this version on: each finding's stored verdict is the verifier's own word. A record without it may hold `confirmed` for a finding the verifier never confirmed, so it does not count as confirmed for requesting changes. */
  verdictsKept?: true
  /** The branch the pull request was to merge into when it was read. Absent on a record made before it was kept, and when the name could not be stored as it is. */
  baseRef?: string
  /** The `fold_duplicates` setting the review was written up with, so its counts do not change when the setting does. Absent on a record made before it was kept: today's setting is used. */
  foldDuplicates?: boolean
  /** How many values each kind of marker replaced in the review's text (`secret`, `home-path`, ...), never the values. Absent when none, and on a record made before kinds were kept (kinds unknown). */
  redactionKinds?: Record<string, number>
  /** How many citations of a note were refused, by reason (`not shown`, `security`, ...). Absent when none. */
  noteRefused?: Record<string, number>
  /** The default branch's tip and what happened to each of the repository's own instruction files (status and rule code, never text). Absent when the review read none. */
  repoMemory?: RepoMemoryRecord
  /** Where the pre-trust scan hit when it stopped the review: at most five signals (source, code, file, line and character, never the text that matched) and how many there were in all. Absent when the scan did not stop it, and on a record made before this was kept. */
  scan?: ScanStops
  /** Set on the record kept before a request for changes is sent, so that a death after it leaves what the request rests on; the finished review's record replaces it. */
  requestIntent?: true
  /** Set when the review ended by being handed to the owner unread, or on a notice that it needs them (a safety-scan hit, text aimed at the model, a failed write): it is no evidence that a problem is gone. */
  handedOver?: true
  /** The keys of the earlier findings this review's own follow-up check answered fixed with a founded citation. A request for changes counts a finding as fixed only from this list; a finding that merely stops appearing keeps the request standing. Absent when none. */
  answeredFixed?: string[]
  /** The tools a pass asked for and was refused: names from a fixed list, never an argument. Absent when none, and on a record made before they were kept. */
  refusedTools?: RefusedTool[]
  /** A SHA-256 of the title and description the review read, never the text. Absent on a record made before it was kept. */
  textHash?: string
  /** What became of the follow-up check's "fixed" answers, counts only. Absent when the check gave no answers, and on a record made before this was kept. */
  followUp?: {
    answeredFixed: number
    accepted: number
    noFileOpened: number
    nothingCited: number
    contradicted: number
    askedAgain: number
    /** Absent on a record made before these two were counted. */
    unchanged?: number
    headUnread?: number
  }
  /** Files a Read opened with every changed hunk inside the lines read. */
  readInFull: string[]
  /** Files read in part or not opened: the review worked from the diff alone for these. */
  diffOnly: string[]
  /** The part of `diffOnly` that only the reading pass opened: counted as read by the approval guard, but not reviewed. Absent when none, and on a record made before it was kept. */
  openedOnly?: string[]
  deleted: string[]
  binary: string[]
  /** How a big pull request was read; absent for an ordinary one, and on a record made before this was kept. */
  big?: KeptBig
}

/** The groups that ran of a big review, and the files it left out: at most 200 paths of each, with the whole count. */
export type KeptBig = {
  /** What the diagnosis made of it, and whether folders were used instead. Absent on an older record. */
  shape?: string
  byFolder?: boolean
  groups: number
  notReached: string[]
  notReachedCount: number
  /** Files reached but not read in full. Absent on a record made before they were kept. */
  inPart?: string[]
  inPartCount?: number
  skimmed: string[]
  skimmedCount: number
  /** How many passes were taken from an earlier review; absent when none was. */
  reused?: number
}

export type KeptLens = { lens: string; ran: boolean; findings: number | null; why: string | null }

export type PostedKind = 'comment' | 'approval' | 'changes_requested' | 'draft' | 'nothing'

/**
 * What PRowlet keeps of one finished review. Every text in it has already been cleaned (hidden characters, secrets
 * and home paths removed) before it reaches the store.
 */
export type NewReviewRecord = {
  jobId: number
  repo: string
  number: number
  headSha: string
  baseSha: string
  gate: 'PASS' | 'REVISE' | 'STOP'
  reasons: string[]
  /** The findings as readable text, one block each. */
  findingsText: string
  findings: KeptFinding[]
  /** The review body PRowlet wrote, when it wrote one (a draft or a posted review); null when it wrote none. */
  draftText: string | null
  coverage: KeptCoverage
  lenses: KeptLens[]
  postedKind: PostedKind
  /** The GitHub review's id when one was written. */
  reviewId: number | null
  /** The model names `claude` reported, joined; null when none was reported. */
  model: string | null
  /** What `claude` reported, summed; null when no pass reported a cost (never the panel's own budget share). */
  costUsd: number | null
  /** Some pass reported no cost or only part of its figures, so `costUsd` is a partial sum. */
  costPartial: boolean
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  createdAt: number
}

export type StoredReviewRecord = NewReviewRecord & {
  /** Set when the stored findings could not be read, so `findings` is empty without saying the review had none. */
  findingsUnreadable?: true
}

/** One finding the owner dismissed on one pull request. `revokedAt` is set when the owner undid it. */
export type StoredDismissal = {
  fingerprint: string
  title: string
  reason: string
  /** The severity the dismissed finding had. */
  severity: Severity
  /** The finding was a security finding (security category or lens). */
  security: boolean
  /** The head of the review record it was dismissed at. */
  headSha: string
  dismissedAt: number
  revokedAt: number | null
}

/** The part of a review record a list needs: the job that made it and the findings it kept or refuted. */
export type RecordFindings = Pick<StoredReviewRecord, 'jobId' | 'findings'>

/** A pull request the retention sweep tracks: when it was first found closed (the sweep's own time), and the `state_at` of the close read that stamp was made from (so a cleared stamp is not made again from the same read). Both are null until a stamp is made. */
export type PullRetention = {
  repo: string
  number: number
  closedAt: number | null
  checkedAt: number | null
}

/** What one sweep removed: the rows lost by each table that lost any. */
export type RetentionSweep = { deleted: Record<string, number> }

/** An approval waiting for the pull request's state to allow it (`held`), or one whose write was not confirmed (`unconfirmed`). */
export type StoredApprovalHold = {
  jobId: number
  kind: 'held' | 'unconfirmed'
  repo: string
  number: number
  headSha: string
  /** The branch the review was made against. */
  baseRef: string
  repositoryId: string
  heldAt: number
  nextCheckAt: number
  /** The held review left required files unread (read from the diff only). */
  unread: boolean
  /**
   * Set on a hold that waits for running checks and approves with the comments the review listed: the verdict the minors
   * rule is decided on again, or `unreadable` when the stored text cannot be read (such a hold never approves). Null on
   * every other hold.
   */
  minors: HeldMinors | 'unreadable' | null
  /** The review the job's outcome names: the Comment, or the private draft kept after an ambiguous approval. Never the approval itself. */
  reviewId: number | null
}

/**
 * What a hold that waits for running checks keeps: the review's verdict, and the fingerprints of the findings the
 * verdict counted as minors (every entry the review listed, the ones folded into them, and its minor questions). A
 * finding that is not among the keys was not counted when the review decided, so if it stands later the hold ends.
 */
export type HeldMinors = { verdict: ReviewVerdict; keys: string[] }

/** The most characters of a held verdict that are stored; a review with a longer one is not held. */
export const HELD_MINORS_MAX_CHARS = 4_000

/** Where a request for changes of PRowlet's own is in its life: `writing` (logged before the write), `standing`, then `cleared` or `lost` (nothing was found on GitHub). */
export type ChangeRequestState = 'writing' | 'standing' | 'cleared' | 'lost'

/** Prefix of the `episode` of the notice that a request for changes landed on GitHub after all; it is never reminded. */
export const REQUEST_ADOPTED_EPISODE = 'request_adopted:'

/** Why a request left the ledger: a closed list; `not_found` is the reason of a `lost` one. */
export const CHANGE_REQUEST_SETTLED = [
  'fixed',
  'owner_dismissed',
  'can_follow',
  'stopped',
  'closed',
  'merged',
  'superseded',
  'already_dismissed',
  'not_found',
] as const
export type ChangeRequestSettled = (typeof CHANGE_REQUEST_SETTLED)[number]

/** One row of the request ledger: a request for changes PRowlet wrote (or is writing) on one pull request. */
export type StoredChangeRequest = {
  /** The job whose review wrote it. */
  jobId: number
  repo: string
  number: number
  /** The head the request was written at: the head its marker names. */
  headSha: string
  repositoryId: string
  state: ChangeRequestState
  /** The review's id; null while `writing`. */
  reviewId: number | null
  loggedAt: number
  standingAt: number | null
  settledAt: number | null
  settledWhy: ChangeRequestSettled | null
  /** When a dismissal of it was refused; a request with this set blocks a new one in its repository. */
  refusedAt: number | null
  nextCheckAt: number
  /** The keys (fingerprints) of the findings the request rests on. It is taken back as fixed only when every one of them is settled; none means it is never taken back as fixed. */
  findingKeys: string[]
  /** Those of `findingKeys` that a review which went out on its findings answered fixed with a cited fix, and no later review has shown again. */
  fixedKeys: string[]
}

/** What the head-move pass read a pull request to be. */
export type PullState = 'open' | 'closed' | 'merged'

/** One job of a pull request, as far as "what happened since" needs it (an outcome that was forgotten still shows). */
export type PullSinceJob = {
  id: number
  headSha: string
  rereview: boolean
  /** A dry run: it posts nothing. */
  dry: boolean
  state: QueueState
  outcome: OutcomeKind | null
  /** An approved outcome whose approval was withdrawn or found already dismissed. */
  approvalSettled: boolean
}

/** The stored facts "what happened since" reads for one pull request. */
export type PullSince = {
  /** The head the pass last saw and when it last read the pull request; null when it never has. `state` is null until a read stored one. */
  seen: { head: string; lastReadAt: number; state: PullState | null; stateAt: number | null } | null
  /** The newest jobs of the pull request, newest first. */
  jobs: PullSinceJob[]
}

/** A review of one of the owner's own pull requests that sent nothing to GitHub. */
export type OwnReview = {
  jobId: number
  repo: string
  number: number
  title: string
  /** How many findings the review kept; null when the job does not say. */
  findings: number | null
  /** When the outcome was recorded. */
  at: number
}

export type StoredOutcome = Omit<
  NewOutcome,
  'holdsApproval' | 'unconfirmedApproval' | 'heldUnread' | 'heldMinors'
> & {
  jobId: number
  repo: string
  number: number
  /** Milliseconds since 1970, when the outcome was recorded. */
  outcomeAt: number
  /** The base branch the job was reviewed against; empty counts as unknown. */
  baseRef: string
  /** The approval of this outcome ended because the base branch moved: it is over wherever the pull request points now. */
  baseEnded: boolean
  /** An approved outcome whose approval was withdrawn or found already dismissed: its reviews are not read again. */
  approvalSettled: boolean
}

/**
 * The kinds a count of finished work is made of. `posted` is the Comment reviews alone; a request for changes (a posted
 * review whose summary starts with the words of one) is counted as `requested`, never as a Comment.
 */
export type NotificationCounts = {
  draft_ready: number
  needs_you: number
  no_findings: number
  approved: number
  posted: number
  requested: number
  failed: number
}

/** The outbox in the state database (see notifications.ts). Every method is one transaction. */
export type NotificationStore = {
  getState(): WatchState
  patchState(patch: Partial<WatchState>): void
  addEvent(event: HistoryEvent, now: number): void
  /** Writes one row; null when its `episode` was raised before (the first row is kept). */
  raiseNotification(notification: NewNotification): number | null
  /**
   * Writes the notice for a job closed with the reason `approval:unrecorded-untold` and, in the same transaction, sets
   * its reason to `approval:unrecorded` (told). False, and nothing written, when the job is not in that state.
   */
  raiseUntoldApprovalNotice(jobId: number, notification: NewNotification): boolean
  /** Rows not yet sent, not a dry run and not waiting for a retry, oldest first. */
  listUnsent(now: number, limit: number): StoredNotification[]
  /** The newest `limit` rows of every kind, dry ones included, oldest first. */
  listRecent(limit: number): StoredNotification[]
  /** The newest `limit` rows of every kind about one pull request, dry ones included, oldest first. */
  listPullNotifications(repo: string, number: number, limit: number): StoredNotification[]
  /**
   * The rows the inbox may list as waiting on its owner, newest first: `draft_ready` and `needs_you` (a
   * notice about PRowlet itself included), not a dry run, and not touched since sent (or since created,
   * while unsent). Unlike `listWaiting` it ignores reminders and retry times, and it is not cut to the
   * newest rows of the table. At most `limit`; the newest win. A condition notice that no longer stands
   * still counts toward the limit, because the state that says so is not in the table.
   */
  listInboxCandidates(limit: number): StoredNotification[]
  /**
   * What can supersede the given candidates: for each pull request they are about, the rows newer than the
   * oldest candidate of that pull request that are not dry runs and not reminders, of any kind. Candidates
   * without a pull request are ignored. Order is not specified.
   */
  listSupersedingNotifications(candidates: readonly StoredNotification[]): StoredNotification[]
  /** Rows not yet sent and not a dry run, whatever their retry time. */
  countUnsent(): number
  /** Rows given up on after `maxAttempts` failed sends and still stored (the table keeps only the newest `notifications_kept`, when that is set). */
  countGivenUp(maxAttempts: number): number
  markSent(id: number, now: number): void
  /** The row will never be sent (no channel to send to): recorded as handled and never reminded about. */
  markHandled(id: number, now: number): void
  /**
   * Counts a failed send. Below `maxAttempts` the row is tried again at `retryAt` and `retry` is
   * returned; at `maxAttempts` it is recorded as handled at `now` (and never reminded about) and `gave_up` is returned.
   */
  markSendFailed(id: number, now: number, retryAt: number, maxAttempts: number): 'retry' | 'gave_up'
  /** Sent `draft_ready` and `needs_you` rows nobody was reminded about and nobody touched, whose touched check is not waiting for a retry. */
  listWaiting(now: number): WaitingNotification[]
  /**
   * Sent `draft_ready` and `needs_you` rows about a pull request that the reminders no longer cover
   * (`reminded = 1`: the reminder went out, there was nothing to send to, or a send was given up), not a
   * dry run, not a condition notice, not touched since sent, and due: its next check time has come, or, never
   * checked, it was sent at least `firstLookAfterMs` ago. Never-checked rows first, then the oldest check time,
   * then the id; at most `limit`.
   */
  listTouchSweep(now: number, limit: number, firstLookAfterMs: number): WaitingNotification[]
  markTouched(id: number, now: number): void
  /** Marks the job's open `needs_you` rows as touched, so no reminder follows once the matter is settled. */
  touchJobNotifications(jobId: number, now: number): void
  /** Replaces one row's sentence with another of PRowlet's own. */
  rewordNotification(id: number, summary: string): void
  /** Marks the item reminded and writes its `reminder` row, in one transaction; false when it was already reminded. */
  raiseReminder(id: number, reminder: NewNotification): boolean
  /** A failed read of GitHub: look at the item again at `at`. */
  deferTouchCheck(id: number, at: number): void
}

/** When one of the owner's notes was last given to a review, how many reviews it was given to, and how many findings it set aside. */
export type NoteUse = {
  noteId: string
  lastUsedAt: number
  timesShown: number
  timesSetAside: number
}

/** Pull requests a pass leaves alone: they are under review. Their names are compared without regard to case. */
export type LeftAlone = readonly { repo: string; number: number }[]

/** The database the watcher keeps its memory in (SQLite, in the ports folder). Every method is one transaction. */
export type WatchStore = NotificationStore & {
  /** The `[limits]` that bound what the store keeps; until it is called nothing is removed. */
  setRetention(limits: Pick<Limits, 'historyRowsKept' | 'notificationsKept'>): void
  /**
   * Removes what has outlived its time, in one transaction (a failure removes nothing and throws): the review records
   * and questions of pull requests closed `keepReviewDays` ago, every other row of those a month after the close
   * (or `keepReviewDays` when longer), old pass usage and review days, and the history and handled notifications past
   * the rows kept. `keepReviewDays` 0 keeps every pull request's rows. Rows a rule still needs are never removed.
   * Returns how many rows each table lost. The caller decides that `now` can be trusted.
   */
  sweepRetention(now: number, keepReviewDays: number): RetentionSweep
  getState(): WatchState
  patchState(patch: Partial<WatchState>): void
  getCheck(repo: string, number: number): StoredCheck | undefined
  /**
   * The repositories where a pull request of the owner's own was left alone at `since` or later, once each and at most
   * 1,000: every one that was read, however it was heard of.
   */
  listOwnSkips(since: number): string[]
  /** The pull requests with a job whose author is `author`, whatever the letter case, as `owner/repo#N`. */
  listPullsBy(author: string): string[]
  /**
   * Saves what was decided about one pull request and, when it is to be reviewed, its job, in one
   * transaction. A job for a head the pull request already has is a duplicate and changes nothing.
   * The job's times are the check's `checkedAt`. A new head supersedes the pull request's earlier job that is still waiting (queued or backlog).
   * A skip that is a verdict on the pull request (any reason but `unreadable` and `forbidden`, which only say it could not
   * be read) also drops its waiting jobs, in the same transaction, with the skip's reason; they are matched under the name
   * the check is saved under and under `alsoUnder` (the name GitHub reports now, after a rename or a transfer).
   */
  saveCheck(check: StoredCheck, job?: NewJob, alsoUnder?: string): SaveResult
  /**
   * Records pull requests found and still to be read, and applies `statePatch` (the cursors that
   * moved because of them), in one transaction: a cursor never advances past a request that was
   * not written down. A decided pull request is re-opened unless the same notification was
   * already seen.
   */
  recordPending(items: readonly PendingInput[], now: number, statePatch?: Partial<WatchState>): void
  /**
   * Counts one failed read of a pending pull request and returns how many failed reads it has now
   * (0 when it is not pending). The count starts again whenever the pull request is re-opened.
   */
  noteReadFailure(repo: string, number: number): number
  /** Entries found but not yet decided, oldest first. Those in `leave` take no place under the limit and are not listed. */
  listPending(limit: number | null, leave?: LeftAlone): PendingCheck[]
  countPending(leave?: LeftAlone): number
  listJobs(states?: readonly QueueState[]): QueuedJob[]
  /** The newest `limit` jobs of one pull request (any state), newest first; reads the `(repo, number)` index, never the whole table. */
  listPullJobs(repo: string, number: number, limit: number): QueuedJob[]
  /** When PRowlet first found this pull request (its `pr_checks` row's first sighting); null when it holds no row. One primary-key lookup. */
  pullFirstSeenAt(repo: string, number: number): number | null
  /** What PRowlet holds about what happened to a pull request since it spoke: its `head_seen` row, its newest jobs and, when `jobId` is given, that job too however old. Reads only. */
  pullSince(repo: string, number: number, jobId?: number | null): PullSince
  /**
   * A text that changes whenever anything in the database changes, whether this connection or another process wrote
   * it (SQLite's `data_version` and `total_changes()` together), so a reader can reuse an answer while it is unchanged.
   */
  changeMark(): string
  /** Marks a claimed first review as started (see `QueuedJob.began`); any other job stays as it is. */
  markBegan(id: number): void
  /**
   * Takes the next queued job and marks it being reviewed. Jobs that never failed come first (the
   * ones the owner asked for ahead of the rest, then oldest first); then the rest, the one that
   * failed longest ago first. A job that just failed, or whose claim GitHub could not answer,
   * therefore waits behind every other queued job, however it was queued. Jobs whose ids are in `skip` (first
   * reviews still waiting for their head to stand still) are left in the queue.
   */
  claimNext(now: number, skip?: readonly number[]): QueuedJob | undefined
  /**
   * A claimed job that failed for a reason specific to it: back to the queue, or to `failed` with
   * the reason once it has failed `maxAttempts` times.
   */
  releaseClaim(
    id: number,
    now: number,
    reason: string,
    maxAttempts: number,
    /** Written in the same transaction when the job ends `failed`. */
    notification?: NewNotification,
  ): 'requeued' | 'failed'
  /** A claimed job put back because of something that is not its fault (the network, the token, a rate limit): no attempt is counted. It goes behind the other queued jobs (`last_failed_at` is stamped). */
  requeue(id: number, now: number): void
  /**
   * A queued job whose review ended because the pull request moved: it goes behind the other queued
   * jobs, with no attempt counted and no give-back.
   */
  sendBack(id: number, now: number): void
  /**
   * A claimed job that hit the Claude usage limit, in one transaction: the pause is stored, the job
   * goes back to queued with no attempt counted, and the review is taken back off `day`'s count.
   */
  holdForUsageLimit(id: number, pause: UsagePause, now: number, day: string): void
  /** Takes the ask for a review again off a job (its count back to 0), once the ask was carried to another head's job. */
  clearAsk(id: number): void
  /** The finder pass of a big review kept under this hash (keptPasses.ts), or null. */
  findKeptPass(repo: string, number: number, hash: string, usedAt?: number): KeptPassRow | null
  /** Keeps one, replacing the row with the same hash; the rows longest unused past the limits are removed. */
  saveKeptPass(repo: string, number: number, row: KeptPassRow): void
  /** Removes the kept passes of one pull request: it was closed without merging. */
  forgetKeptPasses(repo: string, number: number): void
  /** Removes every kept pass. */
  clearKeptPasses(): void
  /** A claimed job that is not to be reviewed: `superseded` (a newer head exists) or `dropped` (refused by a fresh read, with the reason). `alreadyTold`: the same claim step's `saveCheck` already wrote the pull request's drop row, so none is written here. */
  retire(
    id: number,
    state: 'superseded' | 'dropped',
    reason: string | null,
    now: number,
    alreadyTold?: boolean,
  ): void
  /** `findings` is how many the review kept; stored with `done`. `dry` records that the review was a dry run, so nothing may publish it. */
  finish(
    id: number,
    state: 'done' | 'failed',
    now: number,
    findings?: number,
    dry?: boolean,
    /** Written in the same transaction as the outcome. */
    notification?: NewNotification,
    /** What PRowlet did on GitHub for this review; written with the state, only when the job was still being reviewed. Only with the `done` state and not for a dry run; an invalid one, or any other state, throws a `StoreError` and writes nothing. */
    outcome?: NewOutcome,
    /** Stored as the job's failure reason, for `failureSentence` to read back; given with `failed`. Absent leaves the stored reason as it is. */
    failure?: string,
    /** The pull request's kept passes stay, though the review is done: its commit was no longer the head. */
    keepPasses?: boolean,
  ): void
  /**
   * Pins the repository's GitHub id the first time it is read; a later call for a repository that has a pin
   * changes nothing, whatever id it brings. `repositoryId` must be 1 to 20 digits (else a `StoreError`).
   */
  pinRepository(repo: string, repositoryId: string, now: number): void
  /**
   * Records `repositoryId` for a repository whose stored id cannot be read (not 1 to 20 digits). `recorded` when it
   * did; `readable` when the stored id reads fine, whatever it is (nothing changes: a readable id that differs is
   * another repository, never a damaged record); `absent` when the repository has no pin (nothing changes).
   * `repositoryId` must be 1 to 20 digits (else a `StoreError`).
   */
  rerecordUnreadablePin(
    repo: string,
    repositoryId: string,
    now: number,
  ): 'recorded' | 'readable' | 'absent'
  /** The pinned id of the repository; null when there is no pin or the stored value is not 1 to 20 digits. Never throws for what the file holds. */
  getPin(repo: string): string | null
  /** Whether any job or repository pin of PRowlet's carries this repository (lower-case `owner/name`). Reads only, by index. */
  knowsRepo(repo: string): boolean
  /** Every repository that any job or repository pin of PRowlet's carries, lower-case `owner/name`, by name. Reads only. */
  listKnownRepos(): string[]
  /** Every pin, by repository name; an unreadable stored id comes back as null. */
  listPins(): RepoPin[]
  /** What is known of the owner's notes being given to reviews: one row per note that was ever shown. Empty for a file from before the table. */
  listNoteUse(): NoteUse[]
  /** Records that the notes with these ids were given to one review at `now`: last used becomes `now` and each count goes up by one. */
  markNotesShown(ids: readonly string[], now: number): void
  /** Records that each note set aside one more finding in a review at `now` (an id given twice counts twice); last used becomes `now`. */
  markNotesSetAside(ids: readonly string[], now: number): void
  /**
   * The repository ids PRowlet's own records carry for `repo`: `all` from its finished reviews' outcomes and its
   * approval holds, `approvalBacked` from the approval holds and the outcomes that are approvals only. Only those
   * were written after the pin gate passed; every other outcome stores the id GitHub gave at the time, whatever the
   * pin said. Distinct, as stored; each table that the file predates counts as having no records.
   */
  listRecordedRepositoryIds(repo: string): RecordedRepositoryIds
  /** How many re-review jobs the head-move pass queued for each pull request (any state), by repository and number. */
  listRereviews(): { repo: string; number: number; count: number }[]
  /** How many times the owner asked for a review again (`prowlet review` on a finished review), by pull request, over the jobs that were asked. */
  listAskedAgain(): { repo: string; number: number; count: number }[]
  /**
   * Keeps the record of a finished review and, in the same transaction, makes the pull request's `pull_retention` row
   * if it has none (its `closed_at` stays empty). One record per job: a second record for the same job, or an invalid
   * one, throws a `StoreError` and writes nothing. The exceptions replace the record: a job the owner asked to have
   * reviewed again, and a record kept with `coverage.requestIntent`.
   */
  saveReviewRecord(record: NewReviewRecord): void
  /** Every pull request that has a `pull_retention` row, by repository and number. */
  listPullRetention(): PullRetention[]
  /**
   * Stores a chat question as an `asked` turn and returns its id; also makes the pull request's `pull_retention` row
   * when it has none. Returns null, and stores nothing, when the pull request already has a turn that is `asked` or
   * `running`: the check is the insert itself (a unique index), so two processes cannot both enqueue. The fields are
   * checked (a repo, a positive number, a 40-hex head, a non-empty question, a known door, a time), else a `StoreError`.
   */
  enqueueTurn(turn: NewChatTurn): number | null
  /**
   * `enqueueTurn` under a daily limit: returns 'day_full', and stores nothing, when `max` turns (of any pull request,
   * in any state) were already asked at `since` or later. The count and the insert are one transaction.
   */
  enqueueTurnWithin(
    turn: NewChatTurn,
    day: { max: number; since: number },
  ): number | null | 'day_full'
  /** The oldest `asked` turn, made `running` at stage `gathering` and returned; null when none waits. */
  claimNextTurn(): ChatTurn | null
  /** Sets the stage of a turn that is still `running`; false (nothing written) when it is not running. */
  setTurnStage(id: number, stage: TurnStage): boolean
  /**
   * Ends a turn, only while it is `running`, in one statement. A cancel request always wins: when the turn's cancel
   * flag is set it ends `cancelled` whatever `outcome` says, with no answer, sources, cannot-tell or failure kept, and
   * with the cost and token figures kept so the spend still counts. Returns the state the turn now holds, or null (nothing
   * written) when it was not running; a turn already `cancelled` is never overwritten.
   */
  finishTurn(id: number, outcome: TurnOutcome, now: number): TurnOutcome['state'] | null
  /**
   * Cancels the pull request's pending turn: an `asked` one becomes `cancelled` ('cancelled'), a `running` one gets
   * its cancel flag set ('flagged') for the worker to act on; 'nothing_pending' when neither exists. With `id`, only
   * that turn is cancelled, so a command that asked a question never cancels a newer one on the same pull request.
   */
  requestTurnCancel(repo: string, number: number, now: number, id?: number): CancelResult
  /** Whether a cancel was requested for the turn (the flag, or the turn already `cancelled`); false for an unknown id. */
  turnCancelRequested(id: number): boolean
  /**
   * A page of the pull request's turns, newest first: at most `limit` (1 to `ASK_TURNS_SHOWN`), older than the turn
   * `before` when given, and cut further while the page's JSON would pass `MAX_TURNS_JSON_CHARS` (the newest turn is
   * always kept). `truncated` says older turns remain.
   */
  listTurns(repo: string, number: number, before: number | null, limit: number): TurnPage
  /**
   * For a service start, in one transaction: a `running` turn whose cancel flag is set becomes `cancelled`, any other
   * `running` turn becomes `failed` with `restart` (its worker is gone), and an `asked` turn
   * asked more than `askTimeoutMs` before `now` becomes `failed` with `expired`. Returns how many of each. Turns in any
   * other state are never touched. Only the process that holds the service lock calls it.
   */
  failStaleTurns(now: number, askTimeoutMs: number): { restarted: number; expired: number }
  /** Every `asked` and `running` turn, oldest first. */
  listPendingTurns(): ChatTurn[]
  /**
   * The turns that ran to an end (answered, failed or cancelled after a worker took them), newest first, with the cost
   * their runs reported. A turn that never ran (cancelled while `asked`, `expired`, or failed as `restart` by a service
   * start, which leaves no duration) is not among them; one a stop of the service ended while it ran has a duration and
   * is. Kept apart from `listUsage`: asks are never mixed into a review attempt's figures.
   */
  listAskUsage(): AskUsageRow[]
  /** The newest record of the pull request (by `createdAt`, then job id); null when there is none. */
  getLatestReviewRecord(repo: string, number: number): StoredReviewRecord | null
  /** The newest record of any pull request of the repository (by `createdAt`, then job id): its pull request, when it was kept and what the repository's own files gave it (`undefined` when it read none, or the record predates this). Null when the repository has no record. */
  getLatestRepoMemory(
    repo: string,
  ): { number: number; createdAt: number; repoMemory: RepoMemoryRecord | undefined } | null
  /** The job and findings of the pull request's newest record (the order of `getLatestReviewRecord`), reading only those two columns; null when there is none. */
  getLatestRecordFindings(repo: string, number: number): RecordFindings | null
  /** Every record of the pull request, newest first. */
  listReviewRecords(repo: string, number: number): StoredReviewRecord[]
  /** The pull request's recorded outcomes that were not forgotten, oldest first (by `outcomeAt`, then job id). */
  listOutcomes(repo: string, number: number): StoredOutcome[]
  /**
   * The pull requests of `login` whose newest recorded review was not posted, newest first, at most `limit`. A pull
   * request whose outcomes were forgotten (it was closed) is not among them.
   */
  listOwnReviews(login: string, limit: number): OwnReview[]
  /** Pull requests with a not-forgotten approved or needs_you outcome (also draft and posted with `withFollowUps`), newest outcome first; `limit` is a positive integer (else a `StoreError`). Pulls with an unsettled approval come first; `reserve` of the places (0 to `limit`) go to the other pulls, so they are not starved by approvals. */
  listOutcomePulls(
    limit: number | null,
    reserve?: number,
    withFollowUps?: boolean,
    leave?: LeftAlone,
  ): { repo: string; number: number }[]
  /**
   * Notes that `head` is the pull request's head as of `now` and returns when PRowlet first saw it: `now` when it is a
   * head the store has not held for this pull request, else the time stored. A different head replaces the row's head and time.
   * `state` is what the read said the pull request is (open, closed or merged); it is stored with the time of the read, and
   * a call without one leaves the stored state alone.
   */
  noteHeadSeen(repo: string, number: number, head: string, now: number, state?: PullState): number
  /** Notes that the head-move pass tried to read the pull request at `now`, whether or not the read worked: the pull requests are read in turn, the one tried longest ago first. Names that differ only in case are one pull request. */
  noteRead(repo: string, number: number, now: number): void
  /** When PRowlet first saw `head` as the pull request's head, or null when the stored head is another one or none is stored. Writes nothing. */
  headSeenAt(repo: string, number: number, head: string): number | null
  /**
   * Records that the owner dismissed one finding (by fingerprint) of the pull request: `dismissed` the first time,
   * `already` when a live dismissal of that finding exists. The title and the reason are already cleaned.
   */
  dismissFinding(input: {
    repo: string
    number: number
    fingerprint: string
    title: string
    reason: string
    severity: Severity
    security: boolean
    headSha: string
    now: number
  }): 'dismissed' | 'already'
  /** Undoes the live dismissal of a finding (sets `revoked_at`, keeps the row); false when there is none. */
  revokeDismissal(repo: string, number: number, fingerprint: string, now: number): boolean
  /** Every dismissal of the pull request's findings, revoked ones too, newest first. */
  listDismissals(repo: string, number: number): StoredDismissal[]
  /**
   * Records that the owner posted the job's private draft from the window: the job's `draft` (or `needs_you` with a
   * review id) outcome becomes `posted` at `now`, and the job's waiting draft-ready and needs-you notices are marked
   * touched (one not sent yet is first marked handled, so it is never sent later and never counts as waiting), in one transaction. False, changing nothing, when the job has no such outcome.
   */
  markDraftPosted(jobId: number, now: number): boolean
  /** Hides the pull request's outcomes (sets `outcome_forgotten_at`); returns how many it hid. Deletes nothing. */
  forgetOutcomes(repo: string, number: number, now: number): number
  /**
   * Writes the approval record for one head before the approval is posted: `logged` the first time, `already`
   * when this head has a record (an earlier attempt, so a second approval is never made). Never removed.
   */
  logApproval(repo: string, number: number, headSha: string, now: number): 'logged' | 'already'
  /** Whether an approval record exists for this head: PRowlet counts an `APPROVED` review as its own only then. */
  approvalLogged(repo: string, number: number, headSha: string): boolean
  /**
   * Writes the ledger row of a request for changes before it is posted: `logged` the first time, `already` when this
   * pull request has a live row (`writing` or `standing`), so a second request is never made while one stands.
   */
  logChangeRequest(input: {
    jobId: number
    repo: string
    number: number
    headSha: string
    repositoryId: string
    now: number
    /** The keys of the findings that made the request (see `StoredChangeRequest.findingKeys`); absent means none. */
    findingKeys?: readonly string[]
  }): 'logged' | 'already'
  /** The request's review was found or written: `writing` becomes `standing` with its id. False when the row is not `writing`. */
  recordChangeRequest(jobId: number, reviewId: number, now: number): boolean
  /** The rows given up (`lost`, no review id) at or after `since`, newest first, at most `limit`: a request that may have landed after all. */
  listLostChangeRequests(since: number, limit: number): StoredChangeRequest[]
  /** A given-up row's request was found on GitHub after all: it stands again with its review id. False when the row is not a given-up one without an id, or the pull request has a live row. */
  adoptLostChangeRequest(jobId: number, reviewId: number, now: number): boolean
  /** The pull request's live row (`writing` or `standing`), or null. */
  liveChangeRequest(repo: string, number: number): StoredChangeRequest | null
  /** The pull request's newest ledger row in any state (live or settled), or null when PRowlet never wrote a request there; read-only, for what the screens say. */
  newestChangeRequest(repo: string, number: number): StoredChangeRequest | null
  /** The review ids of every ledger row of the pull request that has one, live or settled: the only reviews of the owner's account that are PRowlet's own, and never forgotten once the row is settled. */
  changeRequestIds(repo: string, number: number): number[]
  /** The live rows whose next check is due, in due order; `limit` is a positive integer or null. */
  listLiveChangeRequests(
    limit: number | null,
    now: number,
    leave?: LeftAlone,
  ): StoredChangeRequest[]
  /** Every live row, due or not, oldest first (for `pause`, `status` and the reset). */
  listStandingChangeRequests(): StoredChangeRequest[]
  /** The request is over: `cleared` (or `lost` for `not_found`), with why. False when the row is not live. */
  settleChangeRequest(jobId: number, why: ChangeRequestSettled, now: number): boolean
  /** Postpones a live row's next check. */
  deferChangeRequest(jobId: number, nextCheckAt: number): void
  /** Replaces which of the findings the request rests on are fixed so far, as the newest review leaves it. */
  noteFixedRequestKeys(jobId: number, keys: readonly string[]): void
  /** A dismissal of the request was refused: the row says so (first time kept), and it blocks a new request in the repository. */
  refuseChangeRequest(jobId: number, now: number): void
  /** Whether a live row of the repository has a refused dismissal. */
  hasStuckChangeRequest(repo: string): boolean
  /** The owner is known to have dismissed PRowlet's request on this pull request by hand, and has not asked for a review since: no new request is made by itself. */
  hasOwnerDismissedRequest(repo: string, number: number): boolean
  /** PRowlet is about to dismiss the live request itself: a dismissed review is then not the owner's doing. */
  markOwnDismissal(jobId: number): void
  /** The holds that are due (`nextCheckAt` at or before `now`) and not settled, in due order; `limit` is a positive integer. */
  listApprovalHolds(limit: number | null, now: number, leave?: LeftAlone): StoredApprovalHold[]
  /** The pull request's holds that are not settled, due or not. */
  listOpenApprovalHolds(repo: string, number: number): StoredApprovalHold[]
  /**
   * Whether the pull request has an open hold whose approval may be live, due or not: an `unconfirmed` one, or a `held`
   * one whose head already has its approval record (an earlier attempt that may have landed).
   */
  hasLiveApprovalHold(repo: string, number: number): boolean
  /** Postpones a hold's next check; it stays open. */
  deferApprovalHold(jobId: number, nextCheckAt: number): void
  /** An approval was posted and not confirmed: the hold becomes `unconfirmed` and is reconciled by later passes. */
  leaveApprovalUnconfirmed(jobId: number, now: number): void
  /** The hold no longer applies (head moved, closed, or approved elsewhere): it is not listed again. */
  settleApprovalHold(jobId: number, now: number): void
  /** The job's approval was withdrawn or found already dismissed: the head-move pass stops reading its reviews. */
  markApprovalSettled(jobId: number, now: number): void
  /** Whether the job's approval was withdrawn or found already dismissed, a forgotten outcome included. */
  isApprovalSettled(jobId: number): boolean
  /**
   * The review was approved: its job's outcome becomes `approved` with the review id, its hold is settled and
   * the notification (if any) is written, in one transaction. False when the job's outcome was no longer a live `posted` or `needs_you` one,
   * or when `reviewId` is the review the outcome already names (the kept draft, which the owner may have sent by hand).
   */
  recordApproval(
    jobId: number,
    reviewId: number,
    now: number,
    notification?: NewNotification,
  ): boolean
  /**
   * A claimed job whose review was stopped from outside (not its fault, not the seat's): back to
   * queued with no attempt counted, and the review taken back off `day`'s count, in one transaction. With `rotate` and
   * `limit.seatSpent` (the breaker gives back a run that cost something) the review stays on the day's count.
   * With `rotate` (the circuit breaker gave it back after it failed) the job also goes behind the others in the queue,
   * and the give-back is remembered: from the second one in a row an attempt is counted when a review of some job
   * finished (the `lastReview` time) after this job's `last_failed_at` (its last failure, give-back, unanswered claim or moved review), which proves the fault is this job's and not shared;
   * from the third one in a row an attempt is also counted when `limit.seatSpent` says the failed run used the owner's Claude seat,
   * so a job that keeps costing something cannot be retried for ever while nothing else works, and a shared outage that costs nothing fails no job,
   * and with `limit` a job whose attempts then reach `maxAttempts` ends `failed` with `reason` ('failed'; else 'requeued').
   */
  abandonClaim(
    id: number,
    now: number,
    day: string,
    rotate?: boolean,
    limit?: {
      maxAttempts: number
      reason: string
      /** The failed run used the owner's Claude seat (the model ran and was billed). */
      seatSpent?: boolean
      notification?: NewNotification
    },
  ): 'requeued' | 'failed'
  /** A claim taken back before anything started: queued again where it stood, with nothing counted. */
  unclaim(id: number, now: number): void
  /** Turns a backlog entry into a queued job (the owner asked for it). Returns false when there is none. */
  promoteBacklog(repo: string, number: number, now: number): boolean
  /** The base branch and commit a claimed job is reviewed against, where the pull request was moved to another since it was queued. */
  setJobBase(id: number, baseRef: string, baseSha: string): void
  /** Records that this done, approved job's approval ended with a move of the base branch. True the first time. */
  endApprovalForBase(jobId: number): boolean
  /**
   * Queues a done job's head again for review against another base branch, once its approval is over (settled): its
   * approval record is removed, so the new review decides afresh, and its open hold is settled. The earlier outcome
   * stays until the new review's own replaces it. False, and nothing changes, when the job is not a done, approved
   * one whose approval is settled.
   */
  requeueForNewBase(input: { id: number; baseRef: string; baseSha: string; now: number }): boolean
  /** Counts this head's quiet period from `now` again, for a change that left the head where it was. */
  restartQuiet(repo: string, number: number, head: string, now: number): void
  /**
   * The owner asks for a review of a pull request at the head PRowlet knows (the pull request's latest
   * job that was not superseded): a backlog, failed or dropped job goes to `queued` with its attempts
   * back at 0 and its reason cleared, and stays asked-for if the head moves before it is claimed.
   * A `queued` job is moved up (`moved-up`): marked asked-for with its last-failure stamp cleared and its
   * attempts untouched, so it is claimed ahead of the jobs that never failed and were not asked for.
   * `reviewing` changes nothing. A job `done` in a dry run is queued again like a failed one, since a dry
   * run published nothing (`queued`). A job `done` in a live run is queued again for the same head
   * (`again`, attempts at 0, asked-for, past the requested-reviewer gate, its ask count up by one so the review posts
   * its own Comment) unless the head is approved (an `approved` outcome: `done`) or an approval may be live (an approval
   * record, or an unsettled unconfirmed hold: `approval-may-be-live`) or a PRowlet pending review is waiting at the head
   * (at this head or an earlier one: `draft-pending`); all three change nothing.
   * `draft` is what the caller learned from GitHub about that pending review at `head`, the head it asked about (see
   * `doneHeadToCheck`): `pending` refuses with `draft-pending`, `unknown` (GitHub could not be asked) refuses with
   * `draft-unknown`, and `gone` (submitted, deleted or dismissed, or never there) lets the ask through. A `head` that is no
   * longer the newest job's refuses with `draft-unknown`. With no `draft`, the job's own outcome decides: a `draft`
   * outcome, or a `needs_you` outcome that kept a review id, is `draft-pending`. A Comment whose approval was only held back by the pull
   * request's state does not block it: the requeue settles that hold, so the new review decides afresh. The earlier outcome stays until the new
   * review's own replaces it. `none` means no job exists for it.
   * With `ownAsk` (the owner asking for the review itself) the time is kept in `WatchState.ownAsks` under the job the
   * ask started or moved up; a job this queues again without it loses its earlier entry.
   * `approval` is what GitHub said about the approval `approvalToCheck` named. `dismissed` ends it in the record
   * (settled, its approval record and holds gone, so the new review decides afresh) and queues the job `again`;
   * `unknown` refuses with `approval-unknown`; `stands`, or an answer about another job or review, is `done`.
   */
  requestReview(
    repo: string,
    number: number,
    now: number,
    draft?: { head: string; answer: 'pending' | 'gone' | 'unknown' },
    ownAsk?: boolean,
    approval?: ApprovalAnswer,
  ):
    | 'queued'
    | 'again'
    | 'moved-up'
    | 'reviewing'
    | 'done'
    | 'approval-may-be-live'
    | 'approval-unknown'
    | 'draft-pending'
    | 'draft-unknown'
    | 'none'
  /**
   * The head of the pull request's newest job that is not superseded when that job is a live `done` one that is not
   * approved, so a PRowlet pending review may be waiting on GitHub; null otherwise. The caller asks GitHub about that
   * review before `requestReview`.
   */
  doneHeadToCheck(repo: string, number: number): string | null
  /**
   * PRowlet's approval at the head of the pull request's newest job that is not superseded, when that job is a live
   * `done` one whose outcome is an approval with a review id, so the owner's ask may find it dismissed; null otherwise,
   * and for one already over because the base branch changed.
   */
  approvalToCheck(repo: string, number: number): { jobId: number; reviewId: number } | null
  /**
   * Keeps what each claude run of one review attempt used, under the job, the next attempt number (1 more than the
   * job's highest so far, whether the earlier attempts ended or failed) and the pass name, in one transaction. A
   * failed or stopped attempt is recorded the same way: its passes still used the owner's Claude. Returns the
   * attempt number; with no passes nothing is written and it returns 0. Nothing prunes these rows.
   */
  recordUsage(
    attempt: { jobId: number; repo: string; number: number; outcome: AttemptOutcome },
    passes: readonly PassUsage[],
    now: number,
  ): number
  /** Every stored pass of every attempt that ended at or after `since` (ms; null for all time), oldest first. */
  listUsage(since: number | null): StoredPassUsage[]
  /**
   * For every job named at once: what its times are worked out from (the job row and each time its history says a
   * review of its commit started or was asked for) and all its pass rows. Two statements whatever the number of jobs, each through an
   * index; a job that is not there is left out.
   */
  listReviewRuns(jobIds: readonly number[]): ReviewRunFacts
  /** Who wrote each pull request named, by its newest job, in one statement; a pull request with no job is left out. */
  listPullAuthors(
    pulls: readonly { repo: string; number: number }[],
  ): { repo: string; number: number; author: string }[]
  /** Every stored pass of one job, every attempt, oldest first; read through the job's own key, not the time. */
  listJobUsage(jobId: number): StoredPassUsage[]
  /**
   * When each job was created at or after `since`, oldest first (ms): the requests PRowlet found. A job that entered as
   * backlog (the pull requests the first start listed) is left out, whether or not it was promoted since. Reads the
   * `created_at` index, so the cost follows the window and not the table.
   */
  listArrivals(since: number): number[]
  /**
   * The jobs that finished `done` at or after `since`, oldest first, dry runs left out: when each finished, and how long it
   * had waited (from the job's creation to the start of its review); `waitMs` is null for a job the owner asked for or
   * promoted from the backlog, whose wait is not from the request, and for one with no recorded start. Reads the `(state, updated_at)` index.
   */
  listFinishedReviews(since: number): { at: number; waitMs: number | null }[]
  /** How many notifications of each kind about a pull request were written at or after `since`, dry runs and reminders left out. */
  countNotificationsSince(since: number): NotificationCounts
  /** How many reviews ended at or after `since`, by what they left (one notice per review: the one its own end raised, not the ones raised later about it), dry runs and notices about PRowlet itself left out. */
  countReviewsEndedSince(since: number): NotificationCounts
  /** How many finished-review notifications (approved, commented, no findings, failed) about each repository were written at or after `since`, dry runs left out: the rows `countNotificationsSince` counts, by repository. */
  countFinishedByRepoSince(since: number): { repo: string; n: number }[]
  /**
   * The newest `limit` notifications of one kind about a pull request written at or after `since`, newest first, dry
   * runs and notices about PRowlet itself left out: the rows `countNotificationsSince` counts for that kind. Reads the
   * `notifications_by_time` index, so a read follows its window and not the table.
   */
  listNotificationsOfKindSince(
    kind: NotifyKind | 'requested',
    since: number,
    limit: number,
  ): StoredNotification[]
  /** Adds one row to the history `prowlet log` shows; with `history_rows_kept` set, only the newest that many rows are kept. */
  addEvent(event: HistoryEvent, now: number): void
  /** The newest `limit` rows, oldest first. */
  listEvents(limit: number): StoredEvent[]
  /** The newest `limit` history rows about one pull request, oldest first. */
  listPullEvents(repo: string, number: number, limit: number): StoredEvent[]
  /**
   * After a crash: jobs left marked as being reviewed go back to the queue. Returns how many. With
   * `dayOf` (the local day a time falls on) each one's review is also taken back off the day's
   * count, the day its claim fell on, as an aborted review is: a crash does not cost the cap. A job
   * that crashed between its claim and its count takes back a count it never made, which can cost
   * another review of that day its count (never below 0). A job whose id is in `keep` stays `reviewing`, and its count
   * stays on the day.
   *
   * The count of such ends in a row is kept on the job (`failure`, `interrupted:<n>`); a review that finishes or fails
   * clears it. The third makes the job `failed` instead (reason `interrupted`, not counted in what is returned) unless
   * `giveUp` is false, which counts nothing; what `gaveUp` gives for it is written in the same transaction.
   */
  releaseInterrupted(
    now: number,
    dayOf?: (claimedAt: number) => string,
    keep?: readonly number[],
    gaveUp?: (job: QueuedJob) => NewNotification | undefined,
    giveUp?: boolean,
  ): number
  /**
   * Puts back to `queued`, with attempts at 0, the job of each pull request that finished `done` in a
   * dry run and is still its newest job that was not superseded, so a live run reviews it. Returns how
   * many. The claim-time checks still drop one whose pull request is closed, merged or no longer asks
   * for the owner, and supersede one whose head moved.
   */
  requeueDryReviews(now: number): number
  /**
   * Puts back to `queued`, with attempts at 0, the newest job of each pull request that failed because its
   * review ran past the review budget (a stored reason starting `engine:budget`) when the budget has been
   * raised since (`current`, in dollars, is above the stored number) or removed (`current` is null). A job that
   * failed under an equal or higher budget stays failed. A stored reason with no number (written before the
   * number was kept) is put back too. Returns how many.
   */
  requeueBudgetFailures(current: number | null, now: number): number
  /** Jobs that ended `failed` while every notification about them was a dry run's (never sent), so the owner was never told. */
  countUnannouncedFailures(): number
  /** Reviews counted against the daily cap on one local day (`YYYY-MM-DD`); 0 for a day never counted. */
  reviewsOn(day: string): number
  /** Adds `delta` (negative to take one back) to a day's count, never below 0; returns the new count. */
  addReviews(day: string, delta: number): number
  close(): void
}
