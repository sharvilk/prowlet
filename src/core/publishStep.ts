// The step between "the review ended" and "the job is recorded done": decide what the review is
// worth on GitHub, write it (a private draft, or a Comment where the repository posts), and hand back
// what the store should record.
// `claimAndReview` calls it from one place and is the only caller of `store.finish`; this module
// never touches the store.
//
//   PanelResult ─ panelVerdict ─► verdict + findings (lenses that ran, files not opened, the chair's gate)
//   pull request ─ readPullDetails, readCommitMessages ─► facts, title, description, commits
//   the panel's diff ─ changedFilesOf, scanPreTrust ─► files, pre-trust scan
//        │
//        ▼  decidePublication (optIn = the repository's `approve` and pinned id; approval = the pull request's
//        │                     state read for the reviewed head, the repository's `accept_stale_approval`, the owner's
//        │                     `prowlet approvals` switch; publish = the repository's `publish` setting)
//   silent │ draft │ comment │ approve │ needs-you(draft allowed) │ needs-you(no draft)
//        │
//        ├─ dry ──► decide and record only: a dry notification row, a history sentence; no writer is built
//        └─ live ─► draft / needs-you with draft: publish() ─► one createPendingReview
//                   comment: what the owner already has for this head (a Comment, a pending review) ─► nothing is
//                            posted beside it; else publish() ─► the last look (pull request, pause, setting, skip
//                            lists) ─► one createCommentReview, or a draft when the look says no. Whether the owner
//                            is still a requested reviewer is not asked: a review that began is finished and posted
//                   approve: the same checks, then the approval's own last look (every approval gate over facts read
//                            now) ─► the approval record ─► one createApprovalReview; when the look says no, the Comment
//                            above goes out instead, and a Comment held back by the pull request's state alone, or
//                            by another reviewer's request for changes, leaves a hold the head-move pass re-decides
//                   request-changes: the same checks, then the request's own last look (the owner's switch, the pause, the
//                            repository's settings, the owner's dismissals and notes, the ledger, the levels) ─► the body
//                            is built and fits ─► the ledger row ─► one createChangesReview; when the look says no, the
//                            Comment above goes out instead with the reason
//                   everything else: no write, a notice (or nothing)
//        a pull request merged while it was read: the Comment alone, saying so, with no hold and no request row; where
//        the review would have been a draft, a notice with the count of its findings
//
// The result is what `finish` records in one transaction: the notification row, the outcome row
// and a few fixed words. Nothing here names the writer's request call, a dismissal or a deletion (the publisher writes
// the request with the writer it is handed here, and only withdraw.ts dismisses), and every sentence is PRowlet's own:
// nothing from the model, the pull request or GitHub reaches one.

import { LOCAL_KINDS } from './localFacts.js'
import { postedReviewIds } from './authorAnswers.js'
import type { AnsweredMark, Answers } from './answeredComments.js'
import { changedFilesOf } from './changedFiles.js'
import { parseDiff } from './diffParse.js'
import type { ThreadRead } from './threadReads.js'
import {
  ACCEPTED_RISK_SENTENCE,
  SECOND_CHECK_REFUSED_SENTENCE,
  SECOND_CHECK_UNFINISHED_SENTENCE,
  asksForChanges,
  holdsRequest,
  kindOf,
  stillRequests,
} from './changeRequest.js'
import type { Clock } from './ports.js'
import type { AskingFinding, RequestLevels } from './changeRequest.js'
import {
  findOrphanRequest,
  findOwnRequestReview,
  fixedKeysAfter,
  mayTakeBack,
  type RequestStanding,
  sameBase,
  lookOwnRequestReview,
  requestStandingFromPanel,
  takeBackWhy,
} from './changeRequests.js'
import type { ClearResult, ClearWhy } from './changeRequests.js'
import { dismissalReach, fingerprintOf } from './earlierFindings.js'
import { SEVERITIES, isSecurityFinding } from './findings.js'
import { liveDismissals } from './findingDismissals.js'
import { countFindings, describeCounts } from './notifyEvent.js'
import type { FindingCounts } from './notifyEvent.js'
import {
  needsYouNotification,
  noFindingsNotification,
  dryApprovedNotification,
  dryDraftNotification,
  dryPostedNotification,
  publisherNotification,
  APPROVED_WITH_PREFIX,
  MAX_SUMMARY_CHARS,
  REASON_PREFIX,
  REQUEST_NOT_MADE_PREFIX,
  REQUEST_PREFIX,
} from './notifications.js'
import type { NewNotification, NotifiedJob, PublisherEvent } from './notifications.js'
import { panelVerdict } from './panelVerdict.js'
import type { PanelResult } from './panelResult.js'
import type { PassUsage } from './usage.js'
import { locateSignals, scanPreTrust } from './pretrust.js'
import type { HiddenInCode, PreTrustResult, ScanStops } from './pretrust.js'
import {
  NOT_APPROVED_SENTENCES,
  CHECKS_WAIT_CLAUSE,
  REQUEST_STANDING_WAIT_CLAUSE,
  approvalBlock,
  approvalFactsNow,
  notApprovedSentence,
  onSkipList,
  saysWhyHeld,
} from './approvalGates.js'
import type { NotApprovedWhy } from './approvalGates.js'
import { codeSwitch } from './approvalSwitch.js'
import { secondUnread, unreadAnswers } from './lensLine.js'
import type { UnreadAnswer } from './lensLine.js'
import {
  FORBIDDEN_TOOL_REASON,
  NEEDS_YOU_SUMMARIES,
  decideWithSwitch,
  approvalWhy,
  isOwnPull,
  heldByScan,
  heldByVerdict,
  noteAsideHolds,
  scanVerdict,
  approvesWithMinors,
  approvalModeOf,
} from './publication-policy.js'
import {
  MERGED_SUMMARY,
  OWN_FIX_FIRST_MERGED_PREFIX,
  OWN_FIX_FIRST_PREFIX,
  OWN_NOTHING_POSTED_NOTICE,
  OWN_NOT_POSTED_PREFIX,
  OWN_NOT_POSTED_WHY,
  OWN_ASK_FIRST_MERGED_PREFIX,
  OWN_ASK_FIRST_PREFIX,
  OWN_SAID_BY_WARNINGS,
  ownHeldNotice,
  ownWording,
  saysFixFirst,
} from './ownWords.js'
import { SENSITIVE_KIND_NAMES, firstSensitiveKind } from './publication-files.js'
import type {
  Decision,
  PolicyInput,
  PullFacts as PolicyFacts,
  ReviewVerdict,
  SensitiveKind,
} from './publication-types.js'
import { STATE_UNREAD_NOTE, stateNotes } from './prState.js'
import type { PrState, StateNote } from './prState.js'
import type { HowRead } from './publisher.js'
import { NOT_POSTED_SUMMARIES, SENTENCES, countLine, publish, sinceCounts } from './publisher.js'
import {
  DECISION_WORDS,
  NOT_POSTED_WORDS,
  OWN_NOT_POSTED_WORDS,
  WRITE_FAILURE_WORDS,
} from './history.js'
import type { FooterStyle, NitDetail } from './publishingSettings.js'
import { fixesAndQuestions } from './reviewText.js'
import { riskFiles } from './fileKinds.js'
import type { FileKind } from './fileKinds.js'
import type { RedactionKinds } from './redact.js'
import type {
  ApprovalHold,
  DismissedNote,
  LivePull,
  NotPostedWhy,
  NotRequestedWhy,
  PublishFindings,
  PublishOutcome,
  Since,
} from './publisher.js'
import {
  GITHUB_COMMIT_LIST_MAX,
  RETRY_AFTER_MS,
  findViewerReviews,
  listReviews,
  listAllReviews,
  lookAllReviews,
  ownReviewStands,
  readCommitMessages,
  readLivePull,
  readPullDetails,
} from './publishFacts.js'
import type { CommitRead, PendingFound, RequestedTeam, Sleep } from './publishFacts.js'
import { AMBIGUOUS } from './review-writer-types.js'
import type { ApprovalWriter, RequestWriter } from './review-writer-types.js'
import { HELD_MINORS_MAX_CHARS } from './watch-ports.js'
import type { HeldMinors } from './watch-ports.js'
import type {
  GithubHttp,
  NewOutcome,
  StoredChangeRequest,
  StoredReviewRecord,
  StoredDismissal,
} from './watch-ports.js'
import type { HistoryEvent, ReviewJob, WatchState, CommentOnlyWhy } from './watch-types.js'
import type {
  ApprovalMode,
  FilesHandling,
  PostSettings,
  PublishMode,
  RefutedHolds,
  OwnPullRequests,
} from './watch-scope.js'
import { formatUsd, secondTraceBudgetClause } from './usage.js'

/** What an approval needs that a Comment does not, grouped. The first four are as of the start of the turn; the rest are asked right before an approval is written. */
export type ApprovalStepInput = {
  /** The repository's entry says `approve = true`. */
  approve: boolean
  /** The repository id pinned when the repository was first read; null when none is. */
  repositoryPin: string | null
  acceptStaleApproval: boolean
  /** The repository's `hold_for_others`, as of the start of the turn. */
  holdForOthers: boolean
  /** The repository's `approve_requires_full_read`; absent counts as true. */
  requireFullRead?: boolean
  /** The repository's `lowered_holds_approval`; absent counts as false, the default. */
  loweredHoldsApproval?: boolean
  /** The repository's `note_aside_holds_approval`; absent counts as true. */
  noteAsideHoldsApproval?: boolean
  /** The repository's `refuted_holds_approval`; absent counts as `lens`. */
  refutedHoldsApproval?: RefutedHolds
  /** The repository's `approval_mode`; absent counts as `balanced`. */
  approvalMode?: ApprovalMode
  /** The repository's `sensitive_files`; absent counts as `post`. */
  sensitiveFiles?: FilesHandling
  /** The repository's `unusual_files`; absent counts as `post`. */
  unusualFiles?: FilesHandling
  /** The owner's `prowlet approvals` switch: false when turned off, or when it could not be read. */
  ownerSwitch: boolean
  /** The repository's pinned id right now, read again at the last look; it throws when the database cannot be read, which holds the approval back. */
  pinNow: () => string | null
  /** The owner's switch right now; it throws when the database cannot be read, which the last look takes for "off". */
  ownerSwitchNow: () => boolean
  /** Writes the approval record for a head (see `WatchStore.logApproval`). */
  logApproval: () => 'logged' | 'already'
  /** Whether an approval record exists for this head: an `APPROVED` review is PRowlet's own only then. */
  approvalLogged: () => boolean
  /** Replaces the switch in code for the decision and the last look (`codeSwitch`); only tests pass it. */
  switchOverride?: boolean
}

/**
 * What the publish step needs of the request ledger and of what a request needs: what stands, the one call that takes
 * a request back, and what the request's own last look reads.
 */
export type RequestStepInput = {
  /** The repository's own exact entry says `request_changes = true`, as of the start of the turn; the review's `publish` is read beside it. */
  enabled: boolean
  /** The levels the entry sets for each kind of finding, as of the start of the turn. */
  levels: RequestLevels
  /** The owner's `prowlet request-changes` switch at the start of the turn: false when it is off or could not be read. */
  ownerSwitch: boolean
  /** The owner's switch right now; it throws when the database cannot be read, which the last look takes for "off". */
  ownerSwitchNow: () => boolean
  /** Whether a request in this repository could not be taken back (its dismissal was refused); it throws when the ledger cannot be read. */
  stuck: () => boolean
  /**
   * Whether the ledger's newest row for this pull request, live or settled, is for the commit under review; it throws
   * when the ledger cannot be read.
   */
  rowForHead: () => boolean
  /** The owner's dismissals of this pull request as they are now; it throws when they cannot be read. */
  dismissalsNow: () => readonly StoredDismissal[]
  /**
   * Writes the ledger row of the request about to be sent (`WatchStore.logChangeRequest`): `logged` the first time,
   * `already` when this pull request has a live row. It asks the attempt's gate first, so a stop before it sends nothing,
   * and it throws when the row cannot be written.
   */
  log: (row: {
    repositoryId: string
    findingKeys: readonly string[]
    /** The head the request's marker names, when it is not the job's (a request found on an earlier head). */
    headSha?: string
  }) => 'logged' | 'already'
  /** The request's review was written or found: the row becomes `standing` with its id. False when it was not `writing`. */
  record: (reviewId: number) => boolean
  /** The request was refused for certain and the reviews show none: the live row is settled as never made. False when there was no live row. */
  notMade: () => boolean
  /** Settles the live row when its request is already gone from GitHub (`settleIfGone`), so nothing is said to stand that does not. Reviews that cannot be read leave it. */
  refresh: () => Promise<void>
  /** Whether the owner dismissed PRowlet's request on this pull request by hand and has not asked for a review since (the ask lifts the block itself); it throws when the database cannot be read. */
  dismissedByOwner: () => boolean
  /** Whether a notice about this pull request already said this sentence to the owner. */
  toldBefore?: (sentence: string) => boolean
  /** Whether the owner was already told of this review of PRowlet's; absent counts as not. */
  told?: (reviewId: number) => boolean
  /** The pull request's live ledger row, or null; it throws when the database cannot be read. */
  live: () => StoredChangeRequest | null
  /** The review ids of PRowlet's own requests on the pull request; it throws when the database cannot be read. */
  ids: () => readonly number[]
  /** Takes the request back (`clearRequest`): the reviews are read, the row proved, the dismissal sent and the row settled. */
  clear: (row: StoredChangeRequest, why: ClearWhy) => Promise<ClearResult>
  /** Keeps which of the findings the request rests on are fixed so far, as a review that goes out on its findings leaves it. */
  noteFixed: (row: StoredChangeRequest, keys: readonly string[]) => void
  /** Writes the history line of a request just taken back, at once, so a crash before the review is posted does not lose it. */
  tookBack: (event: string) => void
}

export type PublishStepInput = {
  job: ReviewJob
  /** What the review panel concluded. */
  /** The panel's result, with what each pass it ran used. */
  panel: PanelResult & { passUsage?: PassUsage[] }
  /** The unified diff the panel read: the changed files and the pre-trust scan are made from it. */
  diff: string
  /** Where the scan hit in an earlier review of this commit, as its stored record keeps it; null or absent when none did. */
  earlierScan?: () => ScanStops | null
  /** The description and commit messages the panel's reviewer read, uncut: scanned as well as the fresh read. */
  pullText?: { body: string; commitMessages: readonly string[] }
  /** The pull request's stored reviews and its line comments, so an answered point gets no second comment. Absent reads nothing. */
  answers?: {
    reviews: () => readonly StoredReviewRecord[]
    /** Through the port the request reserve guards, with a time limit. */
    read: () => Promise<ThreadRead>
  }
  /** `footer_files`: how many files a review's footer names; null or absent names them all. */
  footerFiles: number | null
  /** PRowlet's own page as the package states it, which the review's footer links to. */
  prowletAddress?: string
  /** `[publishing] fold_duplicates`: post findings the cross-examiner called the same problem, in one file or several, as one entry. */
  foldDuplicates: boolean
  /** `[publishing] fold_nits`: a posted review lists every nit in one closed section at its end, never inline. */
  foldNits: boolean
  /** `[publishing] fix_first`; absent is true. */
  fixFirst?: boolean
  /** `[publishing] nit_detail`: what a posted nit shows. */
  nitDetail: NitDetail
  /** `[publishing] footer_style`: how much the review's footer says. */
  footerStyle: FooterStyle
  /** `[publishing] diagrams`: whether a posted finding carries its diagram. */
  diagrams: boolean
  dry: boolean
  /** The watcher's state: the signed-in login, the owner's teams, the pause switch. */
  state: Pick<WatchState, 'login' | 'teamIds' | 'paused' | 'ownAsks'>
  notified: NotifiedJob
  now: number
  /** The time as it passes: the owner's own ask is compared with GitHub's clock at the read that needs it. */
  clock: Clock
  /** Read-only: every read the step makes goes through it. */
  http: GithubHttp
  /** The repository's `publish` setting as of this turn. */
  publish: PublishMode
  /** `own_pull_requests` as of this turn, read only for the owner's own pull request; absent counts as not `post`. */
  ownPulls?: OwnPullRequests
  /** Reads the pull request's state at its current head (`readPrState`); it may throw, which the body says in one line. */
  readState: (repo: string, number: number) => Promise<PrState>
  /** Whether PRowlet is paused right now; asked again right before a Comment is posted. */
  pausedNow: () => boolean
  /** The configuration file read afresh for this repository; null when it cannot be read. Asked right before a Comment or an approval is posted. */
  readPostSettings: () => Promise<PostSettings | null>
  /**
   * Whether every finding this review set aside as dismissed is still dismissed now; asked again right before an
   * approval is written, so an undo made while the review ran stops the approval. Absent when nothing was set aside.
   */
  dismissalsStandNow?: () => boolean
  /**
   * The ids of the owner's notes as they are now, null when they cannot be read; asked again right before an approval
   * is written when this review set findings aside by notes, so a note removed while the review ran stops the approval.
   * Absent counts as unreadable.
   */
  noteIdsNow?: () => Promise<ReadonlySet<string> | null>
  /** What an approval needs besides the review. */
  approval: ApprovalStepInput
  /** The request ledger. Absent counts as no request standing and none to take back. */
  requests?: RequestStepInput
  /** Builds the review writer. Called only when a review is about to be written, never in a dry run. */
  writer: () => ApprovalWriter
  /** Builds the request path's writer (the one fixed-event call); handed to the publisher with `writer`'s calls, and called only when a request is about to be written. */
  requestWriter?: () => RequestWriter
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
  /** Set when a stop was asked for before the write was sent: nothing was posted, and the caller puts the job back. */
  stopped?: true
  /** Set when the head moved during a review the owner asked for again: nothing was posted, and the caller puts the job back so the ask follows the head. */
  moved?: true
  /** The pull request's head was no longer the commit reviewed when the step read it. */
  headMoved?: true
  /** The body of the review this step had written (a draft, a Comment, an approval or a request), as the publisher sent it; absent when none was written or the publisher reported none. For the review record only. */
  draftText?: string
  /** The review that was written is a request for changes (a recorded one, or one found and adopted): the review record says so. */
  requested?: true
  /** Where the pre-trust scan hit, when it matched or is what stopped the review. For the review record only. */
  scan?: ScanStops
  /** The scan matched this commit's text, in this review or in an earlier one of it. */
  scanHeld?: true
  /** The findings the written review left without a comment because their points were answered. For the review record only. */
  answered?: readonly AnsweredMark[]
}

/** A review the policy cannot place goes to the owner in these words. */
const UNEXPECTED_SUMMARY =
  'PRowlet could not decide what to post for this review, so it needs your own review.'
const WRITE_FAILED_SUMMARY = 'The review could not be written, so it needs your own review.'
/** Said when a review could not be posted for good and its findings are kept in the review record, which the window shows on the pull request's page; `limited` says GitHub was limiting writes, `asDraft` that it was to be a private draft. */
export function keptTextSummary(limited: boolean, asDraft: boolean): string {
  return `PRowlet could not ${asDraft ? 'leave this review as a private draft' : 'post this review'}${limited ? ': GitHub was limiting writes' : ''}. Its findings are on this pull request's page in the window (\`prowlet open\`); post them or review the pull request yourself.`
}
const TOO_LONG_SUMMARY = 'The review is too long to post, so it needs your own review.'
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
/** The history's words when GitHub's answer to an approval or a request for changes was lost. */
const MAYBE_APPROVED_NOTE =
  'private draft left for you; the approval may be on the pull request too, so check it'
const MAYBE_REQUESTED_NOTE =
  'private draft left for you; the request for changes may be on the pull request too, so check it'
/** Said when an approval may have been posted: GitHub's answer was lost twice over and no review was found. */
export const MAYBE_APPROVED_SUMMARY =
  'The approval may have been posted, but GitHub did not confirm it and PRowlet could not find it: check the pull request.'
/** Said when an earlier attempt recorded an approval for this head and no review was found. */
export const APPROVAL_UNCONFIRMED_SUMMARY =
  'PRowlet recorded an approval for this commit earlier but could not find the review, so it will not approve again. Check the pull request.'
/** Said at the restart that finds an approval record with no outcome: nothing has been looked for yet. */
export const APPROVAL_RESTART_SUMMARY =
  'PRowlet stopped while approving this commit and will not approve it again; it is looking for the approval on GitHub. Check the pull request.'
/** Said when a request for changes may have been posted: GitHub's answer was lost or refused and no request was found. */
export const MAYBE_REQUESTED_SUMMARY =
  'PRowlet may have requested changes on this pull request but could not confirm it, so check the pull request.'
/** Said when an earlier attempt recorded a request on this pull request and no review was found. */
export const REQUEST_UNCONFIRMED_SUMMARY =
  'PRowlet recorded a request for changes on this pull request earlier but could not find the review, so it will not request again. Check the pull request.'
/** Said at the restart that finds a request record with no outcome: nothing has been looked for yet. */
export const REQUEST_RESTART_SUMMARY =
  'PRowlet stopped while requesting changes on this commit and will not request again; it is looking for the review on GitHub. Check the pull request.'
/** Said when the request could not be posted for a reason that proves GitHub was never asked. */
const REQUEST_FAILED_SUMMARY =
  'The request for changes could not be posted, so the review stays a private draft for you to send.'
/** Said once per pull request when PRowlet cannot look through its reviews for a request of its own, so it makes none. */
export const REQUEST_TOO_MANY_REVIEWS_SENTENCE =
  'PRowlet does not request changes on a pull request with 500 reviews or more: it cannot read them all.'
/** Why a decided request went out as a Comment; the Comment's own last look speaks for itself. */
export const NOT_REQUESTED_SUMMARIES: Readonly<
  Record<Exclude<NotRequestedWhy, NotPostedWhy>, string>
> = {
  owner_switch_off:
    'requests for changes are turned off (`prowlet request-changes on` turns them back on)',
  not_opted_in: 'requesting changes is not turned on for this repository',
  dismissed: 'what you set aside, or the levels, changed while the review ran',
  request_standing: "a request for changes of PRowlet's own already stands on this pull request",
  request_refused_before:
    'an earlier request for changes in this repository could not be taken back',
  owner_dismissed_request: "PRowlet's request for changes here was dismissed on GitHub",
  reviews_cut: REQUEST_TOO_MANY_REVIEWS_SENTENCE.slice(0, -1),
  reviews_partial: 'PRowlet could not read every review on this pull request',
  not_logged: 'PRowlet could not record the request before posting it',
  hidden_in_code: 'the change adds invisible characters to code (the review says where)',
  refused: 'GitHub refused it',
  not_sent: 'PRowlet could not send it',
  unread_before_write: 'PRowlet could not read the pull request again right before requesting them',
  own_review: 'you have a review of your own on this pull request that PRowlet will not go over',
  taken_off: 'PRowlet only comments on this review',
}
/** Said when the owner dismissed PRowlet's request on GitHub and has not asked for a review since: the review is a Comment. */
export const REQUEST_DISMISSED_SENTENCE =
  "PRowlet's request for changes here was dismissed on GitHub, so this review is a Comment. Ask for a review again to let it request changes."
/** Said when GitHub (or PRowlet's own writer) refused a request for changes and the reviews showed it was not made. */
export const REQUEST_REFUSED_SENTENCE = 'PRowlet could not request changes: GitHub refused it.'
/** The same, when the request never left PRowlet (the writer refused to send it). */
export const REQUEST_NOT_SENT_SENTENCE = 'PRowlet could not send the request for changes.'
/** The history line for a request of PRowlet's own that no ledger row knew of, found on the pull request before a new one was written. */
const ORPHAN_ADOPTED_EVENT =
  'PRowlet found a request for changes of its own on the pull request that its records did not have, and is watching it'
const APPROVAL_FAILED_SUMMARY =
  'The approval could not be posted, so the review stays a private draft for you to send.'
const NOT_OURS_SUMMARY =
  'A pending review that PRowlet did not make is already on the pull request, so it needs your own review.'
const BAD_INPUT_SUMMARY =
  'PRowlet could not post the draft (the publisher refused its input), so it needs your own review.'
/** Said when a pending review of this very head is there (from before, or left by a lost answer), so the Comment was not posted. */
const ADOPTED_DRAFT_SUMMARY =
  'A private draft of this review is pending, so the Comment was not posted; the draft is yours to send.'
/** Said when a Comment was sent, GitHub's answer was lost twice over and the review was not found. */
export const MAYBE_POSTED_SUMMARY =
  'The Comment may have been posted, but GitHub did not confirm it and PRowlet could not find it: check the pull request.'
/**
 * The owner's one clause about a review whose text had values replaced with markers: how many, and which kinds
 * (never the values). A count with no kinds belongs to a review recorded before kinds were kept.
 */
export function redactionClause(redactions: number, kinds: RedactionKinds): string {
  if (redactions <= 0) return ''
  const named = Object.entries(kinds)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const list =
    named.length === 0 ? 'kinds unknown' : named.map(([kind, n]) => `${kind} ×${n}`).join(', ')
  const local = LOCAL_KINDS.reduce((sum, kind) => sum + (kinds[kind] ?? 0), 0)
  const noun = (kinds['home-path'] ?? 0) === redactions ? 'path' : 'detail'
  const what =
    local === redactions
      ? `${redactions} ${redactions === 1 ? `local ${noun} was` : `local ${noun}s were`}`
      : local === 0
        ? `${redactions} ${redactions === 1 ? 'value that looked like a secret was' : 'values that looked like secrets were'}`
        : `${redactions} values that looked like secrets or local paths were`
  return `${what} replaced with markers (${list}).`
}

/**
 * The owner's one line about the earlier findings of the pull request: how many are fixed and how many are still open,
 * and the findings of this review the owner had dismissed (a blocker or a security finding is named as such).
 */
const sinceClause = (p: Pick<Plan, 'since' | 'merged'>): string => {
  if (p.since === undefined) return ''
  const counts = sinceCounts(p.since)
  const earlier =
    counts.fixed + counts.open === 0
      ? ''
      : `Since the last review: fixed ${counts.fixed}, still open ${counts.open}.`
  return [earlier, dismissedClause(p.since, p.merged === true)]
    .filter((part) => part !== '')
    .join(' ')
}

/**
 * What the owner is told of the findings they dismissed that this review met again: how many do not hold (any blocker or
 * security finding by name), and how many the dismissal no longer reaches because they are rated higher now or are
 * security findings now, which hold the approval. Of a merged pull request nothing holds, so nothing is said of it.
 */
function dismissedClause(since: Since, merged: boolean): string {
  const listed = since.dismissed ?? []
  const raised = listed.filter((entry) => entry.raised !== undefined)
  const reached = listed.filter((entry) => entry.raised === undefined)
  const total = reached.length + (since.moreDismissed ?? 0)
  return [reachedClause(reached, total, merged), raisedClause(raised, merged)]
    .filter((part) => part !== '')
    .join(' ')
}

function reachedClause(reached: readonly DismissedNote[], total: number, merged: boolean): string {
  if (total === 0) return ''
  const blockers = reached.filter((entry) => entry.severity === 'blocker').length
  const security = reached.filter((entry) => entry.security).length
  const named = [
    ...(blockers > 0 ? [blockers === 1 ? 'a blocker' : `${blockers} blockers`] : []),
    ...(security > 0
      ? [security === 1 ? 'a security finding' : `${security} security findings`]
      : []),
  ]
  return `${total === 1 ? 'A finding you dismissed is' : `${total} findings you dismissed are`} listed${named.length === 0 ? '' : `, including ${named.join(' and ')}`}${merged ? '' : `; ${total === 1 ? 'it does' : 'they do'} not hold the approval`}.`
}

function raisedClause(raised: readonly DismissedNote[], merged: boolean): string {
  if (raised.length === 0) return ''
  const higher = raised.filter((entry) => entry.raised === 'severity').length
  const security = raised.length - higher
  const one = raised.length === 1
  const how = [
    ...(higher > 0 ? [one ? 'rated higher now' : `${higher} rated higher now`] : []),
    ...(security > 0
      ? [one ? 'a security finding now' : `${security} now a security finding`]
      : []),
  ].join(' and ')
  return `You dismissed ${one ? 'a finding' : `${raised.length} findings`} earlier that this review met again ${one ? how : `(${how})`}; the dismissal does not reach ${one ? 'it' : 'them'}${merged ? '' : `, so ${one ? 'it holds' : 'they hold'} the approval`}.`
}

/** The sentence that says a finding the checks rated on both sides of the nit line was counted, not handed over. */
const splitClause = (p: Plan): string => {
  if (p.splitSeverity === undefined) return ''
  const count = p.splitCount ?? 1
  const counted = p.splitSeverity === 'minor' ? 'a minor' : `a ${p.splitSeverity}`
  return count === 1
    ? `The checks disagreed whether one finding blocks; it is counted as ${counted}.`
    : `The checks disagreed whether ${count} findings block; they are counted as ${p.splitSeverity === 'minor' ? 'minors' : `${p.splitSeverity}s`} at the highest of their severities.`
}

/** How many minor findings nobody answered "must this be fixed before merging?" for: they count as yes. */
const unansweredClause = (p: Plan): string => {
  const count = p.unanswered ?? 0
  if (count === 0) return ''
  return `${count} minor ${count === 1 ? 'finding' : 'findings'} got no answer on whether to fix before merging, so ${count === 1 ? 'it counts' : 'they count'} as fix first.`
}

/** The one line that tells the owner the change adds hidden characters to code; the review itself says where. */
export const HIDDEN_IN_CODE_NOTICE =
  'The change adds invisible characters to code: the review says where, and PRowlet never approves it.'

/** What the owner is told beside a review whose pull request's text matched the safety scan. */
export const SCAN_NOTICE =
  'The safety scan matched text in this pull request, so PRowlet does not approve it; the review says where.'

/** What the owner is told beside a review that may only comment. */
export const COMMENT_ONLY_NOTICES: Readonly<Record<CommentOnlyWhy, string>> = {
  removed:
    'You or your team were taken off the reviewers by hand, so PRowlet only comments until you are asked again.',
  unread:
    'PRowlet could not read whether you were taken off the reviewers by hand, so it only comments on this commit.',
}

/**
 * How many passes this review ran and the minutes they took, one after another; nothing when a pass has no time on
 * record. Passes taken from an earlier review ran nothing here and have no record.
 */
function runFigures(usage: PassUsage[] | undefined): { run?: { passes: number; minutes: number } } {
  let ms = 0
  for (const { usage: figures } of usage ?? []) {
    if (figures.durationMs === null) return {}
    ms += figures.durationMs
  }
  const passes = usage?.length ?? 0
  return passes === 0 ? {} : { run: { passes, minutes: Math.ceil(ms / 60_000) } }
}

/** True when the change adds hidden characters to code and the summary does not already say so. */
const needsHiddenNotice = (summary: string, p: Plan): boolean =>
  p.hidden !== null &&
  !summary.includes(NOT_APPROVED_SENTENCES.hidden_in_code) &&
  !summary.includes(NOT_REQUESTED_SUMMARIES.hidden_in_code) &&
  !summary.includes(HIDDEN_IN_CODE_NOTICE)

/** The summary with the hidden-character line after it, when it needs one. */
const withHiddenNotice = (summary: string, p: Plan): string =>
  needsHiddenNotice(summary, p) ? `${summary} ${HIDDEN_IN_CODE_NOTICE}` : summary

/** For a review left a draft for another reason: the summary with the hidden-character line and the scan's. */
const withHeldNotices = (summary: string, p: Plan): string =>
  [withHiddenNotice(summary, p), p.scanHold === undefined ? '' : SCAN_NOTICE]
    .filter((part) => part !== '')
    .join(' ')

/** The summary with the hidden-character line, the split sentence and the redaction clause after it, when the review had them. */
const withRedactionClause = (summary: string | undefined, p: Plan): string | undefined =>
  [
    summary ?? '',
    p.commentOnly === undefined ? '' : COMMENT_ONLY_NOTICES[p.commentOnly],
    needsHiddenNotice(summary ?? '', p) ? HIDDEN_IN_CODE_NOTICE : '',
    p.scanHold === undefined ? '' : SCAN_NOTICE,
    sinceClause(p),
    splitClause(p),
    unansweredClause(p),
    redactionClause(p.redactions, p.redactionKinds),
  ]
    .filter((part) => part !== '')
    .join(' ') || undefined

const needsYou = (
  reason: 'malformed_facts' | 'malformed_verdict',
  summary: string = NEEDS_YOU_SUMMARIES[reason],
): Extract<Decision, { kind: 'needs-you' }> => ({
  kind: 'needs-you',
  reason,
  summary,
  draftAllowed: false,
})

/** What the decision is made from: the publish step's input without what only writing needs. */
export type DecisionInput = Pick<
  PublishStepInput,
  | 'job'
  | 'panel'
  | 'diff'
  | 'pullText'
  | 'foldDuplicates'
  | 'earlierScan'
  | 'publish'
  | 'ownPulls'
  | 'approval'
  | 'state'
  | 'clock'
  | 'http'
  | 'sleep'
  | 'readState'
> & {
  requests?: Pick<RequestStepInput, 'enabled' | 'levels' | 'ownerSwitch' | 'live' | 'ids'>
}

/**
 * Whether this review would be approved, now or by the hold it would leave, asked of the very decision the step
 * publishes by. The panel asks it before an approval is possible on a light reading of the trace, so that it reads
 * again first; a state that could not be read counts as approvable, since the step reads it again.
 */
export async function wouldApprove(input: DecisionInput): Promise<boolean> {
  const { approval, publish: mode } = input
  // the owner's own pull request is never approved, so no second reading is paid for
  if (isOwnPull(input.job.author, input.state.login)) return false
  // nothing is read for a review that no setting lets approve
  if (mode !== 'post' || !approval.approve || !approval.ownerSwitch) return false
  if (!codeSwitch(approval.switchOverride)) return false
  if (input.job.commentOnly !== undefined) return false
  // The question is about this review once read deeply: what a light reading lost is what the reading is for.
  const read = { ...input, panel: { ...input.panel, deepTrace: 'done' as const } }
  const first = await plan(read)
  if (mayApprove(first, approval)) return !(await neverApproved(read, first))
  // The step takes PRowlet's own request back once nothing in the review asks for changes, and then decides again, so
  // the question is asked without that request too. Saying yes here only pays for a reading; the step still decides.
  const { requests } = input
  if (
    requests === undefined ||
    !requests.enabled ||
    ownRequestOf(input)?.stands !== true ||
    requestingOf(first).length > 0
  ) {
    return false
  }
  const without = await plan({ ...read, requests: { ...requests, live: () => null } })
  return mayApprove(without, approval) && !(await neverApproved(read, without))
}

/** The gates a request has that are the ledger's and the owner's switch's own; each throws what it cannot read. */
type RequestGates = Pick<RequestStepInput, 'ownerSwitchNow' | 'live' | 'stuck' | 'dismissedByOwner'>

/** Why the owner's switch bars a new request now; null when it does not. */
function switchBar(requests: RequestGates): NotRequestedWhy | null {
  try {
    return requests.ownerSwitchNow() ? null : 'owner_switch_off'
  } catch {
    return 'unreadable'
  }
}

/** Why PRowlet's own ledger bars a new request now; null when it does not. */
function ledgerBar(requests: RequestGates): NotRequestedWhy | null {
  try {
    if (requests.live() !== null) return 'request_standing'
    if (requests.stuck()) return 'request_refused_before'
    return requests.dismissedByOwner() ? 'owner_dismissed_request' : null
  } catch {
    return 'unreadable'
  }
}

/** What bars a new request whatever the review found: the owner's switch, the ledger, the owner's own review. */
const BARS = [
  'owner_switch_off',
  'request_refused_before',
  'owner_dismissed_request',
  'own_review',
] as const
type Bar = (typeof BARS)[number]
const isBar = (why: NotRequestedWhy): why is Bar => BARS.some((bar) => bar === why)

/** A decision that stands on a pull request that could not be read: it is read again, so it is not a no. */
const unreadFacts = (decision: Decision): boolean =>
  decision.kind === 'needs-you' &&
  (decision.reason === 'malformed_facts' || decision.summary === COMMITS_UNREAD_SUMMARY)

/** A gate that could not be read bars nothing here: a check paid for in vain is harmless, and the last look decides. */
const barred = (why: NotRequestedWhy | null): boolean => why !== null && why !== 'unreadable'

/** Every finding of the listed entries that ask for changes which asks by itself, with the level it has to keep. */
function askingFindings(input: DecisionInput, levels: RequestLevels): readonly AskingFinding[] {
  const verdict = panelVerdict(input.panel, {
    foldDuplicates: input.foldDuplicates,
    requestLevels: levels,
  })
  if (!verdict.ok) return []
  const byId = new Map(input.panel.blocking.map((finding) => [finding.id, finding]))
  const { folded, requesting } = verdict.findings
  const ids = (requesting ?? []).flatMap((id) => [
    id,
    ...(folded?.[id] ?? []).map((member) => member.id),
  ])
  return ids.flatMap((id) => {
    const finding = byId.get(id)
    if (finding === undefined || !asksForChanges(finding, levels)) return []
    const level = levels[kindOf(finding)]
    return level === 'never' ? [] : [{ id, level }]
  })
}

/** Why the second check kept a request from being made: the accepted risk, where that is all it held against any finding. */
function notAgreedSentence(input: DecisionInput, secondCheck: 'done' | 'failed'): string {
  if (secondCheck === 'failed') return SECOND_CHECK_UNFINISHED_SENTENCE
  const asking = input.requests === undefined ? [] : askingFindings(input, input.requests.levels)
  const byId = new Map(input.panel.blocking.map((finding) => [finding.id, finding]))
  return asking.length > 0 && asking.every(({ id }) => byId.get(id)?.secondAnswer === 'accepted')
    ? ACCEPTED_RISK_SENTENCE
    : SECOND_CHECK_REFUSED_SENTENCE
}

/**
 * For a pull request with a standing request: the findings that alone keep it, when a second check refusing them would
 * take it back. Empty when the take-back is decided without them, so that no pass is paid for.
 */
async function holdingAlone(
  input: DecisionInput & TakeBackReads,
  row: StoredChangeRequest,
): Promise<readonly AskingFinding[]> {
  if (input.requests === undefined) return []
  // a sentence that accepts the risk stops a new request only: such a finding holds a standing one (`holdsRequest`)
  const holding = input.panel.blocking.map(({ acceptedInText: _, ...finding }) => finding)
  const asking = askingFindings(
    { ...input, panel: { ...input.panel, blocking: holding } },
    input.requests.levels,
  )
  if (asking.length === 0) return []
  const ids = new Set(asking.map((one) => one.id))
  const panel = {
    ...input.panel,
    blocking: input.panel.blocking.map((finding) =>
      ids.has(finding.id) ? { ...finding, secondAnswer: 'refused' as const } : finding,
    ),
  }
  try {
    const p = await plan({ ...input, panel })
    if (p.own || !(goesOutOnItsFindings(p) || unreadFacts(p.decision))) return []
    return (await takeBackStanding({ ...input, panel }, row)) === null ? [] : asking
  } catch {
    return []
  }
}

/**
 * The findings the second check is to judge: those this review's request would rest on if every one passed it, or those
 * that alone keep a standing one. Empty when the pass would decide nothing, asked of the very decisions the step
 * publishes and takes back by.
 */
export async function wouldRequest(
  input: DecisionInput & TakeBackReads & { gates: RequestGates },
): Promise<readonly AskingFinding[]> {
  const { requests, gates, job, state } = input
  if (isOwnPull(job.author, state.login)) return []
  let row: StoredChangeRequest | null = null
  try {
    row = gates.live()
  } catch {
    // a ledger that cannot be read bars nothing
  }
  if (row !== null) return holdingAlone(input, row)
  if (job.commentOnly !== undefined) return []
  if (input.publish !== 'post' || requests?.enabled !== true || !requests.ownerSwitch) return []
  if (barred(switchBar(gates)) || barred(ledgerBar(gates))) return []
  const asking = askingFindings(input, requests.levels)
  if (asking.length === 0) return []
  const agreed = new Set(asking.map((one) => one.id))
  try {
    const p = await plan({
      ...input,
      panel: {
        ...input.panel,
        blocking: input.panel.blocking.map((finding) =>
          agreed.has(finding.id) ? { ...finding, confirmedTwice: true as const } : finding,
        ),
      },
      // what stands was asked of the gates above
      requests: { ...requests, live: () => null },
    })
    if (!unreadFacts(p.decision) && p.decision.kind !== 'request-changes') return []
    const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
    // the last look would hold the request for the owner's own review, so nothing is paid for it
    return (await ownWords(input, repo, false))?.why === 'own_review' ? [] : asking
  } catch {
    return asking
  }
}

/**
 * What only GitHub says and keeps a review of this commit from ever being an approval: a review of the owner's own
 * stands, or a review already there says the safety scan matched. A read that failed is not a yes.
 */
async function neverApproved(input: DecisionInput, p: Plan): Promise<boolean> {
  const { job, http } = input
  const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
  if ((await ownWords(input, repo, true))?.why === 'own_review') return true
  if (p.viewer === null) return false
  return (await findViewerReviews(http, repo, job.number, p.viewer, job.headSha)).scanHeld
}

/** Whether a plan approves, could once something lifts, or rests on a fact that could not be read. */
function mayApprove(p: Plan, settings: DecisionInput['approval']): boolean {
  const { decision, verdict } = p
  if (decision.kind === 'approve') return true
  // The step reads the pull request and its commits again: a read that failed here is not a no.
  if (decision.kind === 'needs-you') return unreadFacts(decision)
  if (decision.kind !== 'comment') return false
  // A rule PRowlet cannot judge on the base branch: no approval can come of this review, so no second reading is paid for.
  if (p.state?.mergeGates === true) return false
  // A PASS with minor questions carries a reason only when running checks stop it, so an unread state is looked for on
  // the plan.
  if (p.state === null && verdict !== undefined && approvesWithMinors(verdict, settings))
    return true
  const why = decision.notApproved
  return why !== undefined && (liftsByItself(why) || why === 'unreadable')
}

/** The readings of the panel whose answer was not read whole, for the folded part of the review. */
function unreadOf(panel: PanelResult): { unreadAnswers?: UnreadAnswer[] } {
  const unread = unreadAnswers(panel.lenses)
  return unread.length === 0 ? {} : { unreadAnswers: unread }
}

/** What holds the approval of findings the decision gave no reason for; it only words the review and the notice. */
function heldByOf(
  decision: Decision,
  policyInput: PolicyInput,
  approvalEnabled: boolean,
): { heldBy?: NotApprovedWhy } {
  if (decision.kind !== 'comment' || decision.reason !== 'findings') return {}
  if (decision.notApproved !== undefined) return {}
  const gate = approvalWhy(policyInput, approvalEnabled)
  // the state notes say the state themselves, so what the verdict holds on is named beside them
  const why = gate === null || gate === 'state' ? (heldByVerdict(policyInput) ?? gate) : gate
  return why === null ? {} : { heldBy: why }
}

type Plan = {
  decision: Decision
  /** The pull request is the owner's own, by the queued job's author or by the one GitHub gives now. */
  own: boolean
  /** The safety scan could not read all of the text, or met what it cannot place; only kept for the owner's own. */
  scanUnread?: true
  /** The head was not the commit reviewed, on a pull request still open. */
  headMoved?: true
  findings: PublishFindings
  /** The lenses that ran and the files the review did not open: the footer says both. */
  lensesRan: readonly string[]
  unfinishedLists?: number
  /** The kinds of the risk-listed files changed: why the scrutiny pass ran. Absent with no verdict. */
  riskKinds?: readonly FileKind[]
  notOpened: readonly string[]
  /** How a big pull request was read; absent for an ordinary one. */
  howRead?: HowRead
  /** Deleted files and exempt binary files, named as such in the footer. */
  deleted: readonly string[]
  binary: readonly string[]
  /** Files only the reading pass opened, named as such in the footer. */
  openedOnly?: readonly string[]
  /** Set when the request reached the owner only through a team. */
  team: { slug: string | null } | undefined
  /** The kind of sensitive file the change touches, or null: it is never approved, and no approval hold is made for it. */
  sensitiveKind: SensitiveKind | null
  /** Where the change adds hidden characters to code; such a change is never approved. Null when it adds none. */
  hidden: HiddenInCode | null
  /** Set when the review may only comment (`ReviewJob.commentOnly`): no approval, no request and no held approval. */
  commentOnly?: CommentOnlyWhy
  /** The checks disagreed whether one finding blocks and it was counted at this severity: the owner's notice says so once. */
  splitSeverity?: 'minor' | 'major' | 'blocker'
  /** How many findings were split; with `splitSeverity`. */
  splitCount?: number
  /** A request was not made only because the pull request's text names the risk as accepted: the owner is told. */
  /** The entries that would ask for changes but for the text that accepts their risk, where a request would be made. */
  unasked?: readonly string[]
  /** A request would be made, were it agreed, and no second check ran: the ledger or the switch may be why. */
  unchecked?: true
  /** What the ledger or the switch said, where that is why no check ran and no request is made. */
  barred?: Bar
  /** The sentence for a request that would be made but for the second check, which did not agree or did not finish. */
  unagreed?: string
  /**
   * The last look would have let that request through, so one thing alone kept it from being made (the accepted
   * risk, or the second check): the sentence that says which.
   */
  notAsked?: string
  /** Under `balanced`, the minors nobody answered "must this be fixed before merging?" for: the owner is told. */
  unanswered?: number
  /** How the findings of earlier reviews stand now; the body lists them and the owner's notice says the counts. Absent when there were none. */
  since?: Since
  /** How many values the review's text had replaced with markers, and the same by kind (the owner is told; the decision never reads it). */
  redactions: number
  redactionKinds: RedactionKinds
  /** The pull request was merged when the step first read it. */
  merged?: boolean
  /** The review's verdict, which a hold that waits for running checks keeps to decide the minors rule again. */
  verdict?: ReviewVerdict
  /** The first approval gate that does not hold, for a Comment that lists findings and was given no reason. */
  heldBy?: NotApprovedWhy
  /** The base repository's id, null when the pull request could not be read. */
  repositoryId: string | null
  viewer: string | null
  /** The pull request's state at the reviewed head, read once for the decision; undefined when the decision did not need it. */
  state?: PrState | null
  /** Where the pre-trust scan hit, when it matched or is what stopped the review. */
  scan?: ScanStops
  /** Set when the scan matched: the review says so and is never an approval or a request. Null places: an earlier review of the commit says where. */
  scanHold?: { places: ScanStops | null }
}

const total = (f: PublishFindings): number =>
  f.blocking.length + f.questions.length + f.dropped.length + f.nits.length

/** Findings by severity, and the ones the verifier could not disprove as questions; a finding the verifier dropped is left out of every kind of review, the same count the page shows. */
function countsOf(f: PublishFindings): FindingCounts {
  return {
    ...countFindings([...f.blocking, ...f.nits]),
    ...(f.questions.length > 0 ? { question: f.questions.length } : {}),
  }
}

/** Whether a decision would write a review: a Comment always, a draft decision, or a needs-you that allows one, with something to say. */
function wouldWrite(decision: Decision, findings: PublishFindings): boolean {
  if (
    decision.kind === 'comment' ||
    decision.kind === 'approve' ||
    decision.kind === 'request-changes'
  ) {
    return true
  }
  // Hidden characters in the change are told in a draft even when the review found nothing.
  if (decision.kind === 'draft' && decision.reason === 'hidden_in_code') return true
  if (decision.kind === 'draft' && decision.reason === 'scan_signal') return true
  if (total(findings) === 0) return false
  return decision.kind === 'draft' || (decision.kind === 'needs-you' && decision.draftAllowed)
}

const NO_FINDINGS: PublishFindings = { blocking: [], questions: [], dropped: [], nits: [] }

async function plan(input: DecisionInput): Promise<Plan> {
  const { job, panel, state, http } = input
  const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
  const ownJob = isOwnPull(job.author, state.login)
  // A finding counts for a request only where the repository's own entry asks for them and posts (the policy reads both
  // again); everywhere else the verdict carries no request at all.
  const asking = !ownJob && input.requests?.enabled === true && input.publish === 'post'
  const verdict = panelVerdict(panel, {
    foldDuplicates: input.foldDuplicates,
    ...(asking && input.requests !== undefined ? { requestLevels: input.requests.levels } : {}),
  })
  if (!verdict.ok) {
    return {
      own: ownJob,
      decision: needsYou('malformed_verdict'),
      findings: NO_FINDINGS,
      lensesRan: [],
      notOpened: [],
      deleted: [],
      binary: [],
      team: undefined,
      redactions: 0,
      redactionKinds: {},
      repositoryId: null,
      viewer: null,
      sensitiveKind: null,
      hidden: null,
    }
  }
  const read = await readPullDetails(http, repo, job.number, input.sleep)
  if (!read.ok) {
    return {
      own: ownJob,
      decision: needsYou(
        'malformed_facts',
        read.reason === 'access' ? ACCESS_SUMMARY : NEEDS_YOU_SUMMARIES.malformed_facts,
      ),
      findings: verdict.findings,
      lensesRan: verdict.verdict.lensesRan,
      ...(verdict.verdict.unfinishedLists === undefined
        ? {}
        : { unfinishedLists: verdict.verdict.unfinishedLists }),
      riskKinds: riskFiles(verdict.verdict.riskFiles).map((file) => file.kind),
      notOpened: verdict.notRead,
      deleted: verdict.deleted,
      binary: verdict.binary,
      team: undefined,
      ...(verdict.since === null ? {} : { since: verdict.since }),
      redactions: verdict.verdict.redactions,
      redactionKinds: verdict.verdict.redactionKinds ?? {},
      repositoryId: null,
      viewer: null,
      sensitiveKind: null,
      hidden: null,
    }
  }
  const details = read.details
  const own = ownJob || isOwnPull(details.pull.author.login, state.login)
  const listed = await readCommitMessages(http, repo, job.number, details.commitCount, input.sleep)
  // GitHub lists at most 250 commits. For a longer pull request the review read every message from its
  // clone at the commit it reviewed (the head is checked below), so that list stands in for the endpoint's.
  const fromClone =
    !listed.complete &&
    input.pullText !== undefined &&
    details.commitCount !== null &&
    details.commitCount > GITHUB_COMMIT_LIST_MAX &&
    input.pullText.commitMessages.length === details.commitCount
  const commits: CommitRead = fromClone
    ? { messages: [...(input.pullText?.commitMessages ?? [])], complete: true }
    : listed
  const fresh = scanPreTrust({
    title: details.rawTitle,
    body: details.rawBody,
    commitMessages: commits.messages,
    diff: input.diff,
    // A big pull request's diff is past no limit: the scan reads all of it.
    ...(input.panel.big === undefined ? {} : { inSlices: true }),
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
      : {
          hit: fresh.hit || earlier.hit,
          signals: [...fresh.signals, ...earlier.signals],
          ...(fresh.hidden === undefined ? {} : { hidden: fresh.hidden }),
        }
  // A commit list that could not be read in full is not a clean one.
  const preTrust: PreTrustResult = commits.complete
    ? scan
    : {
        hit: true,
        signals: [...scan.signals, { source: 'commit', kind: 'limit', code: 'scan-truncated' }],
        ...(scan.hidden === undefined ? {} : { hidden: scan.hidden }),
      }
  const association = details.approval.authorAssociation
  const facts: PolicyFacts = {
    authorLogin: details.pull.author.login,
    viewerLogin: state.login,
    authorAssociation: association === 'unknown' ? null : association,
    authorIsBot: details.pull.author.isBot,
    fork: details.approval.fork,
    requestedOnlyViaTeam: job.via === 'team',
    teamsListable: state.teamIds !== null,
    repositoryId: details.approval.baseRepositoryId,
  }
  // The state is read for the decision only where an approval is possible; the same read serves the body's notes.
  const wantsApproval = !own && input.publish === 'post' && input.approval.approve
  // A ledger that cannot be read counts as a request standing: an approval waits rather than go over it.
  const ownRequest = ownRequestOf(input)
  const prState = wantsApproval ? await readStateOf(input, repo) : undefined
  const policyInput: PolicyInput = {
    verdict: verdict.verdict,
    // A merged pull request is done: what was read is what is decided on, and the Comment says of any later commit.
    currentHead: details.pull.merged ? job.headSha : details.pull.headSha,
    facts,
    optIn: { approve: input.approval.approve, repositoryId: input.approval.repositoryPin },
    labels: [...details.pull.labels],
    paused: state.paused,
    files: changedFilesOf(input.diff),
    preTrust,
    publish: input.publish,
    ...(input.ownPulls === undefined ? {} : { ownPullRequests: input.ownPulls }),
    changes: {
      enabled: asking,
      ownerSwitch: input.requests?.ownerSwitch === true,
      // a row that is still being written may be live: nothing is requested and nothing is claimed
      standing:
        ownRequest === null || ownRequest.state === 'writing'
          ? 'unknown'
          : ownRequest.stands
            ? 'stands'
            : 'none',
    },
    approval: {
      state: prState ?? null,
      acceptStaleApproval: input.approval.acceptStaleApproval,
      holdForOthers: input.approval.holdForOthers,
      ownerSwitch: input.approval.ownerSwitch,
      ownRequestStands: ownRequest === null || ownRequest.stands,
      ownRequestIds: ownRequest?.ids ?? [],
      reviewedBaseRef: job.baseRef,
      ...(input.approval.requireFullRead === undefined
        ? {}
        : { requireFullRead: input.approval.requireFullRead }),
      ...(input.approval.loweredHoldsApproval === undefined
        ? {}
        : { loweredHoldsApproval: input.approval.loweredHoldsApproval }),
      ...(input.approval.noteAsideHoldsApproval === undefined
        ? {}
        : { noteAsideHoldsApproval: input.approval.noteAsideHoldsApproval }),
      ...(input.approval.refutedHoldsApproval === undefined
        ? {}
        : { refutedHoldsApproval: input.approval.refutedHoldsApproval }),
      ...(input.approval.approvalMode === undefined
        ? {}
        : { approvalMode: input.approval.approvalMode }),
      ...(input.approval.sensitiveFiles === undefined
        ? {}
        : { sensitiveFiles: input.approval.sensitiveFiles }),
      ...(input.approval.unusualFiles === undefined
        ? {}
        : { unusualFiles: input.approval.unusualFiles }),
    },
  }
  // Where no second reading ran because of such a rule, the rule is still what the review is told: the reason is decided
  // without the light reading. The verdict keeps it, so no hold is left (see `posted`) and nothing approves this commit.
  const ruled =
    prState?.mergeGates === true &&
    job.commentOnly === undefined &&
    verdict.verdict.unfinishedRead !== true
  const decided = decideWithSwitch(
    ruled ? { ...policyInput, verdict: { ...verdict.verdict, lightRead: false } } : policyInput,
    codeSwitch(input.approval.switchOverride),
  )
  // When only the commit list was unreadable, the hidden-characters sentence would misstate why.
  const decision: Decision =
    decided.kind === 'needs-you' &&
    decided.reason === 'pretrust_hit' &&
    !commits.complete &&
    !scan.hit &&
    scan.signals.length === 0
      ? { ...decided, summary: COMMITS_UNREAD_SUMMARY }
      : decided
  /** Whether the same decision with that many asking entries is a request for changes. */
  const wouldRequest = (requesting: number): boolean =>
    decideWithSwitch(
      { ...policyInput, verdict: { ...verdict.verdict, requesting, requestable: requesting } },
      codeSwitch(input.approval.switchOverride),
    ).kind === 'request-changes'
  // a request rests on the entries both checks agreed on; everything else reads the entries that ask on one
  const requestable = decision.kind === 'request-changes' ? (verdict.requestable ?? []) : null
  const found =
    requestable === null ? verdict.findings : { ...verdict.findings, requesting: requestable }
  const matched = scanVerdict(preTrust) === 'matched'
  // the commit stays held when an earlier review of it matched, whatever its text reads now
  const before = matched ? null : (input.earlierScan?.() ?? null)
  const places =
    matched || (decision.kind === 'needs-you' && decision.reason === 'pretrust_hit')
      ? locateSignals(input.diff, preTrust.signals, commits.shas)
      : before
  const settled = before === null ? decision : heldByScan(decision, verdict.verdict)
  return {
    own,
    ...(own && scanVerdict(preTrust) === 'unread' ? { scanUnread: true as const } : {}),
    // no second reading is paid for a review that may only comment, and that is then what is said of it
    ...(details.pull.merged ? { merged: true } : {}),
    ...heldByOf(settled, policyInput, codeSwitch(input.approval.switchOverride)),
    ...(details.pull.merged || details.pull.headSha === job.headSha
      ? {}
      : { headMoved: true as const }),
    decision:
      job.commentOnly !== undefined &&
      settled.kind === 'comment' &&
      settled.notApproved === 'not_reread'
        ? { ...settled, notApproved: 'taken_off' as const }
        : settled,
    findings: approvalModeOf(input.approval) === 'strict' ? allToFixFirst(found) : found,
    lensesRan: verdict.verdict.lensesRan,
    ...(verdict.verdict.unfinishedLists === undefined
      ? {}
      : { unfinishedLists: verdict.verdict.unfinishedLists }),
    riskKinds: riskFiles(verdict.verdict.riskFiles).map((file) => file.kind),
    notOpened: verdict.notRead,
    deleted: verdict.deleted,
    binary: verdict.binary,
    openedOnly: verdict.openedNotReviewed,
    ...(input.panel.big === undefined ? {} : { howRead: input.panel.big }),
    team:
      job.via === 'team' ? { slug: teamSlugOf(details.requestedTeams, state.teamIds) } : undefined,
    verdict: verdict.verdict,
    redactions: verdict.verdict.redactions,
    redactionKinds: verdict.verdict.redactionKinds ?? {},
    repositoryId: details.approval.baseRepositoryId,
    viewer: state.login,
    sensitiveKind: firstSensitiveKind(policyInput.files),
    hidden: preTrust.hidden ?? null,
    // being taken off the reviewers says nothing about the owner's own pull request
    ...(own || job.commentOnly === undefined ? {} : { commentOnly: job.commentOnly }),
    ...(places === null ? {} : { scan: places }),
    ...(matched || before !== null ? { scanHold: { places } } : {}),
    ...(verdict.splitSeverity === null
      ? {}
      : { splitSeverity: verdict.splitSeverity, splitCount: verdict.splitCount }),
    ...(verdict.unasked !== undefined && wouldRequest(verdict.unasked.length)
      ? { unasked: verdict.unasked }
      : {}),
    ...(requestable === null &&
    (verdict.verdict.requestable ?? 0) === 0 &&
    (verdict.verdict.requesting ?? 0) > 0 &&
    wouldRequest(verdict.verdict.requesting ?? 0)
      ? input.panel.secondCheck === undefined
        ? { unchecked: true as const }
        : { unagreed: notAgreedSentence(input, input.panel.secondCheck) }
      : {}),
    ...((input.approval.approvalMode ?? 'balanced') === 'balanced'
      ? { unanswered: verdict.verdict.minorsUnanswered ?? 0 }
      : {}),
    ...(verdict.since === null ? {} : { since: verdict.since }),
    ...(prState === undefined ? {} : { state: prState }),
  }
}

/** The pull request's state as the reader gives it, or null when it could not be read. */
async function readStateOf(input: DecisionInput, repo: string): Promise<PrState | null> {
  try {
    return await input.readState(repo, input.job.number)
  } catch {
    return null
  }
}

/** The slug of the first requested team the owner is on; null when none matches or it has no plain name. */
function teamSlugOf(
  requested: readonly RequestedTeam[],
  mine: readonly number[] | null,
): string | null {
  const team = requested.find((t) => mine !== null && mine.includes(t.id))
  return team?.slug ?? null
}

/** Under a mode that approves nothing above a nit, every standing finding and question is one to fix before merging. */
function allToFixFirst(findings: PublishFindings): PublishFindings {
  const fixFirst = [...findings.blocking, ...findings.questions].map((entry) => entry.id)
  return fixFirst.length === 0 ? findings : { ...findings, fixFirst, noneCanFollow: true }
}

/** What a dry run records for a merged pull request: the Comment that says so, or nothing where a draft would be. */
function dryMerged(input: PublishStepInput, p: Plan): PublishStepResult {
  const { decision, findings } = p
  const { notified, now } = input
  const done = { events: [], reviewId: null }
  const counts = countsOf(findings)
  if (
    decision.kind === 'comment' ||
    decision.kind === 'approve' ||
    decision.kind === 'request-changes'
  ) {
    return {
      ...done,
      notification: {
        ...dryPostedNotification(notified, counts, now),
        summary: `${MERGED_SUMMARY}: a Comment review would be posted.`,
      },
      note: `would post comments saying it was merged meanwhile; ${whyWords(decision)}`,
    }
  }
  const why = decision.kind === 'needs-you' ? ` ${decision.summary}` : ''
  return {
    ...done,
    notification: mergedNeedsNobody(p)
      ? mergedNothingFound(input, p, 'would be made', true)
      : needsYouNotification(
          notified,
          wholeWords(`${MERGED_SUMMARY}, so no draft would be made.${why}`),
          now,
          true,
        ),
    note: `would write nothing; the pull request was merged meanwhile, so no draft is made; ${whyWords(decision)}`,
  }
}

function dryEffect(input: PublishStepInput, p: Plan): PublishStepResult {
  const { decision, findings } = p
  const { notified, now } = input
  const done = { events: [], reviewId: null }
  if (p.own && !postsOwn(input, p)) return ownUnposted(input, p, true)
  if (p.merged === true && decision.kind !== 'silent') return dryMerged(input, p)
  switch (decision.kind) {
    case 'silent':
      return decision.noFindingsDue
        ? {
            ...done,
            notification: nothingToTell(input, true),
            note: `would tell you there were no findings; ${whyWords(decision)}`,
          }
        : { ...done, note: `would post nothing; ${whyWords(decision)}` }
    case 'approve':
      return {
        ...done,
        notification: dryApprovedNotification(notified, countsOf(findings), now),
        note: `would approve; ${whyWords(decision)}`,
      }
    case 'comment':
      return {
        ...done,
        notification: dryPostedNotification(notified, countsOf(findings), now),
        note: `would post comments; ${whyWords(decision)}`,
      }
    case 'request-changes':
      return {
        ...done,
        notification: {
          ...dryPostedNotification(notified, countsOf(findings), now),
          summary: requestSummary(p),
        },
        note: `would request changes; ${whyWords(decision)}`,
      }
    case 'draft':
    case 'needs-you': {
      const drafts = wouldWrite(decision, findings)
      if (decision.kind === 'draft') {
        return {
          ...done,
          notification: dryDraftNotification(notified, countsOf(findings), now),
          note: `would leave a private draft; ${whyWords(decision)}`,
        }
      }
      return {
        ...done,
        notification: needsYouNotification(notified, decision.summary, now, true),
        note: drafts
          ? `would leave a private draft and tell you it needs you; ${whyWords(decision)}`
          : `would tell you it needs you, with no draft; ${whyWords(decision)}`,
      }
    }
  }
}

/** The outcome row for the review, when the repository id is known (without it the row would be refused). */
function outcomeFor(
  input: PublishStepInput,
  p: Plan,
  kind: NewOutcome['kind'],
  reviewId: number | null,
  flags: {
    holdsApproval?: true
    heldUnread?: true
    heldMinors?: HeldMinors
    unconfirmedApproval?: true
  } = {},
): { outcome?: NewOutcome } {
  return p.repositoryId === null
    ? {}
    : {
        outcome: {
          kind,
          reviewId,
          postedHead: input.job.headSha,
          repositoryId: p.repositoryId,
          ...flags,
        },
      }
}

/** What the owner is told first of a review whose pull request was merged while it was read. */
export { MERGED_SUMMARY, OWN_FIX_FIRST_PREFIX, OWN_NOTHING_POSTED_NOTICE, OWN_NOT_POSTED_PREFIX }

/** The warnings of an open pull request's review in words for a merged one: nothing approves it, so none speaks of that. */
export const MERGED_NOTICES = {
  scanPosted:
    'The safety scan matched text in this pull request: the review says where, and a person should look.',
  scan: 'The safety scan matched text in this pull request, so a person should look.',
  hiddenPosted:
    'The change adds invisible characters to code: the review says where, and a person should look.',
  hidden: 'The change adds invisible characters to code, so a person should look.',
} as const

/** A merged notice cut to what a row keeps, between words. */
function wholeWords(summary: string, max = MAX_SUMMARY_CHARS): string {
  if (summary.length <= max) return summary
  const cut = summary.slice(0, max)
  return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:.]$/, '')}\u2026`
}

/** `before`, then `last`: where both do not fit, `before` is what is cut. */
function endingWith(before: string, last: string): string {
  if (before === '') return wholeWords(last)
  // the space between them and the mark of the cut
  const room = MAX_SUMMARY_CHARS - last.length - 2
  const fits = before.length + 1 + last.length <= MAX_SUMMARY_CHARS
  return `${fits ? before : wholeWords(before, room)} ${last}`
}

/** A notice of a merged pull request says that first, whatever it goes on to say. */
const mergedFirst = (summary: string, p: Plan): string =>
  p.merged !== true || summary.startsWith(MERGED_SUMMARY)
    ? summary
    : wholeWords(`${MERGED_SUMMARY}. ${summary}`)

/** Whether a review holds something only a person can judge: a scan match, hidden characters or replaced secrets. */
const warns = (p: Plan): boolean =>
  p.scanHold !== undefined || p.hidden !== null || p.redactions > 0

/**
 * Everything an open pull request's owner would be told beside this review, for a merged one: what looked like secrets
 * and the warnings first, so a long line loses its end and not those.
 */
function mergedClauses(p: Plan, posted: boolean): string[] {
  return [
    redactionClause(p.redactions, p.redactionKinds),
    p.scanHold === undefined ? '' : MERGED_NOTICES[posted ? 'scanPosted' : 'scan'],
    p.hidden === null ? '' : MERGED_NOTICES[posted ? 'hiddenPosted' : 'hidden'],
    p.commentOnly === undefined ? '' : COMMENT_ONLY_NOTICES[p.commentOnly],
    splitClause(p),
    sinceClause(p),
  ]
}

/** A Comment on a merged pull request: nothing is left to hold, so no approval hold and nothing to wait for. */
function postedMerged(input: PublishStepInput, p: Plan, reviewId: number): PublishStepResult {
  const fix = p.own ? ownMatters(p).filter(saysFixFirst) : []
  const said = [
    `${MERGED_SUMMARY}: a Comment review was posted.`,
    ...fix,
    ...mergedClauses(p, true),
  ]
  return {
    notification: reviewNotification(input, reviewId, {
      kind: 'posted',
      counts: countsOf(p.findings),
      summary: wholeWords(said.filter((part) => part !== '').join(' ')),
    }),
    ...outcomeFor(input, p, 'posted', reviewId),
    note: 'comments posted; the pull request was merged while it was read',
    events: [],
    reviewId,
  }
}

/** A merged pull request's review that leaves the owner nothing to do: at most nits, no warning, no reason to look. */
const mergedNeedsNobody = (p: Plan): boolean =>
  p.findings.blocking.length + p.findings.questions.length === 0 &&
  p.decision.kind !== 'needs-you' &&
  !warns(p)

/** What a notice that would read "no findings" says when some could not be read; null when all were. */
function notReadSaid(panel: PanelResult): string | null {
  const unread = unreadAnswers(panel.lenses)
  if (unread.length === 0) return null
  const lost = unread.reduce((total, { count }) => total + (count ?? 0), 0)
  if (lost === 0) return "A reading's answer could not be used."
  return `${lost} ${lost === 1 ? 'finding' : 'findings'} could not be read.`
}

/** The notice for a review with nothing to tell, which never hides that something was not read. */
function nothingToTell(input: PublishStepInput, dry: boolean): NewNotification {
  const summary = notReadSaid(input.panel)
  return {
    ...noFindingsNotification(input.notified, input.now, dry),
    ...(summary === null ? {} : { summary }),
  }
}

/** Such a review is told once, with its nits counted, and does not wait for the owner. */
const mergedNothingFound = (
  input: PublishStepInput,
  p: Plan,
  made: 'was made' | 'would be made',
  dry: boolean,
): NewNotification => ({
  ...noFindingsNotification(input.notified, input.now, dry),
  counts: countsOf({ ...p.findings, dropped: [] }),
  summary: [
    `${MERGED_SUMMARY}, so no draft ${made}. It found nothing above a nit.`,
    notReadSaid(input.panel),
  ]
    .filter((part) => part !== null)
    .join(' '),
})

/** A merged pull request gets no draft: the owner is told how many findings it had; a refuted one is not counted. */
function mergedNotPosted(input: PublishStepInput, p: Plan): PublishStepResult {
  const note = 'nothing posted; the pull request was merged meanwhile, so no draft was made'
  if (mergedNeedsNobody(p)) {
    return { ...quiet(note), notification: mergedNothingFound(input, p, 'was made', false) }
  }
  const found: PublishFindings = { ...p.findings, dropped: [] }
  const where =
    found.blocking.length + found.questions.length === 0
      ? ''
      : '; `prowlet findings` shows those above a nit'
  const said = [
    `${MERGED_SUMMARY}, so no draft was made.`,
    `The review found ${countLine(found)}${where}.`,
    ...mergedClauses(p, false),
    // why it needed the owner goes last: it is what a long line may lose
    p.decision.kind === 'needs-you' ? p.decision.summary : '',
  ]
  return notice(input, p, wholeWords(said.filter((part) => part !== '').join(' ')), note)
}

/** Whether this review of the owner's own pull request goes to GitHub. */
const postsOwn = (input: PublishStepInput, p: Plan): boolean =>
  input.ownPulls === 'post' && p.decision.kind === 'comment' && p.viewer !== null

export const OWN_SCAN_NOTICE = 'The safety scan found a match in this pull request.'
export const OWN_UNREAD_NOTICE = 'PRowlet could not check this pull request in full.'
export const OWN_HIDDEN_NOTICE = 'The change adds invisible characters to code.'
export const OWN_STEERED_NOTICE =
  'The review tried a tool call it was not allowed, which can mean the pull request steered it.'
export const OWN_REDACTED_PREFIX = 'Redacted in the review: '

/** How many fixes and questions come before the merge, counted apart; nothing when there are none. */
function ownFirst(p: Plan): string {
  const first = new Set(p.findings.fixFirst ?? [])
  const asked = p.findings.questions.filter((question) => first.has(question.id)).length
  const fixes = first.size - asked
  if (first.size === 0) return ''
  const merged = p.merged === true
  const prefix =
    fixes > 0
      ? merged
        ? OWN_FIX_FIRST_MERGED_PREFIX
        : OWN_FIX_FIRST_PREFIX
      : merged
        ? OWN_ASK_FIRST_MERGED_PREFIX
        : OWN_ASK_FIRST_PREFIX
  return `${prefix}${fixesAndQuestions(fixes, asked, String)}.`
}

/**
 * What the owner has to hear about their own pull request: findings to fix before merging, and what the safety rules
 * met. A review that could not cover the change counts too, so that silence never reads as clean.
 */
function ownMatters(p: Plan): string[] {
  const { verdict } = p
  const steered = verdict?.reasons.includes(FORBIDDEN_TOOL_REASON) === true
  const unfinished =
    verdict === undefined ||
    p.scanUnread === true ||
    verdict.gate === 'STOP' ||
    verdict.tooBig ||
    (!steered && verdict.reasons.length > 0)
  return [
    ownFirst(p),
    p.scanHold === undefined ? '' : OWN_SCAN_NOTICE,
    p.hidden === null ? '' : OWN_HIDDEN_NOTICE,
    steered ? OWN_STEERED_NOTICE : '',
    unfinished ? OWN_UNREAD_NOTICE : '',
    p.redactions > 0 ? OWN_REDACTED_PREFIX + redactionClause(p.redactions, p.redactionKinds) : '',
  ].filter((part) => part !== '')
}

/**
 * Nothing was written on the owner's own pull request. The review is kept as the record; the row lets a later push be
 * followed up. A notice goes out only when there is something to say.
 */
function ownNotice(
  input: PublishStepInput,
  p: Plan,
  said: readonly string[],
  note: string,
  dry: boolean,
): PublishStepResult {
  const summary = mergedFirst(said.join(' '), p)
  return {
    ...(said.length === 0
      ? {}
      : {
          notification: needsYouNotification(input.notified, wholeWords(summary), input.now, dry),
        }),
    ...(dry ? {} : outcomeFor(input, p, 'needs_you', null)),
    note,
    events: [],
    reviewId: null,
  }
}

/** A review of the owner's own pull request that is not to be posted: kept private, or nothing GitHub would be sent. */
function ownUnposted(input: PublishStepInput, p: Plan, dry: boolean): PublishStepResult {
  const matters = ownMatters(p)
  const did = dry ? 'would post nothing' : 'nothing posted'
  // under "post" the owner expects a Comment, so its absence is told, with why. A head that moves between this and the
  // write is left to the review of the new commit and to the history
  if (input.ownPulls !== 'post') {
    return ownNotice(input, p, matters, `${did}; it is your own pull request`, dry)
  }
  const { said, why } = ownWhyNot(input, p)
  const note = `${did}; it is your own pull request${why === '' ? '' : ` and ${why}`}`
  return ownNotice(input, p, [...said, ...matters], note, dry)
}

/** Why no Comment went to the owner's own pull request under "post": the notice's words and the history's. */
function ownWhyNot(input: PublishStepInput, p: Plan): { said: string[]; why: string } {
  const notPosted = (why: string): string => `${OWN_NOT_POSTED_PREFIX}${why}.`
  const { decision } = p
  if (decision.kind === 'needs-you') {
    if (decision.reason === 'head_moved') {
      const why = OWN_NOT_POSTED_WHY.head_moved
      return { said: [notPosted(why)], why }
    }
    return {
      said: [
        OWN_SAID_BY_WARNINGS.has(decision.reason)
          ? OWN_NOTHING_POSTED_NOTICE
          : ownHeldNotice(decision.reason),
      ],
      why: DECISION_WORDS[decision.reason],
    }
  }
  if (decision.kind !== 'silent') return { said: [OWN_NOTHING_POSTED_NOTICE], why: '' }
  // what is silent here would have been a draft: a paused PRowlet posts nothing, and a review with nothing above a nit
  if (input.state.paused) {
    return { said: [notPosted(OWN_NOT_POSTED_WHY.paused)], why: NOT_POSTED_WORDS.paused }
  }
  const why = OWN_NOT_POSTED_WHY.nothing_to_post
  return { said: [notPosted(why)], why }
}

/** A needs-you notice with no review to point at, and its outcome row when the repository id is known. */
function notice(
  input: PublishStepInput,
  p: Plan,
  summary: string,
  note: string,
  events: string[] = [],
  recordOutcome = true,
  flags: { unconfirmedApproval?: true } = {},
): PublishStepResult {
  return {
    notification: needsYouNotification(input.notified, mergedFirst(summary, p), input.now, false),
    ...(recordOutcome ? outcomeFor(input, p, 'needs_you', null, flags) : {}),
    note,
    events,
    reviewId: null,
  }
}

/** Nothing was written and nothing needs saying beyond the sentence. */
const quiet = (note: string): PublishStepResult => ({ note, events: [], reviewId: null })

/** The notification for a review that exists on GitHub; a review id that is not plain digits gives the unexpected notice instead. */
function reviewNotification(
  input: PublishStepInput,
  reviewId: number,
  event: Pick<PublisherEvent, 'kind' | 'counts' | 'summary'>,
): NewNotification {
  const id = String(reviewId)
  return /^[0-9]{1,15}$/.test(id)
    ? publisherNotification({ ...event, job: input.notified, reviewId: id, dry: false }, input.now)
    : needsYouNotification(input.notified, UNEXPECTED_SUMMARY, input.now, false)
}

/** A pending review exists for this job: record it, and tell the owner in the decision's own terms. */
function recorded(
  input: PublishStepInput,
  p: Plan,
  reviewId: number,
  note: string,
  why?: NotPostedWhy,
): PublishStepResult {
  const { decision } = p
  const counts = countsOf(p.findings)
  // A Comment that ends as a draft was not posted, and the owner is told why: the last look refused it
  // (`why`), or a draft of the same head was already pending.
  const summary =
    decision.kind === 'needs-you'
      ? decision.summary
      : decision.kind === 'comment' || decision.kind === 'approve'
        ? why === undefined
          ? ADOPTED_DRAFT_SUMMARY
          : NOT_POSTED_SUMMARIES[why]
        : undefined
  const heldForOwner = summary !== undefined
  const told = heldForOwner ? withHeldNotices(summary, p) : withRedactionClause(undefined, p)
  return {
    notification: reviewNotification(input, reviewId, {
      kind: heldForOwner ? 'needs_you' : 'draft_ready',
      counts,
      ...(told === undefined ? {} : { summary: mergedFirst(told, p) }),
    }),
    ...outcomeFor(input, p, heldForOwner ? 'needs_you' : 'draft', reviewId),
    note,
    events: [],
    reviewId,
  }
}

/** How a review took the request back: its problems are gone, or none of them is a reason to ask now. */
type TookBack = 'gone' | 'can_follow'

/** The history sentence of a review that took PRowlet's own request for changes back because nothing it rested on still asks. */
const TOOK_BACK_LATER_EVENT =
  'took back its request for changes: none of the problems it rested on is a reason to ask for changes now'

/** The history sentence of a review that took PRowlet's own request for changes back first. */
const TOOK_BACK_EVENT =
  'took back its request for changes: this commit no longer has the problems it rested on'

/** For a sensitive change, which kind of file it touched, appended to the owner's reason. */
const sensitiveNote = (why: NotApprovedWhy | undefined, p: Plan): string =>
  why === 'sensitive_files' && p.sensitiveKind !== null
    ? ` (this change touches ${SENSITIVE_KIND_NAMES[p.sensitiveKind]})`
    : ''

const whyWords = (decision: Decision): string => DECISION_WORDS[decision.reason]

const REQUEST_FOUND_NOTE =
  'changes requested; the request was already on the pull request and is now recorded'
const REQUEST_STANDS_NOTE =
  "nothing new posted; PRowlet's request for changes on this commit still stands"

/** Whether the reason can stop holding without the pull request's head moving. */
const liftsByItself = (why: NotApprovedWhy | undefined): boolean =>
  why === 'state' || why === 'others_changes_requested' || why === 'request_standing'

/**
 * The pull request's state as notes for the body; a failed read, or a head other than the reviewed one, is one fixed note.
 * Where the repository approves, the stale-approval notes block unless the repository accepted that rule.
 */
async function stateNotesOf(input: PublishStepInput, repo: string, p: Plan): Promise<StateNote[]> {
  const acknowledged = input.approval.approve ? input.approval.acceptStaleApproval : undefined
  const state = p.state === undefined ? await readStateOf(input, repo) : p.state
  if (state !== null && state.headSha === input.job.headSha) return stateNotes(state, acknowledged)
  return [STATE_UNREAD_NOTE]
}

/** What the ledger says of PRowlet's own requests on this pull request: whether one stands, and their review ids. Null when it cannot be read. */
function ownRequestOf(
  input: DecisionInput,
): { stands: boolean; state: 'none' | 'writing' | 'standing'; ids: readonly number[] } | null {
  const { requests } = input
  if (requests === undefined) return { stands: false, state: 'none', ids: [] }
  try {
    const row = requests.live()
    return {
      stands: row !== null,
      state: row === null ? 'none' : row.state === 'writing' ? 'writing' : 'standing',
      ids: requests.ids(),
    }
  } catch {
    return null
  }
}

/**
 * The review ids of PRowlet's earlier requests on this pull request, settled rows included, except `keep`: a marked request
 * on the head that one of them wrote is not the one being looked for. None when the ledger cannot be read.
 */
function earlierRequestIds(input: PublishStepInput, keep: number | null = null): readonly number[] {
  try {
    return (input.requests?.ids() ?? []).filter((id) => id !== keep)
  } catch {
    return []
  }
}

/** The entries of a plan that ask for changes. */
const requestingOf = (p: Pick<Plan, 'findings'>): PublishFindings['blocking'] => {
  const asks = new Set(p.findings.requesting ?? [])
  return p.findings.blocking.filter((entry) => asks.has(entry.id))
}

/** What the owner is told of a request: how many problems of which severity it rests on. */
function requestSummary(p: Pick<Plan, 'findings'>): string {
  return `${REQUEST_PREFIX}${describeCounts(countFindings(requestingOf(p)))}.`
}

/**
 * Whether a review's answers may be acted on: not one handed to the owner unread, nor one whose pull request's text
 * matched the safety scan, which may have steered what it calls fixed.
 */
function goesOutOnItsFindings(p: Pick<Plan, 'decision' | 'scanHold'>): boolean {
  return p.decision.kind !== 'needs-you' && p.scanHold === undefined
}

/**
 * Whether what set the request's findings aside still stands right now. The review read the owner's dismissals and notes
 * when it began; the take-back looks again, as the approval's last look does: a dismissal undone, or a note removed,
 * while the review ran, or either one unreadable, leaves the request standing. Findings answered fixed need neither.
 */
async function asideStillStands(
  input: TakeBackReads,
  requestKeys: readonly string[],
): Promise<boolean> {
  const { panel } = input
  const keyOf = (one: { finding: { path: string; category: string; title: string } }): string =>
    fingerprintOf(one.finding.path, one.finding.category, one.finding.title)
  const fixed = new Set(
    (panel.earlier?.entries ?? [])
      .filter((e) => e.status === 'fixed')
      .flatMap((e) => [e.key, ...(e.alsoKeys ?? [])]),
  )
  const rests = (one: Parameters<typeof keyOf>[0]): boolean =>
    requestKeys.includes(keyOf(one)) && !fixed.has(keyOf(one))
  if ((panel.dismissed ?? []).some(rests)) {
    try {
      if (input.dismissalsStandNow?.() !== true) return false
    } catch {
      return false
    }
  }
  const notes = (panel.noteAside ?? []).filter(rests).map((one) => one.noteId)
  if (notes.length > 0) {
    try {
      const present = (await input.noteIdsNow?.()) ?? null
      if (present === null || notes.some((id) => !present.has(id))) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * Takes PRowlet's own standing request back when this very review shows its problems gone: the request is dismissed
 * once the review is first decided to go out on its findings (never when it is first decided to go to the owner, on a
 * safety-scan hit or any other ground), and the review is then decided again so it can approve in the same breath.
 * The take-back stands whatever the second decision is: its evidence is real, so if the review is then handed to the
 * owner on some other ground, the request stays taken back and the owner is told through that notice. It happens only for a live run, with the
 * repository still asking for requests, PRowlet not paused, the pull request open and still at the reviewed head, a
 * review that finished, and nothing in it that still asks for changes. Anything else leaves the request standing (the
 * approval waits and the review goes out as the Comment it is). Returns whether a request was taken back.
 */
async function takeBackRequest(
  input: PublishStepInput,
  /** Set to what this review answered fixed, for the caller to keep once the review's outcome is known. */
  fixed: { keep?: { row: StoredChangeRequest; keys: readonly string[] } },
): Promise<false | TookBack> {
  const { requests } = input
  if (requests === undefined || input.dry) return false
  try {
    const row = requests.live()
    if (row === null) return false
    // the next review is asked only about what this one still lists, so what it answered fixed is kept on the row; the
    // caller keeps it once the review is decided, whether or not its Comment could be written (see `publishStep`)
    const standing = await takeBackStanding(input, row, () => {
      fixed.keep = { row, keys: fixedKeysAfter(row, input.panel) }
    })
    if (standing === null) return false
    const why = takeBackWhy(standing)
    const done = (await requests.clear(row, why)).kind === 'cleared'
    // a problem the owner set aside may still be in the commit, so only fixed ones are said to be gone from it
    const later = why !== 'fixed'
    if (done) {
      try {
        requests.tookBack(later ? TOOK_BACK_LATER_EVENT : TOOK_BACK_EVENT)
      } catch {
        // the history line is a record, not a gate: the request is already taken back
      }
    }
    return done ? (later ? 'can_follow' : 'gone') : false
  } catch {
    return false
  }
}

/** What the take-back reads of a review and of the moment. */
type TakeBackReads = Pick<
  PublishStepInput,
  | 'job'
  | 'panel'
  | 'foldDuplicates'
  | 'state'
  | 'http'
  | 'sleep'
  | 'dry'
  | 'pausedNow'
  | 'readPostSettings'
  | 'dismissalsStandNow'
  | 'noteIdsNow'
>

/**
 * How the findings of a standing request stand when this review takes it back; null when it stays. `reviewed` is called
 * once the review is one that could take it back. Throws what it cannot read.
 */
async function takeBackStanding(
  input: TakeBackReads,
  row: StoredChangeRequest,
  reviewed?: () => void,
): Promise<RequestStanding | null> {
  const { job } = input
  if (input.dry || row.state !== 'standing' || input.pausedNow()) return null
  const settings = await input.readPostSettings()
  if (settings === null || !settings.requestChanges || settings.publish !== 'post') return null
  if (input.panel.gate === 'STOP') return null
  reviewed?.()
  const standing = requestStandingFromPanel(row, input.panel)
  if (standing === null) return null
  // the scan is asked below, of the reviews on the pull request, once everything this review shows allows it
  const allows = mayTakeBack({
    standing,
    asking: input.panel.blocking.some((finding) => holdsRequest(finding, settings.requestLevels)),
    deepReadFailed: input.panel.deepTrace === 'failed',
    scanHeld: false,
  })
  if (!allows) return null
  if (!(await asideStillStands(input, row.findingKeys))) return null
  const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
  const live = await readLivePull(input.http, repo, job.number, input.sleep)
  if (live === null || live.state !== 'open' || live.merged || live.headSha !== job.headSha) {
    return null
  }
  // nor on a review of the diff against the branch it was to merge into before
  if (!sameBase(job.baseRef, live.baseRef)) return null
  // nor on a commit that a review already on the pull request says the scan matched
  if (input.state.login === null) return null
  const seen = await findViewerReviews(input.http, repo, job.number, input.state.login, job.headSha)
  return seen.scanHeld || seen.pending.kind === 'unreadable' ? null : standing
}

/** What the one last look read right before a write: the pause, the owner's switch, the configuration, and the owner's request. */
type Look =
  | { readable: false }
  | {
      readable: true
      paused: boolean
      /** null when the owner's switch could not be read: an approval takes that for "off", a Comment does not need it. */
      ownerSwitch: boolean | null
      settings: PostSettings
    }

/**
 * Reads what both last looks need, once: PRowlet is not paused (an unreadable switch is not an answer), the
 * configuration (read again) and the owner's switch.
 */
async function readLook(input: PublishStepInput): Promise<Look> {
  let paused: boolean
  try {
    paused = input.pausedNow()
  } catch {
    return { readable: false }
  }
  const settings = await input.readPostSettings()
  if (settings === null || input.state.login === null) return { readable: false }
  let ownerSwitch: boolean | null = null
  try {
    ownerSwitch = input.approval.ownerSwitchNow()
  } catch {
    // an unreadable switch is off for an approval
  }
  return { readable: true, paused, ownerSwitch, settings }
}

/** The Comment's last look over what was read: still posting, not paused, no skip label or author now. */
function commentLook(look: Look, live: LivePull, own = false): NotPostedWhy | null {
  if (!look.readable) return 'unreadable'
  if (look.paused) return 'paused'
  // the owner's own pull request has its own setting, and the skip-author rule is not about the owner
  const posts = own ? look.settings.ownPullRequests : look.settings.publish
  if (posts !== 'post') return 'setting_changed'
  const authorLogin = own ? '' : live.author.login
  if (onSkipList(look.settings, { labels: live.labels, authorLogin })) return 'skipped'
  return null
}

/**
 * The approval's last look over the same read: every approval gate again over facts read now, with the pull request's
 * state read here, once. Anything unreadable holds the approval back. The state notes read now come back with a `state`
 * reason, so the Comment that goes out instead names the blocker as it is.
 */
export async function approvalLook(
  input: PublishStepInput,
  p: Plan,
  look: Look,
  live: LivePull,
): Promise<ApprovalHold | null> {
  if (p.commentOnly !== undefined) return { why: 'taken_off' }
  if (!look.readable || look.ownerSwitch === null) return { why: 'unreadable' }
  if (input.dismissalsStandNow !== undefined) {
    let stands = false
    try {
      stands = input.dismissalsStandNow()
    } catch {
      // dismissals that cannot be read count as not standing: the approval waits
    }
    if (!stands) return { why: 'dismissal_undone' }
  }
  const asideNotes = (input.panel.noteAside ?? []).map((one) => one.noteId)
  if (asideNotes.length > 0) {
    // The approval rests on those notes: the setting is read again, and every note must still be there.
    if (noteAsideHolds(look.settings.noteAsideHoldsApproval)) return { why: 'note_set_aside' }
    let present: ReadonlySet<string> | null = null
    try {
      present = (await input.noteIdsNow?.()) ?? null
    } catch {
      // notes that cannot be read count as gone: the approval waits
    }
    if (present === null || asideNotes.some((id) => !present.has(id))) {
      return { why: 'note_set_aside' }
    }
  }
  let pin: string | null
  try {
    pin = input.approval.pinNow()
  } catch {
    return { why: 'unreadable' }
  }
  const own = ownRequestOf(input)
  if (own === null) return { why: 'unreadable' }
  const repo = `${input.job.repo.owner}/${input.job.repo.name}`.toLowerCase()
  const state = await readStateOf(input, repo)
  const why = approvalBlock(
    approvalFactsNow({
      codeSwitch: codeSwitch(input.approval.switchOverride),
      ownerSwitch: look.ownerSwitch,
      settings: look.settings,
      pin,
      paused: look.paused,
      pull: {
        headSha: live.headSha,
        labels: live.labels,
        authorLogin: live.author.login,
        repositoryId: live.repositoryId,
        closed: live.state !== 'open' || live.merged,
      },
      viewerLogin: input.state.login,
      ownRequestStands: own.stands,
      ownRequestIds: own.ids,
      // the review's own lenses were part of the decision this look follows
      intentRan: true,
      // the setting is read again, so a guard switched on after the decision still holds the approval back
      unreadHolds: look.settings.approveRequiresFullRead && p.notOpened.length > 0,
      sensitiveKind: p.sensitiveKind,
      hiddenInCode: p.hidden !== null,
      lightRead: p.verdict?.lightRead === true,
      unfinishedRead: p.verdict?.unfinishedRead === true,
      scanMatched: p.scanHold !== undefined,
      reviewedHead: input.job.headSha,
      reviewedBaseRef: input.job.baseRef,
      state,
    }),
  )
  // a reason that lifts by itself leaves a hold, and none is made over a review of the owner's own
  if (why === null || liftsByItself(why)) {
    const held = await ownWords(input, repo, true)
    if (held !== null && (why === null || held.why === 'own_review')) return { why: held.why }
  }
  if (why === null) return null
  return why === 'state' && state !== null
    ? { why, notes: stateNotes(state, look.settings.acceptStaleApproval) }
    : { why }
}

/**
 * Holds an approval or a request back where the owner's own review stands, or where that could not be read.
 * `requestHolds`, for an approval: their own request for changes holds although they asked for this review afterwards.
 */
async function ownWords(
  input: DecisionInput,
  repo: string,
  requestHolds: boolean,
): Promise<{ why: 'own_review' | 'unreadable'; cut?: 'reviews_cut' | 'reviews_partial' } | null> {
  const { login, teamIds } = input.state
  if (login === null) return { why: 'unreadable' }
  const stands = await ownReviewStands(
    input.http,
    repo,
    input.job.number,
    { login, teamIds },
    input.job.claimedAt ?? Number.POSITIVE_INFINITY,
    { at: input.state.ownAsks[input.job.jobId], requestHolds, clock: input.clock },
  )
  if (stands === false) return null
  if (stands === true) return { why: 'own_review' }
  if (stands === null) return { why: 'unreadable' }
  return { why: 'unreadable', cut: stands === 'cut' ? 'reviews_cut' : 'reviews_partial' }
}

/**
 * The request's last look over the same read: the Comment's own look first (an unreadable read, the pause, the setting,
 * the skip lists), then the owner's switch, the repository's own entry (read again), a request
 * of PRowlet's own that stands or could not be taken back, the repository's identity, and what the owner set aside
 * since the review began. Anything that cannot be read is a no, and a no sends the review out as the Comment it would
 * have been. The pull request's open state, draft state and head are the publisher's own checks, made just before this.
 */
export async function requestLook(
  input: PublishStepInput,
  p: Plan,
  look: Look,
  live: LivePull,
): Promise<NotRequestedWhy | null> {
  const comment = commentLook(look, live)
  if (comment !== null) return comment
  if (!look.readable) return 'unreadable'
  if (p.commentOnly !== undefined) return 'taken_off'
  if (p.hidden !== null) return 'hidden_in_code'
  const { requests } = input
  if (requests === undefined) return 'not_opted_in'
  const switched = switchBar(requests)
  if (switched !== null) return switched
  const { settings } = look
  if (!settings.requestChanges || settings.publish !== 'post') return 'not_opted_in'
  const logged = ledgerBar(requests)
  if (logged !== null) return logged
  if (
    p.repositoryId === null ||
    live.repositoryId === null ||
    live.repositoryId !== p.repositoryId
  ) {
    return 'unreadable'
  }
  // what the owner set aside while the review ran: an undone dismissal, a removed note, or a new dismissal of a finding
  // that asks for changes
  if (input.dismissalsStandNow !== undefined) {
    let stands = false
    try {
      stands = input.dismissalsStandNow()
    } catch {
      // dismissals that cannot be read count as not standing
    }
    if (!stands) return 'dismissed'
  }
  const asideNotes = (input.panel.noteAside ?? []).map((one) => one.noteId)
  if (asideNotes.length > 0) {
    let present: ReadonlySet<string> | null = null
    try {
      present = (await input.noteIdsNow?.()) ?? null
    } catch {
      // notes that cannot be read count as gone
    }
    if (present === null) return 'unreadable'
    if (asideNotes.some((id) => !present.has(id))) return 'dismissed'
  }
  let dismissals: readonly StoredDismissal[]
  try {
    dismissals = requests.dismissalsNow()
  } catch {
    return 'unreadable'
  }
  const standing = liveDismissals(dismissals)
  const covered = (finding: {
    path: string
    category: string
    title: string
    severity: string
    lens?: string | undefined
  }): boolean => {
    const dismissal = standing.get(fingerprintOf(finding.path, finding.category, finding.title))
    const severity = SEVERITIES.find((word) => word === finding.severity)
    return (
      dismissal !== undefined &&
      severity !== undefined &&
      dismissalReach(dismissal, {
        severity,
        security: isSecurityFinding(finding.category, finding.lens),
      }) === 'covers'
    )
  }
  const byId = new Map(input.panel.blocking.map((finding) => [finding.id, finding]))
  const still = stillRequests({
    entries: p.findings.requesting ?? [],
    members: (id) => (p.findings.folded?.[id] ?? []).map((member) => member.id),
    findings: byId,
    levels: settings.requestLevels,
    covered: (candidate) => {
      const finding = byId.get(candidate.id)
      return finding !== undefined && covered(finding)
    },
  })
  if (!still) return 'dismissed'
  const repo = `${input.job.repo.owner}/${input.job.repo.name}`.toLowerCase()
  const held = await ownWords(input, repo, false)
  return held === null ? null : (held.cut ?? held.why)
}

/**
 * The verdict a hold keeps when the Comment lists minors that the mode would approve with comments and the only thing
 * that held the approval back is checks still running; null for every other review. The decision gives `findings` with a
 * reason, or `approved_with_comments`, only for a review the minors rule lets approve, so a review the mode refuses
 * never reaches a hold.
 */
function minorsHeldByChecks(
  input: PublishStepInput,
  p: Plan,
  notApprovedWhy: NotApprovedWhy | undefined,
  checksRunningOnly: boolean,
): HeldMinors | null {
  const { decision } = p
  const listsMinors =
    decision.reason === 'approved_with_comments' ||
    (decision.kind === 'comment' && decision.reason === 'findings')
  const why = notApprovedWhy ?? (decision.kind === 'comment' ? decision.notApproved : undefined)
  if (!listsMinors || why !== 'state' || !checksRunningOnly) return null
  if (p.verdict === undefined) return null
  // the findings the verdict counted, by the fingerprint the review record gives them
  const listed = [
    ...p.findings.blocking,
    ...Object.values(p.findings.folded ?? {}).flat(),
    ...p.findings.questions,
  ]
  const keys = [...new Set(listed.map((f) => fingerprintOf(f.path, f.category, f.title)))]
  // the minors rule never reads the file lists, so they are not stored: the limit applies to the minors alone
  const held: HeldMinors = { verdict: { ...p.verdict, notOpened: [], riskFiles: [] }, keys }
  // a review whose verdict and keys do not fit is not held: it stays the Comment it posted
  return JSON.stringify(held).length > HELD_MINORS_MAX_CHARS ? null : held
}

/** The hold a posted Comment leaves for the head-move pass, if any, and the minors it keeps. */
function keptHold(
  input: PublishStepInput,
  p: Plan,
  notApprovedWhy: NotApprovedWhy | undefined,
  checksRunningOnly: boolean,
): { holds: boolean; heldMinors: HeldMinors | null } {
  // A clean Comment held back from approval by the pull request's state alone, or by another reviewer's standing
  // request for changes, leaves a hold the head-move pass re-decides: both can lift without a push.
  const decision = p.decision
  // A change with a sensitive file never gets one (the head-move pass could not tell, and must never approve it), and
  // neither does a review the owner asked for again, which leaves no approval hold.
  // A review that lists minors (an approval with comments, or the Comment it became) never leaves one: the head-move
  // pass could only post a plain approval, and would approve what the mode, or a setting switched on since, now refuses.
  const listsMinors =
    decision.reason === 'approved_with_comments' ||
    (decision.kind === 'comment' && decision.reason === 'findings')
  // The exception is a review whose minors the mode would approve with comments and that only checks still running
  // held back: it keeps a hold of its own that approves with those comments once the checks pass and every gate holds.
  const heldMinors = minorsHeldByChecks(input, p, notApprovedWhy, checksRunningOnly)
  // A review that was not read again as an approval needs leaves no hold either, whatever its reason reads as.
  const holds =
    p.verdict?.lightRead !== true &&
    p.scanHold === undefined &&
    p.commentOnly === undefined &&
    p.sensitiveKind === null &&
    input.job.asked === 0 &&
    (heldMinors !== null ||
      (!listsMinors &&
        (liftsByItself(notApprovedWhy) ||
          (decision.kind === 'comment' && liftsByItself(decision.notApproved)))))
  return { holds: holds && p.repositoryId !== null, heldMinors }
}

/**
 * Whether checks that are all that holds the approval back will be followed by one: a hold is kept for it, and the
 * head-move pass would not end that hold for a finding a note set aside (the repository's setting holds those).
 */
function approvalFollows(input: PublishStepInput, p: Plan): boolean {
  const noteHolds =
    (input.panel.noteAside ?? []).length > 0 &&
    noteAsideHolds(input.approval.noteAsideHoldsApproval)
  return !noteHolds && keptHold(input, p, 'state', true).holds
}

/** The owner's words for what holds a Comment with nothing to fix first; empty where the Comment names nothing. */
function heldClause(p: Plan): string {
  if (p.heldBy === undefined || !saysWhyHeld(p.heldBy)) return ''
  // as in the Comment: what must be fixed first is what holds it, whether or not it is shown as a fix
  if ((p.findings.fixFirst?.length ?? 0) > 0) return ''
  return `${REASON_PREFIX}${notApprovedSentence(p.heldBy, [])}.`
}

export const OWN_POSTED_NOTICE = 'PRowlet posted its review of your own pull request.'

/** The notice for a posted review of the owner's own: that it was posted, what to fix first and what the safety rules met. */
const ownPosted = (p: Plan): string => [OWN_POSTED_NOTICE, ...ownMatters(p)].join(' ')

const saidByThePass = (input: PublishStepInput, sentence: string): boolean =>
  sentence === SECOND_CHECK_UNFINISHED_SENTENCE &&
  input.panel.lenses.some((lens) => lens.lens === 'second-check' && !lens.ran)

/** A Comment was posted (or found already posted): tell the owner in the one `posted` notification, and record that PRowlet has spoken so a later push waits for a re-request. */
function posted(
  input: PublishStepInput,
  p: Plan,
  reviewId: number,
  note: string = SENTENCES.posted,
  notApprovedWhy?: NotApprovedWhy,
  notApprovedText?: string,
  notRequested?: Exclude<NotRequestedWhy, NotPostedWhy>,
  checksRunningOnly = false,
): PublishStepResult {
  const decision = p.decision
  const { holds, heldMinors } = keptHold(input, p, notApprovedWhy, checksRunningOnly)
  const reasonText =
    (notApprovedWhy === 'light_read' ? secondUnread(unreadAnswers(input.panel.lenses)) : null) ??
    notApprovedText
  // The Comment words this reason neutrally for the author; the owner is told the exact one. A request that was decided
  // and not made says why in its own words, and a Comment that says a request still stands says so.
  // A second reading that stopped at the budget names the setting here, to the owner alone.
  const budgetStop = input.panel.deepTraceBudget
  const budgetClause = budgetStop === undefined ? '' : secondTraceBudgetClause(budgetStop)
  // a request left standing by the second reading is said with what ends it, and where the budget stops it only once
  const stands = heldByReading(input, p)
  const repeated =
    stands !== null && budgetStop !== undefined && toldBefore(input, BUDGET_HOLDS_REQUEST)
  const standing =
    stands === null || repeated
      ? undefined
      : budgetStop === undefined
        ? `Your request for changes from ${stands} still stands: a review that finishes the second reading and finds nothing takes it back, or dismiss it on GitHub.`
        : `Your request from ${stands} still stands: ${BUDGET_HOLDS_REQUEST}. Raise \`${budgetStop.setting}\` (now ${formatUsd(budgetStop.totalUsd)}), or dismiss it on GitHub.`
  const said = withRedactionClause(
    standing !== undefined
      ? standing
      : notRequested === 'refused'
        ? REQUEST_REFUSED_SENTENCE
        : notRequested === 'not_sent'
          ? REQUEST_NOT_SENT_SENTENCE
          : notRequested === 'owner_dismissed_request'
            ? REQUEST_DISMISSED_SENTENCE
            : notRequested === 'reviews_cut'
              ? toldBefore(input, REQUEST_TOO_MANY_REVIEWS_SENTENCE)
                ? undefined
                : REQUEST_TOO_MANY_REVIEWS_SENTENCE
              : notRequested !== undefined && notRequested !== 'taken_off'
                ? `${REQUEST_NOT_MADE_PREFIX}${NOT_REQUESTED_SUMMARIES[notRequested]}.`
                : decision.kind === 'comment' && decision.requestStands === true
                  ? standsSummary(input, p)
                  : notApprovedText === undefined ||
                      notApprovedWhy === 'scan_signal' ||
                      notApprovedWhy === 'taken_off' ||
                      notRequested === 'taken_off'
                    ? undefined
                    : `${REASON_PREFIX}${reasonText}${notApprovedWhy === 'request_standing' && holds ? REQUEST_STANDING_WAIT_CLAUSE : ''}${heldMinors !== null && holds && approvalFollows(input, p) ? CHECKS_WAIT_CLAUSE : ''}${sensitiveNote(notApprovedWhy, p)}${notApprovedWhy === 'light_read' && budgetClause !== '' && !repeated ? `; ${budgetClause}` : ''}.`,
    p,
  )
  // said on its own where the summary is about something else, and not again for a request already said to wait on it
  const finished =
    budgetClause === '' || stands !== null || said?.includes(budgetClause) === true
      ? said
      : [said, `The final check did not finish: ${budgetClause}.`].filter(Boolean).join(' ')
  // the reason the Comment itself names where the decision gave none follows what the line says otherwise
  const held = notApprovedText === undefined ? heldClause(p) : ''
  const notAsked = p.notAsked ?? ''
  const before = held === '' ? finished : endingWith(finished ?? '', held)
  const told = notAsked === '' ? before : endingWith(before ?? '', notAsked)
  return {
    notification: reviewNotification(input, reviewId, {
      kind: 'posted',
      counts: countsOf(p.findings),
      ...(p.own ? { summary: ownPosted(p) } : told === undefined ? {} : { summary: told }),
    }),
    ...outcomeFor(
      input,
      p,
      'posted',
      reviewId,
      holds
        ? {
            holdsApproval: true,
            ...(p.notOpened.length > 0 ? { heldUnread: true } : {}),
            ...(heldMinors === null ? {} : { heldMinors }),
          }
        : {},
    ),
    // a pass that did not finish says so itself in the history line
    note:
      notAsked === '' || saidByThePass(input, notAsked)
        ? note
        : `${note}; ${notAsked.slice(0, -1)}`,
    events: [],
    reviewId,
  }
}

/**
 * The sentence for the one thing that kept a request from being made: the pull request's text accepting the risk, or
 * the second check. It is said only where a request would have been written otherwise: the request's last look lets
 * it through, the reviews read whole and hold no request of PRowlet's own that the ledger does not know, and the
 * ledger has no row for this commit. Anything in doubt is null, so nothing is claimed.
 *
 * Where no second check ran because the ledger or the switch bars a request, that is noted on the plan, to be told as
 * the reason it was not requested.
 */
async function onlyReasonNotAsked(
  input: PublishStepInput,
  p: Plan,
  look: Look,
  live: LivePull,
): Promise<string | null> {
  // asked for nothing and nothing bars it now: what barred it when the second check was decided on is gone since
  const unchecked = p.unchecked === true ? SECOND_CHECK_UNFINISHED_SENTENCE : undefined
  const sentence = p.unasked === undefined ? (p.unagreed ?? unchecked) : ACCEPTED_RISK_SENTENCE
  if (sentence === undefined || p.scanHold !== undefined) return null
  // the look is taken as if the text accepted nothing and the second check had agreed
  const blocking = input.panel.blocking.map(({ acceptedInText: _, ...finding }) => ({
    ...finding,
    confirmedTwice: true as const,
  }))
  try {
    const why = await requestLook(
      { ...input, panel: { ...input.panel, blocking } },
      { ...p, findings: { ...p.findings, requesting: p.unasked ?? p.findings.requesting ?? [] } },
      look,
      live,
    )
    if (why !== null && p.unchecked === true && isBar(why)) p.barred = why
    const { requests, state } = input
    if (why !== null) return null
    if (requests === undefined || state.login === null) return null
    if (requests.rowForHead()) return null
    const repo = `${input.job.repo.owner}/${input.job.repo.name}`.toLowerCase()
    const reviews = await lookAllReviews(input.http, repo, input.job.number)
    const none =
      Array.isArray(reviews) &&
      findOrphanRequest(reviews, state.login, requests.ids()).kind === 'none'
    return none ? sentence : null
  } catch {
    return null
  }
}

/** Whether the owner already has the "more reviews than are read" sentence for this pull request; a ledger that cannot be read counts as not told. */
function toldBefore(input: PublishStepInput, sentence: string): boolean {
  try {
    return input.requests?.toldBefore?.(sentence) === true
  } catch {
    return false
  }
}

const BUDGET_HOLDS_REQUEST =
  'no review can take it back while the second reading stops at the budget'

/**
 * The short commit of PRowlet's own standing request when this review's second reading did not finish, so it cannot
 * take the request back and the Comment does not already say that the request stands; else null.
 */
function heldByReading(input: PublishStepInput, p: Plan): string | null {
  if (input.panel.deepTrace !== 'failed') return null
  if (p.decision.kind === 'comment' && p.decision.requestStands === true) return null
  try {
    const row = input.requests?.live() ?? null
    return row === null || row.state !== 'standing' ? null : row.headSha.slice(0, 7)
  } catch {
    return null
  }
}

/** Whether a request for changes of PRowlet's own stands, by the ledger; one still being written, or a ledger that cannot be read, claims nothing. */
function requestIsStanding(input: PublishStepInput): boolean {
  try {
    return input.requests?.live()?.state === 'standing'
  } catch {
    return false
  }
}

/** What the owner is told when a Comment says PRowlet's request for changes still stands: the commit it was made at and how many problems still ask for it. */
function standsSummary(input: PublishStepInput, p: Plan): string {
  let from = ''
  try {
    const row = input.requests?.live() ?? null
    if (row !== null) from = ` from ${row.headSha.slice(0, 7)}`
  } catch {
    // the commit is only a detail
  }
  const n = requestingOf(p).length
  return `A request for changes of yours${from} still stands: ${n} ${n === 1 ? 'problem is' : 'problems are'} in this commit.`
}

/**
 * A request for changes was posted (or found already posted): tell the owner, record the request as standing in the same
 * turn (a failure leaves the row `writing`, which the head-move pass settles by finding the review by its marker), and
 * mark the review as a request so the review record says so.
 */
function requested(
  input: PublishStepInput,
  p: Plan,
  reviewId: number,
  note: string = SENTENCES.requested,
  tell = true,
): PublishStepResult {
  try {
    input.requests?.record(reviewId)
  } catch {
    // the review exists; the pass finds it by its marker
  }
  return {
    ...(tell
      ? {
          notification: reviewNotification(input, reviewId, {
            kind: 'posted',
            counts: countsOf(p.findings),
            summary: requestSummary(p),
          }),
        }
      : {}),
    ...outcomeFor(input, p, 'posted', reviewId),
    note,
    events: [],
    reviewId,
    requested: true,
  }
}

/**
 * A request for changes PRowlet's ledger wrote before sending it, whose review is on the pull request but was never
 * recorded (a crash between the write and the record): the review the ledger row vouches for is recorded as standing.
 * A row already standing with this review (a crash between the record and the outcome) gets the same words.
 * Null when there is no such row, or the review is not provably the request.
 */
async function adoptedRequest(
  input: PublishStepInput,
  p: Plan,
  repo: string,
  viewer: string,
  reviewId: number,
): Promise<PublishStepResult | null> {
  const { requests, job } = input
  if (requests === undefined) return null
  let row: StoredChangeRequest | null
  try {
    row = requests.live()
  } catch {
    return null
  }
  // a `writing` row is a request the crash lost the record of; a `standing` row with this very review is one recorded
  // just before the outcome was
  if (
    row === null ||
    !(row.state === 'writing' || (row.state === 'standing' && row.reviewId === reviewId)) ||
    row.headSha.toLowerCase() !== job.headSha.toLowerCase()
  ) {
    return null
  }
  const reviews = await listReviews(input.http, repo, job.number)
  const earlier = earlierRequestIds(input, reviewId)
  if (
    reviews === null ||
    findOwnRequestReview(reviews, viewer, job.headSha, earlier) !== reviewId
  ) {
    return null
  }
  // the same commit read again, for a new base branch: the request still holds, and the owner knows of it
  return row.state === 'standing' && toldOf(requests, reviewId)
    ? requested(input, p, reviewId, REQUEST_STANDS_NOTE, false)
    : requested(input, p, reviewId, REQUEST_FOUND_NOTE)
}

/** Whether the owner was told of this review; unknown counts as not, so a notice is sent twice and never lost. */
function toldOf(requests: RequestStepInput, reviewId: number): boolean {
  try {
    return requests.told?.(reviewId) === true
  } catch {
    return false
  }
}

/** An approval was posted (or found already posted): tell the owner, and record it so a later push withdraws it. */
function approved(
  input: PublishStepInput,
  p: Plan,
  reviewId: number,
  note: string = SENTENCES.approved,
): PublishStepResult {
  const { decision } = p
  const minors = p.findings.blocking.length
  const asked = p.findings.questions.length
  // Every question of an approval is a minor one, asked in the open part of its body.
  const counted = [
    ...(minors > 0 ? [`${minors} minor ${minors === 1 ? 'finding' : 'findings'}`] : []),
    ...(asked > 0 ? [`${asked} ${asked === 1 ? 'question' : 'questions'}`] : []),
  ].join(' and ')
  const told = withRedactionClause(
    decision.kind === 'approve' && decision.reason === 'approved_with_comments'
      ? `${APPROVED_WITH_PREFIX}${counted} (${input.approval.approvalMode ?? 'balanced'} mode).`
      : undefined,
    p,
  )
  return {
    notification: reviewNotification(input, reviewId, {
      kind: 'approved',
      counts: countsOf(p.findings),
      ...(told === undefined ? {} : { summary: told }),
    }),
    ...outcomeFor(input, p, 'approved', reviewId),
    note,
    events: [],
    reviewId,
  }
}

/** A Comment was decided but the review was left a pending draft: say why, and that it is the owner's to send. */
function keptAsDraft(
  input: PublishStepInput,
  p: Plan,
  reviewId: number,
  why: NotPostedWhy,
): PublishStepResult {
  return {
    notification: reviewNotification(input, reviewId, {
      kind: 'needs_you',
      counts: countsOf(p.findings),
      summary: withHeldNotices(NOT_POSTED_SUMMARIES[why], p),
    }),
    ...outcomeFor(input, p, 'needs_you', reviewId),
    note: `private draft left for you; the comments were not posted: ${NOT_POSTED_WORDS[why]}`,
    events: [],
    reviewId,
  }
}

/**
 * What to do about the owner's pending review of the pull request: record the review that is this head's
 * own (`why` says a Comment was turned into it), say so when it is an earlier head's draft or the owner's
 * own review in progress, or say the list could not be read. Null when there is none to hold the write back.
 */
function heldPending(
  input: PublishStepInput,
  p: Plan,
  found: PendingFound,
  trace: { reviewId: number | null },
  why?: NotPostedWhy,
): PublishStepResult | null {
  switch (found.kind) {
    case 'own':
      trace.reviewId = found.id
      return recorded(
        input,
        p,
        found.id,
        'private draft found and recorded; it was already pending on the pull request',
        why,
      )
    case 'earlier':
      // No outcome row: the earlier draft stays the newest record, so the head-move pass waits for the
      // owner instead of re-reviewing at every push.
      return notice(
        input,
        p,
        EARLIER_DRAFT_SUMMARY,
        'nothing posted; an earlier PRowlet draft is still pending on the pull request',
        [],
        false,
      )
    case 'foreign':
      return notice(input, p, NOT_OURS_SUMMARY, SENTENCES.pending_review_exists)
    case 'unreadable':
      return notice(
        input,
        p,
        CHECK_FAILED_SUMMARY,
        'nothing posted; the pending reviews could not be read',
      )
    case 'none':
      return null
  }
}

/**
 * The plan of a review of a commit an earlier review said the scan matched: the text may have been edited since, the
 * commit is the same, so this review says so too and is neither an approval nor a request.
 */
function heldByEarlierScan(p: Plan): Plan {
  if (p.scanHold !== undefined || p.verdict === undefined) return p
  return { ...p, decision: heldByScan(p.decision, p.verdict), scanHold: { places: null } }
}

/**
 * A reason that lifts by itself would leave a held approval. None is made over a review of the owner's own, and that
 * review is then the reason the owner is told. It is also the reason where no second reading was paid for because of it.
 */
async function heldByOwnReview(input: PublishStepInput, repo: string, p: Plan): Promise<Plan> {
  const { decision } = p
  if (decision.kind !== 'comment') return p
  if (!liftsByItself(decision.notApproved) && decision.notApproved !== 'not_reread') return p
  if ((await ownWords(input, repo, true))?.why !== 'own_review') return p
  return { ...p, decision: { ...decision, notApproved: 'own_review' } }
}

/** What a live step has done so far, for the answer when a later part of it throws. */
type Trace = {
  reviewId: number | null
  /** That review was posted: it is no draft. */
  posted?: boolean
  body?: string
  scanHeld?: boolean
  answered?: readonly AnsweredMark[]
}

/**
 * What the publisher needs to leave an answered point without a comment, or undefined when PRowlet wrote no review here:
 * then there is no thread of its own to read. The threads are read once however often the publisher asks.
 */
function answersFor(input: PublishStepInput): Answers | undefined {
  const { answers } = input
  if (answers === undefined) return undefined
  let reviews: readonly StoredReviewRecord[]
  try {
    reviews = answers.reviews()
  } catch {
    return undefined
  }
  if (postedReviewIds(reviews).size === 0) return undefined
  let read: Promise<ThreadRead> | undefined
  const renames = parseDiff(input.diff).files.flatMap((file) =>
    file.oldPath === null || file.oldPath === file.path ? [] : [[file.path, file.oldPath] as const],
  )
  return {
    read: () => (read ??= answers.read()),
    reviews,
    renames: new Map(renames),
    panel: input.panel,
  }
}

async function liveEffect(
  input: PublishStepInput,
  planned: Plan,
  trace: Trace,
  tookBack: false | TookBack,
): Promise<PublishStepResult> {
  const { job, http } = input
  const repo = `${job.repo.owner}/${job.repo.name}`.toLowerCase()
  // What the owner already has on the pull request for this head: asked before writing and after a lost answer.
  const viewerName = planned.viewer
  const owned = () =>
    findViewerReviews(http, repo, job.number, viewerName ?? '', job.headSha, null, job.asked)
  const writes =
    viewerName !== null &&
    (planned.decision.kind === 'comment' ||
      planned.decision.kind === 'approve' ||
      planned.decision.kind === 'request-changes')
  // Only a Comment is ever written on the owner's own pull request; everything else ends here, before any writer.
  if (planned.own && !postsOwn(input, planned)) return ownUnposted(input, planned, false)
  const before = writes ? await owned() : null
  const scanned = before?.scanHeld === true ? heldByEarlierScan(planned) : planned
  const p = writes && !planned.own ? await heldByOwnReview(input, repo, scanned) : scanned
  trace.scanHeld = p.scanHold !== undefined
  const { decision, findings } = p
  switch (decision.kind) {
    case 'silent':
      return decision.noFindingsDue
        ? {
            notification: nothingToTell(input, false),
            note: '',
            events: [],
            reviewId: null,
          }
        : quiet(`nothing posted; ${whyWords(decision)}`)
    case 'approve':
    case 'comment':
    case 'request-changes':
    case 'draft':
    case 'needs-you':
      break
  }
  if (!wouldWrite(decision, findings) || p.viewer === null) {
    if (decision.kind === 'needs-you') {
      return notice(input, p, decision.summary, `no draft, it needs you; ${whyWords(decision)}`)
    }
    return quiet(`nothing posted; ${whyWords(decision)}`)
  }

  const answers = answersFor(input)
  const shared = {
    ...(answers === undefined ? {} : { answers }),
    reviewedHead: job.headSha,
    ...(approvalFollows(input, p) ? { approvalFollows: true as const } : {}),
    ...(heldByReading(input, p) === null ? {} : { requestStill: true as const }),
    ...(requestIsStanding(input) ? { requestOpen: true as const } : {}),
    ...(p.heldBy === undefined ? {} : { heldBy: p.heldBy }),
    again: job.asked,
    ...(tookBack === false ? {} : { tookBack: tookBack === 'gone' ? (true as const) : tookBack }),
    job: { repo, number: job.number, head: job.headSha },
    findings,
    lensesRan: p.lensesRan,
    changedFiles: changedFilesOf(input.diff).length,
    ...runFigures(input.panel.passUsage),
    ...(input.prowletAddress === undefined ? {} : { prowletAddress: input.prowletAddress }),
    ...(p.unfinishedLists === undefined ? {} : { unfinishedLists: p.unfinishedLists }),
    ...unreadOf(input.panel),
    // A file named as not reached is not also listed as read from the diff.
    notOpened:
      p.howRead === undefined
        ? p.notOpened
        : p.notOpened.filter((file) => !p.howRead!.notReached.includes(file)),
    ...(p.howRead === undefined ? {} : { howRead: p.howRead }),
    deleted: p.deleted,
    binary: p.binary,
    ...(p.openedOnly === undefined ? {} : { openedOnly: p.openedOnly }),
    footerFiles: input.footerFiles,
    footerStyle: input.footerStyle,
    ...(p.riskKinds === undefined ? {} : { riskKinds: p.riskKinds }),
    foldNits: input.foldNits,
    ...(input.fixFirst === undefined ? {} : { fixFirst: input.fixFirst }),
    nitDetail: input.nitDetail,
    diagrams: input.diagrams,
    redacted: p.redactions > 0,
    ...(p.hidden === null ? {} : { hidden: p.hidden }),
    ...(p.scanHold === undefined ? {} : { scanHold: p.scanHold }),
    ...(p.team === undefined ? {} : { team: p.team }),
    stateNotes: await stateNotesOf(input, repo, p),
    ...(p.since === undefined ? {} : { since: p.since }),
    ownerLogin: p.viewer,
    viewerLogin: p.viewer,
    readPull: (r: string, n: number) => readLivePull(http, r, n, input.sleep),
  }
  const viewer = p.viewer
  let result: PublishOutcome
  if (
    decision.kind === 'comment' ||
    decision.kind === 'approve' ||
    decision.kind === 'request-changes'
  ) {
    // Never post beside a review that is already there: a Comment, an approval or a request a crash lost the record of,
    // or a pending review (this head's own, an earlier head's, or the owner's own in progress).
    const earlier = before ?? (await owned())
    if (earlier.postedForHead !== null) {
      trace.reviewId = earlier.postedForHead
      trace.posted = true
      // A request the ledger wrote before a crash is recorded as the standing request it is.
      if (earlier.postedState === 'CHANGES_REQUESTED') {
        const adopted = await adoptedRequest(input, p, repo, viewer, earlier.postedForHead)
        if (adopted !== null) return adopted
      }
      // An approval a crash lost the record of is recorded as one, so the head-move pass can take it back.
      if (earlier.approvedForHead !== null && input.approval.approvalLogged()) {
        return approved(
          input,
          p,
          earlier.approvedForHead,
          'approved; the approval was already on the pull request and is now recorded',
        )
      }
      return posted(
        input,
        p,
        earlier.postedForHead,
        'comments posted; they were already on the pull request and are now recorded',
      )
    }
    const held = heldPending(input, p, earlier.pending, trace)
    if (held !== null) return held
    const lookUpPosted = async (approvedOnly: boolean): Promise<number | null> => {
      const find = async (): Promise<number | null> => {
        const seen = await owned()
        return approvedOnly ? seen.approvedForHead : seen.postedForHead
      }
      const first = await find()
      if (first !== null) return first
      // GitHub can be slow to list a review it just made: look once more before saying it is not there.
      await input.sleep(RETRY_AFTER_MS)
      return find()
    }
    // Both last looks share one read of the pause, the configuration and the request.
    let looked: Promise<Look> | undefined
    const look = (): Promise<Look> => (looked ??= readLook(input))
    const beforeSubmitLook = async (live: LivePull): Promise<NotPostedWhy | null> => {
      const why = commentLook(await look(), live, p.own)
      if (why === null) {
        const sentence = await onlyReasonNotAsked(input, p, await look(), live)
        if (sentence !== null) p.notAsked = sentence
      }
      return why
    }
    // The request itself is looked for by its own marker and body, and only the viewer's: a hand-made review never is.
    // A list that was cut, or a page that could not be read, never says "none": the request may be in the part not seen.
    const lookUpRequestOnce = async (): Promise<number | 'none' | 'unreadable'> => {
      try {
        for (let look = 0; look < 2; look++) {
          // GitHub can be slow to list a review it just made: look once more, after the wait the other look uses
          if (look > 0) await input.sleep(RETRY_AFTER_MS)
          const reviews = await listAllReviews(http, repo, job.number)
          if (reviews === null) return 'unreadable'
          const found = lookOwnRequestReview(reviews, viewer, job.headSha, earlierRequestIds(input))
          // two marked requests on one head cannot be told apart: never "none"
          if (found === 'ambiguous') return 'unreadable'
          if (found !== 'none') return found
        }
        return 'none'
      } catch {
        return 'unreadable'
      }
    }
    const lookUpRequested = async (): Promise<number | null> => {
      const find = async (): Promise<number | null> => {
        const reviews = await listAllReviews(http, repo, job.number)
        return reviews === null
          ? null
          : findOwnRequestReview(reviews, viewer, job.headSha, earlierRequestIds(input))
      }
      const first = await find()
      if (first !== null) return first
      await input.sleep(RETRY_AFTER_MS)
      return find()
    }
    if (decision.kind === 'request-changes') {
      // A request needs its ledger and its writer; a step wired without them cannot make one.
      const { requests, requestWriter } = input
      if (requests === undefined || requestWriter === undefined || p.repositoryId === null) {
        return notice(input, p, BAD_INPUT_SUMMARY, SENTENCES.bad_input, [
          'the request for changes could not be made because of a fault in PRowlet, not in the pull request: no record, writer or repository was given to it',
        ])
      }
      const repositoryId = p.repositoryId
      result = await publish({
        ...shared,
        decision,
        writer: input.writer(),
        requestWriter: requestWriter(),
        beforeRequest: async (live) => requestLook(input, p, await look(), live),
        logRequest: (keys) =>
          Promise.resolve().then(() => requests.log({ repositoryId, findingKeys: keys })),
        beforeSubmit: beforeSubmitLook,
        lookUpPosted: (wantRequest) => (wantRequest ? lookUpRequested() : lookUpPosted(false)),
        lookUpOnce: lookUpRequestOnce,
        notMade: requests.notMade,
        waitRetry: (ms) => input.sleep(ms),
        adoptOrphan: async (
          keys,
        ): Promise<'adopted' | 'none' | 'cut' | 'partial' | 'unreadable'> => {
          try {
            const reviews = await lookAllReviews(http, repo, job.number)
            if (reviews === null) return 'unreadable'
            if (reviews === 'cut') return 'cut'
            if (reviews === 'partial') return 'partial'
            const look = findOrphanRequest(reviews, viewer, requests.ids())
            if (look.kind === 'none') return 'none'
            const logged = requests.log({
              repositoryId,
              findingKeys: keys,
              headSha: look.headSha,
            })
            if (logged !== 'logged' || !requests.record(look.reviewId)) return 'unreadable'
            requests.tookBack(ORPHAN_ADOPTED_EVENT)
            return 'adopted'
          } catch {
            return 'unreadable'
          }
        },
      })
    } else if (decision.kind === 'approve') {
      result = await publish({
        ...shared,
        decision,
        writer: input.writer(),
        beforeApprove: async (live) => approvalLook(input, p, await look(), live),
        logApproval: async () => input.approval.logApproval(),
        beforeSubmit: beforeSubmitLook,
        lookUpPosted,
      })
    } else {
      result = await publish({
        ...shared,
        decision,
        writer: input.writer(),
        beforeSubmit: beforeSubmitLook,
        lookUpPosted: () => lookUpPosted(false),
        ...(p.own ? { own: true as const } : {}),
      })
    }
  } else {
    result = await publish({ ...shared, decision, writer: input.writer() })
  }
  if ('body' in result && result.body !== undefined) trace.body = result.body
  if ('answered' in result && result.answered !== undefined) trace.answered = result.answered
  // merged since the step's first read: every notice from here says so
  if ('merged' in result && result.merged !== undefined) p.merged = true
  switch (result.kind) {
    case 'approved':
      trace.reviewId = result.reviewId
      trace.posted = true
      return approved(input, p, result.reviewId)
    case 'requested':
      trace.reviewId = result.reviewId
      trace.posted = true
      return requested(
        input,
        p,
        result.reviewId,
        result.inline === null ? REQUEST_FOUND_NOTE : undefined,
      )
    case 'request_unconfirmed':
      return notice(input, p, REQUEST_UNCONFIRMED_SUMMARY, result.sentence)
    case 'request_failed':
      // The ledger row stays, so there is no second attempt: the review is a private draft and a request that may exist is reconciled later.
      trace.reviewId = result.reviewId
      return {
        notification: reviewNotification(input, result.reviewId, {
          kind: 'needs_you',
          counts: countsOf(p.findings),
          summary: result.maybePosted ? MAYBE_REQUESTED_SUMMARY : REQUEST_FAILED_SUMMARY,
        }),
        ...outcomeFor(input, p, 'needs_you', result.reviewId),
        note: `${result.maybePosted ? MAYBE_REQUESTED_NOTE : SENTENCES.request_failed}: ${WRITE_FAILURE_WORDS[result.failure]}`,
        events: [],
        reviewId: result.reviewId,
      }
    case 'posted':
      trace.reviewId = result.reviewId
      trace.posted = true
      if (result.merged !== undefined) return postedMerged(input, p, result.reviewId)
      return posted(
        input,
        p,
        result.reviewId,
        undefined,
        result.notApproved,
        result.notApprovedSentence,
        result.notRequested ?? p.barred,
        result.checksRunningOnly === true,
      )
    case 'approval_failed': {
      // The record exists, so there is no second attempt: the review is a private draft and an approval that may exist is reconciled later.
      trace.reviewId = result.reviewId
      return {
        notification: reviewNotification(input, result.reviewId, {
          kind: 'needs_you',
          counts: countsOf(p.findings),
          summary: result.maybePosted ? MAYBE_APPROVED_SUMMARY : APPROVAL_FAILED_SUMMARY,
        }),
        ...outcomeFor(
          input,
          p,
          'needs_you',
          result.reviewId,
          result.maybePosted ? { unconfirmedApproval: true } : {},
        ),
        note: `${result.maybePosted ? MAYBE_APPROVED_NOTE : SENTENCES.approval_failed}: ${WRITE_FAILURE_WORDS[result.failure]}`,
        events: [],
        reviewId: result.reviewId,
      }
    }
    case 'approval_unconfirmed':
      return notice(input, p, APPROVAL_UNCONFIRMED_SUMMARY, result.sentence, [], true, {
        unconfirmedApproval: true,
      })
    case 'own_not_posted':
      return ownNotice(
        input,
        p,
        [`${OWN_NOT_POSTED_PREFIX}${OWN_NOT_POSTED_WHY[result.why]}.`, ...ownMatters(p)],
        `${SENTENCES.own_not_posted}: ${OWN_NOT_POSTED_WORDS[result.why]}`,
        false,
      )
    case 'kept_as_draft':
      trace.reviewId = result.reviewId
      return keptAsDraft(input, p, result.reviewId, result.why)
    case 'drafted': {
      trace.reviewId = result.reviewId
      const what =
        decision.kind === 'needs-you'
          ? `private draft left, it needs you; ${whyWords(decision)}`
          : `${SENTENCES.drafted}; ${whyWords(decision)}`
      return recorded(input, p, result.reviewId, what)
    }
    case 'pending_review_exists':
      // A crash can leave PRowlet's own pending review on GitHub with no record of it: take it over.
      return (
        heldPending(input, p, (await owned()).pending, trace, result.why) ??
        notice(
          input,
          p,
          NONE_FOUND_SUMMARY,
          'nothing posted; the pending review GitHub reported was not in the list',
        )
      )
    case 'write_failed': {
      if (result.failure === 'refused_after_stop') {
        return {
          note: 'nothing posted; a stop was asked for before the first write',
          events: [],
          reviewId: null,
          stopped: true,
        }
      }
      // These may mean GitHub made the review and the answer was lost: look before declaring failure.
      if (AMBIGUOUS.has(result.failure)) {
        const found = (await owned()).pending
        if (found.kind === 'own') {
          trace.reviewId = found.id
          return recorded(
            input,
            p,
            found.id,
            'private draft left for you; the write was cut short, but the draft is on the pull request and is recorded',
            result.why,
          )
        }
      }
      if (result.maybePosted === true) {
        const approving = result.approving === true
        const requesting = result.requesting === true
        return notice(
          input,
          p,
          requesting
            ? MAYBE_REQUESTED_SUMMARY
            : approving
              ? MAYBE_APPROVED_SUMMARY
              : MAYBE_POSTED_SUMMARY,
          `check the pull request, the ${requesting ? 'request for changes' : approving ? 'approval' : 'comments'} may have been posted; ${WRITE_FAILURE_WORDS[result.failure]}`,
          [],
          true,
          approving ? { unconfirmedApproval: true } : {},
        )
      }
      // The text of the review is in the review record: the owner is told where to read it.
      return notice(
        input,
        p,
        result.body === undefined
          ? WRITE_FAILED_SUMMARY
          : keptTextSummary(
              result.failure === 'rate_limited',
              decision.kind === 'draft' || result.why !== undefined,
            ),
        `${SENTENCES.write_failed}; ${WRITE_FAILURE_WORDS[result.failure]}`,
      )
    }
    case 'review_too_long':
      return notice(input, p, TOO_LONG_SUMMARY, result.sentence)
    case 'bad_input':
      return notice(input, p, BAD_INPUT_SUMMARY, result.sentence, [
        'the review could not be posted because of a fault in PRowlet, not in the pull request: its publisher refused the input',
      ])
    case 'merged_not_posted':
      return mergedNotPosted(input, p)
    case 're_review_needed':
      // The head moved while the review ran: the job goes back to the queue, and its claim carries it to the new head.
      return { ...quiet(result.sentence), moved: true }
    case 'own_pull_request':
    case 'closed':
    case 'pull_request_gone':
      return quiet(result.sentence)
    case 'now_a_draft':
    case 'facts_failed': {
      // on his own pull request the owner was promised a Comment, so its absence is told and the review is listed
      if (!p.own) return quiet(result.sentence)
      const said = [`${OWN_NOT_POSTED_PREFIX}${OWN_NOT_POSTED_WHY[result.kind]}.`, ...ownMatters(p)]
      return ownNotice(input, p, said, result.sentence, input.dry)
    }
    case 'silent':
    case 'needs_you_no_write':
      return quiet(result.sentence)
  }
}

/** A notice about the owner's own pull request never sends them to review it: they wrote it. */
function inOwnWords(input: PublishStepInput, result: PublishStepResult): PublishStepResult {
  const notification = result.notification
  const summary = notification?.summary ?? null
  if (!isOwnPull(input.job.author, input.state.login) || notification === undefined) return result
  return summary === null
    ? result
    : { ...result, notification: { ...notification, summary: ownWording(summary) } }
}

/**
 * Decides, and in a live run writes, what a finished review is worth on GitHub. It never throws: a
 * fault inside it ends as a needs-you notice (naming the pending review, if one was already made).
 */
export async function publishStep(input: PublishStepInput): Promise<PublishStepResult> {
  return inOwnWords(input, await decideAndWrite(input))
}

async function decideAndWrite(input: PublishStepInput): Promise<PublishStepResult> {
  const trace: Trace = { reviewId: null }
  try {
    // a request the owner dismissed on GitHub is settled before anything is decided or said of it
    if (!input.dry) {
      try {
        await input.requests?.refresh()
      } catch {
        // a row that cannot be checked stays as it is
      }
    }
    let p = await plan(input)
    // The review is decided first, with the request still standing: only a review that goes out on its findings can take
    // the request back, and then it is decided again so it can approve in the same breath.
    let tookBack: false | TookBack = false
    const fixed: Parameters<typeof takeBackRequest>[1] = {}
    if (!input.dry && !p.own && goesOutOnItsFindings(p)) {
      tookBack = await takeBackRequest(input, fixed)
      if (tookBack !== false) p = await plan(input)
    }
    const found = {
      ...(p.scan === undefined ? {} : { scan: p.scan }),
      ...(p.scanHold === undefined ? {} : { scanHeld: true as const }),
      ...(p.headMoved === undefined ? {} : { headMoved: p.headMoved }),
    }
    if (input.dry) return { ...dryEffect(input, p), ...found }
    const step = { ...(await liveEffect(input, p, trace, tookBack)), ...found }
    // What a checked review answered fixed is kept whether or not its Comment could be written: the next review is asked
    // only about what this one still listed, so a key dropped here would never be asked about again.
    if (!tookBack && fixed.keep !== undefined) {
      try {
        input.requests?.noteFixed(fixed.keep.row, fixed.keep.keys)
      } catch {
        // the keys are only a help for the next review: the row is as it was
      }
    }
    const marked = trace.answered === undefined ? step : { ...step, answered: trace.answered }
    const held = trace.scanHeld === true ? { ...marked, scanHeld: true as const } : marked
    return trace.body === undefined ? held : { ...held, draftText: trace.body }
  } catch {
    return unexpected(input, trace)
  }
}

function unexpected(input: PublishStepInput, trace: Trace): PublishStepResult {
  const { reviewId } = trace
  const note = 'could not decide what to post'
  // The notice names a review only while it is a draft: one already posted is not waiting for the owner to send it.
  const id = reviewId === null || trace.posted === true ? null : String(reviewId)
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
    note: input.dry ? `would tell you it needs you, with no draft; PRowlet ${note}` : note,
    events:
      reviewId === null
        ? []
        : [
            `check the pending review on the pull request: PRowlet failed after writing it (review ${reviewId})`,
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
