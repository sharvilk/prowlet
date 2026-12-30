// Turns the publication policy's decision into a review on GitHub, through the writer port and nothing
// else: a private pending draft, one review submitted as a Comment in a single request, (for an `approve` decision)
// one approval in a single request, or (for a `request-changes` decision) one request for changes in a single request.
// It never deletes a review and never takes one back: only withdraw.ts dismisses.
//
//   decision ─► the pull request read again ─► draft:    createPendingReview (the owner sends it)
//                                          ├─► comment:  beforeSubmit says go ─► createCommentReview
//                                          │             beforeSubmit says no ─► createPendingReview (a draft)
//                                          ├─► approve:  beforeApprove says go ─► logApproval ─► createApprovalReview
//                                          │             beforeApprove says no ─► the comment path above, with the reason
//                                          └─► request:  beforeRequest says go ─► the body is built and fits ─► logRequest
//                                                        (the ledger row, before anything is sent) ─► createChangesReview
//                                                        beforeRequest says no ─► the comment path above, with the reason
//
// A request for changes whose answer was lost, or that GitHub refused, is never taken for "not made": the review is
// looked for by its marker, and when it is not found the review is kept as a private draft and the owner is told it
// may be live. The ledger row stays, so a second request is never made on top of one that may stand.
//
// An approval whose reason is `approved_with_comments` carries the minors and nits like a Comment does: the same inline
// comments on the changed lines and the same lists in the body, under a neutral first line. In a posted review the nits
// are not inline: they are one closed `<details>` section at the end of the body, one line each (`[publishing] fold_nits`);
// a private draft keeps them inline and in full.
//
// A pull request merged while it was read is still told: whatever was decided, only the Comment can be written, with
// one line that says so, and nothing that would be a draft is made. One closed without merging gets nothing. An
// approval and a request for changes read the pull request a second time, after their own last look and before their
// record is written, so a merge or a close in between is seen too.
//
// The publish step (publishStep.ts) calls it. Every outcome is one of a closed set with a fixed sentence; no text from the
// model or from the pull request is ever put into an outcome.

import { isOwnPull } from './publication-policy.js'
import type { OutsideDiff } from './outsideDiff.js'
import { outsideOf } from './outsideDiff.js'
import { NOT_APPROVED_WHY, notApprovedSentence, onlyChecksRunning } from './approvalGates.js'
import type { NotApprovedWhy } from './approvalGates.js'
import { fingerprintOf } from './earlierFindings.js'
import type { Finding, Severity } from './findings.js'
import { CATEGORIES, LIMITS, SEVERITIES, diagramFits, isAboveNit, scrubText } from './findings.js'
import { USER_LOGIN } from './github-parse.js'
import { isRecord, wholeNumber } from './jsonShape.js'
import type { UnreadAnswer } from './lensLine.js'
import { markerFor } from './marker.js'
import { MAX_HIDDEN_PLACES } from './pretrust.js'
import type { HiddenInCode, ScanStops } from './pretrust.js'
import { readScan } from './stopCard.js'
import { detailLength, diagramBlock, joinReview, lineComment, reviewBlocks } from './reviewText.js'
import {
  fixFirstIds,
  requestingIds,
  reviewTextInput,
  standingOf,
  textFinding,
} from './reviewTextInput.js'
import type { Fit, Headline } from './reviewTextInput.js'
import { answeredThreads, mayBeAnswered, threadAddress } from './answeredComments.js'
import type { AnsweredMark, Answers } from './answeredComments.js'
import type { ThreadRead } from './threadReads.js'
import { inert, shown } from './shownText.js'
import { DEFAULT_FOOTER_STYLE, FOOTER_STYLES } from './publishingSettings.js'
import type { FooterStyle, NitDetail } from './publishingSettings.js'
import { isFileKind } from './lensLine.js'
import type { FileKind } from './fileKinds.js'
import type { Decision } from './publication-types.js'
import type { BigRead, FolderCount } from './panelResult.js'
import type { StateNote } from './prState.js'
import type {
  ApprovalWriter,
  CommentWriter,
  DraftWriter,
  RequestWriter,
  ReviewComment,
  WriteFailureKind,
} from './review-writer-types.js'
import { AMBIGUOUS, MAX_COMMENTS } from './review-writer-types.js'
import type { PullFacts as LivePullFacts } from './watch-types.js'

/** Whether a value read from an untrusted record is a function; the type says which one the caller expects of it. */
const callable = <T>(value: unknown): value is T => typeof value === 'function'

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

declare const cleanedBrand: unique symbol

/** A finding whose text went through the validator's cleaning and was checked again here. */
export type CleanedFinding = Finding & { readonly [cleanedBrand]: true }

const vouched = new WeakSet<object>()

/**
 * The finding as a `CleanedFinding`, or null when any of its text would change if the validator's
 * cleaning ran over it again (raw model text), or its severity, category or anchor is not one of the
 * known values, or its location is not a plain line number. The
 * publisher takes nothing but what this returns, and checks that again before it writes.
 */
export function asCleanedFinding(finding: Finding): CleanedFinding | null {
  const f: Record<string, unknown> = { ...finding }
  const stable = (text: string, kind: 'line' | 'prose' | 'code' | 'diagram'): boolean => {
    const done = scrubText(text, kind)
    return done !== null && done.text === text
  }
  if (!(SEVERITIES as readonly unknown[]).includes(f.severity)) return null
  if (!(CATEGORIES as readonly unknown[]).includes(f.category)) return null
  if (f.anchor !== 'inline' && f.anchor !== 'general') return null
  if (!isText(f.id) || !isRecord(f.source) || !isRecord(f.signals)) return null
  if (!isText(f.title) || !isText(f.body) || !isText(f.path)) return null
  if (!stable(f.title, 'line') || !stable(f.body, 'prose')) return null
  for (const extra of [f.evidence, f.suggestion]) {
    if (extra !== null && (typeof extra !== 'string' || !stable(extra, 'code'))) return null
  }
  if (f.diagram !== undefined && f.diagram !== null) {
    if (typeof f.diagram !== 'string' || !stable(f.diagram, 'diagram') || !diagramFits(f.diagram)) {
      return null
    }
  }
  // a fix that does not hold up is left out: it never costs the finding
  const { fix } = f
  if (
    fix !== undefined &&
    !(typeof fix === 'string' && fix !== '' && fix.length <= LIMITS.fix && stable(fix, 'line'))
  ) {
    delete f.fix
  }
  if (f.mustFix !== undefined) {
    const { mustFix } = f
    if (!isRecord(mustFix) || typeof mustFix.must !== 'boolean') return null
    if (typeof mustFix.why !== 'string' || !stable(mustFix.why, 'line')) return null
  }
  for (const n of [f.line, f.endLine]) {
    if (n !== null && !isCount(n)) return null
  }
  // A finding outside the diff that claims a line or an anchor is not one the validator made: it could become an
  // inline comment.
  if (f.outside !== undefined) {
    if (!isRecord(f.outside) || f.anchor !== 'general' || f.line !== null || f.endLine !== null) {
      return null
    }
  }
  const copy = Object.freeze(f) as unknown as CleanedFinding
  vouched.add(copy)
  return copy
}

export type PublishFindings = {
  /** Findings above a nit that stand. */
  blocking: readonly CleanedFinding[]
  /** Findings above a nit that the verifier could not disprove; always shown, worded as questions. */
  questions: readonly CleanedFinding[]
  /** Findings above a nit that the verifier dropped (refuted): listed in a draft as refuted, never in a Comment. */
  dropped: readonly CleanedFinding[]
  nits: readonly CleanedFinding[]
  /**
   * For a listed entry that absorbed other findings the examiner called the same problem: the absorbed ones that
   * are not refuted, keyed by the entry's id. The publisher ends that entry's text with one sentence naming where
   * they point. Absent when nothing was absorbed.
   */
  folded?: Readonly<Record<string, readonly CleanedFinding[]>>
  /**
   * The ids of the `blocking` entries that may ask for changes (see changeRequest.ts). Absent when the repository's
   * levels were not given. A request for changes lists them first, under "What needs a fix", and the Comment that says a
   * request still stands lists them the same way; every other review ignores the field.
   */
  requesting?: readonly string[]
  /**
   * The ids of the `blocking` and `questions` entries to fix before merging: they are named at the top of the review.
   * Absent when there is none.
   */
  fixFirst?: readonly string[]
  /** Set where nothing above a nit is approved (`strict`), so no finding is one that can follow the merge. */
  noneCanFollow?: true
}

/** Why a Comment that was decided was left as a private draft instead. */
export type NotPostedWhy = 'paused' | 'setting_changed' | 'skipped' | 'unreadable'

/**
 * Why a request for changes that was decided went out as the Comment it would have been. The first five are the
 * Comment's own last look (and the Comment then goes the way that look says, a draft when it says no); the rest are
 * the request's own.
 */
export type NotRequestedWhy =
  | NotPostedWhy
  | 'owner_switch_off'
  | 'not_opted_in'
  | 'dismissed'
  | 'request_standing'
  | 'request_refused_before'
  | 'owner_dismissed_request'
  | 'reviews_cut'
  | 'reviews_partial'
  | 'not_logged'
  | 'hidden_in_code'
  | 'own_review'
  | 'taken_off'
  | 'refused'
  | 'not_sent'
  | 'unread_before_write'

/** The pull request as GitHub shows it now. `null` from the reader means it no longer exists. */
export type LivePull = Pick<
  LivePullFacts,
  | 'repo'
  | 'number'
  | 'state'
  | 'merged'
  | 'draft'
  | 'headSha'
  | 'labels'
  | 'author'
  | 'requestedUsers'
  | 'requestedTeamIds'
  | 'repositoryId'
>

export type PullReader = (repo: string, number: number) => Promise<LivePull | null>

/**
 * How the findings of earlier reviews of this pull request stand now, for the body's "since the last review" section.
 * Titles and citations are cleaned text; a fixed one says where it was found fixed.
 */
export type Since = {
  /** The entries listed, at most `MAX_SINCE_LISTED` in all (open ones first). */
  fixed: readonly { title: string; cited: string }[]
  open: readonly { title: string; status: 'still' | 'unsure' }[]
  /** How many more fixed and open entries there were than are listed. */
  moreFixed: number
  moreOpen: number
  /** Findings of this review the owner had dismissed on this pull request, at most `MAX_DISMISSED_LISTED`; absent when there were none. They hold no approval, and the body lists them as dismissed. */
  dismissed?: readonly DismissedNote[]
  /** How many more dismissed findings there were than are listed. */
  moreDismissed?: number
  /** How many findings of this review one of the owner's notes set aside; absent when none. Only the count is ever posted, never the note or its id. */
  noteAside?: number
}

/**
 * A dismissed finding as the body lists it. `date` is the day the owner dismissed it, `YYYY-MM-DD` (UTC). `security` is
 * true when it is a security finding (security category or lens). `raised` is set when the dismissal does not reach the
 * finding this review reported (rated higher than the one dismissed, or a security finding the dismissed one was not):
 * it holds the approval as any finding does, and `was` is the severity the owner dismissed.
 */
export type DismissedNote = {
  severity: Severity
  path: string
  outside?: OutsideDiff
  title: string
  date: string
  security: boolean
  raised?: 'severity' | 'security'
  was?: Severity
}

/** The most dismissed findings the body lists; the rest are counted. */
export const MAX_DISMISSED_LISTED = 20

const DATE_TEXT = /^\d{4}-\d{2}-\d{2}$/
const RAISED = ['severity', 'security'] as const

/** The most earlier findings the body lists by title; the rest are counted ("and N more"). The publish input is read against the same limit. */
export const MAX_SINCE_LISTED = 50

/** How many findings of earlier reviews are fixed and how many are still open, listed or not. */
export const sinceCounts = (since: Since): { fixed: number; open: number } => ({
  fixed: since.fixed.length + since.moreFixed,
  open: since.open.length + since.moreOpen,
})

/** What the posted review says of how a big pull request was read, and what it left out. */
export type HowRead = Pick<
  BigRead,
  'lines' | 'notReached' | 'outOfMoney' | 'partial' | 'nothingLooked' | 'unread' | 'read'
>

type Shared = {
  /** The commit the review read: 40 lower-case hex digits (or 64). */
  reviewedHead: string
  /** How many times the owner has asked for a review of this head again (0 or absent: the first review); the marker carries it and the body says it is a second look. */
  again?: number
  /** PRowlet took back its own earlier request for changes just before this review: the body says so first. */
  tookBack?: true
  job: { repo: string; number: number; head: string }
  findings: PublishFindings
  lensesRan: readonly string[]
  /** The top-up's lists that did not finish, which the footer names beside it. */
  unfinishedLists?: number
  /** The readings whose answer was not read whole. */
  unreadAnswers?: readonly UnreadAnswer[]
  /** Required files the review did not open in full (hash-only lockfiles, files no Read covered). */
  notOpened: readonly string[]
  /** Deleted files and exempt binary files, which are never opened; the footer says which they are. */
  deleted: readonly string[]
  binary: readonly string[]
  /** Files only the reading pass opened: the footer names them as opened, not reviewed. Absent means none. */
  openedOnly?: readonly string[]
  /** `[publishing] footer_style`; absent means `full`. */
  footerStyle?: FooterStyle
  /** The kinds of the risk-listed files changed, which say why the scrutiny pass ran. */
  riskKinds?: readonly FileKind[]
  /** How many files the footer names before it counts the rest (`footer_files`); null or absent names them all. */
  footerFiles?: number | null
  /** For a big pull request, how it was read. */
  howRead?: HowRead
  /**
   * `[publishing] fold_nits`: a posted review lists every nit as one line in a closed section at the end of the body and
   * posts none inline (true, the default); false posts them as inline comments and a list in the open body. A draft never
   * folds: it shows its nits inline, in full.
   */
  foldNits?: boolean
  /** Whether the review starts with what to fix before merging; absent is true. */
  fixFirst?: boolean
  /**
   * `[publishing] nit_detail`: a posted review lists a nit by its place and title alone (`title`, the default); by its
   * place and title, then its first sentence (`short`); or with its whole body (`full`). Either way a folded nit
   * names where the same problem also shows. A draft always has the body.
   */
  nitDetail?: NitDetail
  /** `[publishing] diagrams`: a posted Comment carries a finding's diagram (true, the default) or leaves it out. A draft always has it. */
  diagrams?: boolean
  /** Where the change adds hidden characters to code: the body says each place in one fixed sentence, then how many more. Absent when it adds none. */
  hidden?: HiddenInCode
  /**
   * Set when the safety scan matched: the body says why PRowlet does not approve, with the places when this review
   * found them (null when an earlier review of the commit did). Absent otherwise.
   */
  scanHold?: { places: ScanStops | null }
  /** True when some of the review's text was replaced with a REDACTED marker: the body says so in one neutral line, never naming a kind or a count. */
  redacted?: boolean
  /** How many files the change touches. */
  changedFiles: number
  /** How many passes ran for this review and how long they took; absent when not known. */
  run?: { passes: number; minutes: number }
  /** PRowlet's own page as the package states it, which its name links to; absent writes the name alone. */
  prowletAddress?: string
  /** The owner's login, for the footer. */
  ownerLogin: string
  /** The signed-in account. */
  viewerLogin: string
  /** The points already answered in the pull request's threads: a comment that only repeats one is left out. Absent posts every comment. */
  answers?: Answers
  /** The pull request's state, read at publish time; empty when there is nothing to say. */
  stateNotes: readonly StateNote[]
  /** An approval is held for when running checks pass; only then does the review say that one follows. */
  approvalFollows?: true
  /** A request for changes of PRowlet's own stays because this review's second reading did not finish. */
  requestStill?: true
  /** The first approval gate that does not hold, for a review whose decision gave no reason. */
  heldBy?: NotApprovedWhy
  /** How the earlier findings stand; absent when the pull request had none. */
  since?: Since
  /** Set when the owner was asked only through a team: that team's plain slug, or null when there is none to name. */
  team?: { slug: string | null }
  readPull: PullReader
}

/** A draft, a needs-you item that keeps its draft, or nothing to write: only the draft call is offered. */
export type DraftInput = Shared & {
  decision: Exclude<Decision, { kind: 'comment' }>
  writer: DraftWriter
}

/** A Comment: also the last look before it is posted, and the way to find a review that may already be posted. */
export type CommentInput = Shared & {
  decision: Extract<Decision, { kind: 'comment' }>
  writer: CommentWriter
  /**
   * Asked right after the pull request was read again and passed, right before the Comment is posted:
   * not paused, the repository still says `post`, no skip label or author, the owner still a requested
   * reviewer. Null lets the Comment go; a reason leaves the review a private draft.
   */
  beforeSubmit: (live: LivePull) => Promise<NotPostedWhy | null>
  /** The id of a review the owner already submitted that carries this head's marker, or null (also when it is not there yet or the list cannot be read). */
  lookUpPosted: () => Promise<number | null>
  /**
   * The pull request is the owner's own: the Comment is the only thing that may be written. Without it nothing is
   * written on an own pull request, and when the last look says no it leaves no draft either.
   */
  own?: true
}

/** Why the last look held an approval back, with the state notes it read when the pull request's state is the reason. */
export type ApprovalHold = { why: NotApprovedWhy; notes?: readonly StateNote[] }

/**
 * An approval: the last look for it, the record that is written before it is posted, and everything a
 * Comment needs for when the look says no (the review then goes out as the Comment the policy would have chosen).
 */
export type ApproveInput = Shared & {
  decision: Extract<Decision, { kind: 'approve' }>
  writer: ApprovalWriter
  /**
   * Asked right after the pull request was read again and passed, right before the approval is written: every
   * approval gate over facts read now. Null lets it go; a reason holds the approval back.
   */
  beforeApprove: (live: LivePull) => Promise<ApprovalHold | null>
  /**
   * Writes the approval record for this head before anything is posted: `logged` is the first time, `already`
   * means an earlier attempt logged it (so a second approval is never made); a throw means it could not be
   * written, and nothing is approved.
   */
  logApproval: () => Promise<'logged' | 'already'>
  /** The Comment's own last look, asked only when the approval was held back. */
  beforeSubmit: (live: LivePull) => Promise<NotPostedWhy | null>
  /** The id of a review the owner already submitted for this head (an approval when `approved`), or null. */
  lookUpPosted: (approved: boolean) => Promise<number | null>
}

/**
 * A request for changes: the last look for it, the ledger row that is written before it is sent, and everything a
 * Comment needs for when the look says no (the review then goes out as the Comment the policy would have chosen).
 */
export type ChangesInput = Shared & {
  decision: Extract<Decision, { kind: 'request-changes' }>
  /** The draft and Comment calls a request that is held back or fails falls back on. */
  writer: CommentWriter
  /** The one fixed-event call that requests changes, on its own object. */
  requestWriter: RequestWriter
  /**
   * Asked right after the pull request was read again and passed, right before the request is written: the owner's
   * switch, the pause, the repository's settings, the owner's dismissals and notes, the head and the pull request's
   * state, all read now. Null lets it go; a reason (anything that cannot be read is one) sends the review out as a
   * Comment.
   */
  beforeRequest: (live: LivePull) => Promise<NotRequestedWhy | null>
  /**
   * Writes the ledger row of this request, with the keys of the findings it rests on (`fingerprintOf(path, category,
   * title)` of each), before anything is sent and only once the body is known to fit: `logged` the first time,
   * `already` when this pull request has a live row (so a second request is never made); a throw means it could not be
   * written, and nothing is requested.
   */
  logRequest: (findingKeys: readonly string[]) => Promise<'logged' | 'already'>
  /** The Comment's own last look, asked only when the request was held back. */
  beforeSubmit: (live: LivePull) => Promise<NotPostedWhy | null>
  /** The id of a review the owner already submitted for this head (a request for changes when `requested`), or null. */
  lookUpPosted: (requested: boolean) => Promise<number | null>
  /**
   * Asked once after a refusal that proves nothing was made: the id of PRowlet's own request when the reviews show it,
   * `none` when they were read and it is not there, `unreadable` when they could not be read. Absent counts as `unreadable`.
   */
  lookUpOnce?: () => Promise<number | 'none' | 'unreadable'>
  /** Settles the ledger row of a request that was never made; false (or a throw) when it could not be settled. Absent counts as false. */
  notMade?: () => boolean
  /** Waits that many milliseconds; used to give GitHub the time it asked for before the Comment that follows a rate-limited request. Absent means no wait. */
  waitRetry?: (ms: number) => Promise<void>
  /**
   * Asked right before the request is written, with the keys of the findings it would rest on: reads the whole reviews
   * list once. `adopted` when a request of PRowlet's own that no ledger row knew of stands on the pull request (it is now
   * tracked as the live request, and no new one is made), `none` when the list was read and there is none, `cut` when the
   * pull request has more reviews than are read (no request is ever made on it), `partial` when the list was cut for
   * another reason (a next page that could not be followed), `unreadable` when a page could not be read or the record
   * could not be written (no request is made now). Absent counts as `none`.
   */
  adoptOrphan?: (
    findingKeys: readonly string[],
  ) => Promise<'adopted' | 'none' | 'cut' | 'partial' | 'unreadable'>
}

export type PublishInput = DraftInput | CommentInput | ApproveInput | ChangesInput

export type PublishOutcome =
  | {
      kind: 'drafted'
      reviewId: number
      inline: number
      inBody: number
      sentence: string
      /** The review body that was sent and accepted. */
      body: string
    }
  | {
      kind: 'posted'
      reviewId: number
      /** Null when the Comment was found by the lookup: its own layout is not known. */
      inline: number | null
      inBody: number | null
      sentence: string
      /** The body that was sent; when the answer was lost and the review was found, the body of the last attempt (absent if none was built). */
      body?: string
      /** The comments left off the lines because their points were answered; absent when none was. */
      answered?: readonly AnsweredMark[]
      /** Set on a short Comment, and why it is not an approval: the exact reason, which the Comment itself words for its author. */
      notApproved?: NotApprovedWhy
      /** The exact sentence for `notApproved` (for `state`, the first blocking note's clause), for the owner's notification. */
      notApprovedSentence?: string
      /** With `notApproved` `state`: the checks still running are the only note that blocks (a hold may wait for them). */
      checksRunningOnly?: true
      /** Set on a Comment that a decided request for changes became, and why: the request's own reasons only (the Comment's own last look says its own). */
      notRequested?: Exclude<NotRequestedWhy, NotPostedWhy>
      /** The pull request was merged while it was read; `laterHead` when with a commit this review did not read. */
      merged?: Merged
    }
  /** Merged while it was read, and the review would have been a draft: nothing is written. `why` when a Comment's last look said no. */
  | { kind: 'merged_not_posted'; why?: NotPostedWhy; sentence: string }
  | { kind: 'kept_as_draft'; reviewId: number; why: NotPostedWhy; sentence: string; body: string }
  | {
      kind: 'approved'
      reviewId: number
      inline: number | null
      inBody: number | null
      /** The comments left off the lines because their points were answered; absent when none was. */
      answered?: readonly AnsweredMark[]
      sentence: string
      /** The body that was sent; when the answer was lost and the review was found, the body of the last attempt (absent if none was built). */
      body?: string
    }
  | { kind: 'approval_unconfirmed'; sentence: string }
  | {
      kind: 'requested'
      reviewId: number
      /** Null when the request was found by the lookup: its own layout is not known. */
      inline: number | null
      inBody: number | null
      /** The comments left off the lines because their points were answered; absent when none was. */
      answered?: readonly AnsweredMark[]
      sentence: string
      /** The body that was sent; when the answer was lost and the review was found, the body of the last attempt (absent if none was built). */
      body?: string
    }
  | { kind: 'request_unconfirmed'; sentence: string }
  | {
      kind: 'request_failed'
      /** The review kept as a private draft in place of the request. */
      reviewId: number
      /** The body of that draft. */
      body: string
      failure: WriteFailureKind
      /** The request may be on the pull request: true unless GitHub was never asked or refused it for certain. */
      maybePosted: boolean
      sentence: string
    }
  | {
      kind: 'approval_failed'
      /** The review kept as a private draft in place of the approval. */
      reviewId: number
      /** The body of that draft. */
      body: string
      failure: WriteFailureKind
      /** GitHub's answer was lost and no approval was found: it may be on the pull request. */
      maybePosted: boolean
      sentence: string
    }
  | { kind: 'silent'; sentence: string }
  | { kind: 'needs_you_no_write'; sentence: string }
  | { kind: 'own_pull_request'; sentence: string }
  /** The last look refused the Comment on the owner's own pull request: nothing was written, not even a draft. */
  | { kind: 'own_not_posted'; why: NotPostedWhy; sentence: string }
  | { kind: 're_review_needed'; sentence: string }
  | { kind: 'closed'; sentence: string }
  | { kind: 'now_a_draft'; sentence: string }
  | { kind: 'pull_request_gone'; sentence: string }
  | { kind: 'facts_failed'; sentence: string }
  | { kind: 'pending_review_exists'; why?: NotPostedWhy; merged?: Merged; sentence: string }
  | { kind: 'review_too_long'; sentence: string }
  | {
      kind: 'write_failed'
      failure: WriteFailureKind
      retryAfterMs?: number
      /** The text the write tried to send, so the review record keeps it; absent when none was built. */
      body?: string
      /** Set when the review was being made as the draft a Comment was turned into, and why. */
      why?: NotPostedWhy
      /** The pull request was merged while it was read. */
      merged?: Merged
      /** A Comment was sent and its answer lost, and it was not found afterwards: it may be on the pull request. */
      maybePosted?: true
      /** With `maybePosted`: what may be on the pull request is an approval, not a Comment. */
      approving?: true
      /** With `maybePosted`: what may be on the pull request is a request for changes. */
      requesting?: true
      sentence: string
    }
  | { kind: 'bad_input'; sentence: string }

/** How a pull request that was merged while it was read stands against the commit that was read. */
export type Merged = { laterHead: boolean }

/** What the owner is told when a Comment was decided and the review was left a private draft; one sentence per reason. */
export const NOT_POSTED_SUMMARIES: Readonly<Record<NotPostedWhy, string>> = {
  paused:
    'PRowlet was paused before the Comment could be posted, so the review stays a private draft for you to send.',
  setting_changed:
    'The repository no longer posts reviews, so the review stays a private draft for you to send.',
  skipped:
    'The pull request or its author is now on a skip list, so the review stays a private draft for you to send.',
  unreadable:
    'The check right before posting could not be made, so the review stays a private draft for you to send.',
}

/** A marker a reader can see in posted text: `REDACTED-secret`, `REDACTED-github-token`. */
const SHOWN_MARKER = /REDACTED-[a-z]/

export const SENTENCES = {
  drafted: 'a private draft review was left for the owner to check and send',
  posted: 'a Comment review was posted for the owner',
  silent: 'nothing was written: the policy decided to stay silent',
  needs_you_no_write:
    'nothing was written: this pull request needs the owner, and no draft is allowed',
  approved: 'an approval was posted for the owner',
  approval_failed: 'the approval could not be posted, so the review was left as a private draft',
  approval_unconfirmed:
    'nothing was written: an earlier attempt recorded an approval for this head and no review was found, so a second one is not made',
  requested: 'a request for changes was posted for the owner',
  request_failed:
    'the request for changes could not be posted, so the review was left as a private draft',
  request_unconfirmed:
    'nothing was written: an earlier attempt recorded a request for changes on this pull request and no review was found, so a second one is not made',
  own_pull_request: "nothing was written: the pull request is the owner's own",
  own_not_posted: "nothing was written: the Comment on the owner's own pull request was not posted",
  re_review_needed:
    'nothing was written: the pull request moved since it was reviewed, so it needs a new review',
  closed: 'nothing was written: the pull request is closed or merged',
  merged_not_posted:
    'nothing was written: the pull request was merged meanwhile, and no draft is made on a merged pull request',
  now_a_draft: 'nothing was written: the pull request is a draft now',
  pull_request_gone: 'nothing was written: the pull request could not be found',
  facts_failed: 'nothing was written: the pull request could not be read again before writing',
  pending_review_exists:
    "nothing was written: a pending review already exists on this pull request and may be the owner's own, so it needs the owner",
  review_too_long:
    'nothing was written: the review is too long to post even with every finding shown by title',
  write_failed: 'the review could not be written',
  bad_input: 'nothing was written: the publisher was given input it does not accept',
} as const

/** GitHub refuses a review text over 65,536 characters; the body stays well under it. */
const MAX_BODY_CHARS = 60_000

type Fixed =
  | 'drafted'
  | 'posted'
  | 'approved'
  | 'approval_failed'
  | 'requested'
  | 'request_failed'
  | 'kept_as_draft'
  | 'write_failed'

function outcome<K extends Exclude<PublishOutcome['kind'], Fixed>>(
  kind: K,
): Extract<PublishOutcome, { kind: K }> {
  return { kind, sentence: SENTENCES[kind] } as Extract<PublishOutcome, { kind: K }>
}

export { inert, shown }

/** The fixed sentence that opens a question's text, so it reads as one. */
export const QUESTION_LEAD =
  'PRowlet could not rule this out. Could you confirm whether it is a problem?'

export { diagramBlock }

type Folded = NonNullable<PublishFindings['folded']>

/** Every path the review names, so that a comment and the review shorten a file the same way. */
const namedPaths = (findings: PublishFindings): string[] =>
  [
    ...findings.blocking,
    ...findings.questions,
    ...findings.dropped,
    ...findings.nits,
    ...Object.values(findings.folded ?? {}).flat(),
  ].map((finding) => finding.path)

function anchored(finding: CleanedFinding): boolean {
  return finding.anchor === 'inline' && finding.line !== null
}

function asComment(input: ReadInput, finding: CleanedFinding): ReviewComment {
  const line = finding.line ?? 1
  const end = finding.endLine
  const at = {
    repo: input.job.repo,
    head: input.reviewedHead,
    read: {
      total: 0,
      inFull: 0,
      diffOnly: [],
      nothingToOpen: input.deleted.map((path) => ({ path, why: 'deleted' as const })),
    },
  }
  const base: ReviewComment = {
    path: finding.path,
    line: end !== null && end > line ? end : line,
    side: 'RIGHT',
    body: lineComment(
      textFinding(input, finding, { full: true, onLine: false }),
      standingOf(input, finding),
      at,
      namedPaths(input.findings),
    ),
  }
  return end !== null && end > line ? { ...base, startLine: line, startSide: 'RIGHT' } : base
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/**
 * The findings counted by severity, highest first, then questions, refuted ones and nits: `2 minor
 * findings and 1 question`, `1 major finding`, or `no findings`.
 */
export function countLine(findings: PublishFindings): string {
  const parts: string[] = []
  for (const severity of ['blocker', 'major', 'minor'] as const) {
    const n = findings.blocking.filter((f) => f.severity === severity).length
    if (n > 0) parts.push(plural(n, `${severity} finding`, `${severity} findings`))
  }
  const counted: [number, string, string][] = [
    [findings.questions.length, 'question', 'questions'],
    [findings.dropped.length, 'refuted finding', 'refuted findings'],
    [findings.nits.length, 'nit', 'nits'],
  ]
  for (const [n, one, many] of counted) if (n > 0) parts.push(plural(n, one, many))
  if (parts.length === 0) return 'no findings'
  const last = parts.pop() as string
  return parts.length === 0 ? last : `${parts.join(', ')} and ${last}`
}

/** The hidden-character places tested field by field, with their own copy, or null. */
function readHidden(value: unknown): HiddenInCode | null {
  if (!isRecord(value) || !Array.isArray(value.places)) return null
  const places: HiddenInCode['places'] = []
  for (const entry of value.places as unknown[]) {
    if (!isRecord(entry)) return null
    const { path, line } = entry
    const cp = wholeNumber(entry.cp)
    if (!isText(path) || !isCount(line) || cp === null || cp > 0x10ffff) return null
    places.push({ path, line, cp })
  }
  const more = wholeNumber(value.more)
  if (more === null || places.length > MAX_HIDDEN_PLACES) return null
  return { places, more }
}

/** How many findings the owner's notes set aside: the one count the posted review, the verdict and a held approval's body all use. */
export const noteAsideCount = (aside: readonly unknown[] | undefined): number => aside?.length ?? 0

/** The review's comments on changed lines, and what its body has to know of them. */
type Plan = {
  comments: ReviewComment[]
  onLine: ReadonlySet<CleanedFinding>
  /** How many findings the body lists, the ones it only says can follow left out. */
  inBody: number
  /** True when an inline comment's text shows a REDACTED marker. */
  inlineMarker: boolean
}

/** The review's text with the marker as its last line. */
function render(
  input: ReadInput,
  attempt: Plan,
  marker: string,
  posted: boolean,
  fit: Omit<Fit, 'redacted'>,
): string {
  const written = (redacted: boolean): string =>
    joinReview(reviewBlocks(reviewTextInput(input, attempt.onLine, posted, { ...fit, redacted })))
  let text = written(false)
  // The closing note explains a marker the reader can see; text that was replaced only in a place that is not posted
  // (a refuted candidate, a dropped diagram) leaves nothing to explain.
  if (input.redacted && (attempt.inlineMarker || SHOWN_MARKER.test(text))) text = written(true)
  return `${text}\n\n${marker}`
}

/**
 * The review body that fits GitHub's limit, or null when even titles alone do not. Full text when everything fits;
 * otherwise as many full items as fit (the request's own first, then questions, findings, refuted ones and nits), the
 * rest by title, and a sentence saying how many are title-only. Nothing is cut silently.
 */
function bodyFor(input: ReadInput, attempt: Plan, marker: string, posted: boolean): string | null {
  const { blocking, questions, dropped, nits } = input.findings
  const { onLine } = attempt
  const asks = requestingIds(input)
  const first = fixFirstIds(input)
  const inBody = blocking.filter((f) => !onLine.has(f))
  const rest = inBody.filter((f) => !asks.has(f.id))
  const follows = (f: CleanedFinding): boolean => first.size > 0 && !first.has(f.id)
  const listedNits = nits.filter((nit) => input.foldNits || !onLine.has(nit))
  // A nit shown by its title alone is not a candidate for full text, and is not counted as cut for size; a nit the
  // fold leaves out is not listed at all.
  const candidates = (nitLimit: number): CleanedFinding[] => [
    ...inBody.filter((f) => asks.has(f.id)),
    ...questions,
    ...rest.filter((f) => !follows(f)),
    ...rest.filter(follows),
    ...dropped,
    ...(input.nitDetail === 'full' ? listedNits.slice(0, nitLimit) : []),
  ]
  let ordered = candidates(Infinity)
  const whole = { full: new Set(ordered), titlesOnly: 0, files: Infinity, nits: Infinity }
  const everything = render(input, attempt, marker, posted, whole)
  if (everything.length <= MAX_BODY_CHARS) return everything
  // Every finding by title; the count in the notice is the largest it can be, so a budget made with it always holds.
  let unlinked: { unlinked?: true } = {}
  const titles = (files: number, nitLimit: number): number =>
    render(input, attempt, marker, posted, {
      full: new Set(),
      titlesOnly: candidates(nitLimit).length,
      files,
      nits: nitLimit,
      ...unlinked,
    }).length
  /** The largest count up to `most` that still fits. */
  const largest = (most: number, size: (count: number) => number): number => {
    let low = 0
    let high = most
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (size(middle) <= MAX_BODY_CHARS) low = middle
      else high = middle - 1
    }
    return low
  }
  // Nits are shortened first: when the titles alone overflow, the fold lists as many nits as fit and counts the rest.
  // When even then they do not fit, the same is tried with no place linked, before giving up.
  let nitLimit = Infinity
  let files = Infinity
  for (;;) {
    nitLimit = Infinity
    if (input.foldNits && titles(Infinity, Infinity) > MAX_BODY_CHARS) {
      nitLimit = largest(listedNits.length, (limit) => titles(Infinity, limit))
    }
    ordered = candidates(nitLimit)
    // Many long file names can overflow the body by themselves: list as many as the room allows, and count the rest.
    if (titles(Infinity, nitLimit) <= MAX_BODY_CHARS || titles(0, nitLimit) <= MAX_BODY_CHARS) break
    if (unlinked.unlinked) return null
    unlinked = { unlinked: true }
  }
  if (titles(files, nitLimit) > MAX_BODY_CHARS) {
    const named =
      input.notOpened.length +
      input.deleted.length +
      input.binary.length +
      (input.openedOnly?.length ?? 0)
    files = largest(named, (count) => titles(count, nitLimit))
  }
  let room = MAX_BODY_CHARS - titles(files, nitLimit)
  const at = {
    repo: input.job.repo,
    head: input.reviewedHead,
    read: { total: 0, inFull: 0, diffOnly: [] },
    ...unlinked,
  }
  const size = (item: CleanedFinding, full: boolean): number =>
    detailLength(textFinding(input, item, { full, onLine: false }), at)
  const chosen: CleanedFinding[] = []
  for (const item of ordered) {
    const extra = size(item, true) - size(item, false)
    if (extra <= room) {
      chosen.push(item)
      room -= extra
    }
  }
  for (;;) {
    const body = render(input, attempt, marker, posted, {
      full: new Set(chosen),
      titlesOnly: ordered.length - chosen.length,
      files,
      nits: nitLimit,
      ...unlinked,
    })
    if (body.length <= MAX_BODY_CHARS) return body
    if (chosen.pop() === undefined) return null
  }
}

function plan(input: ReadInput, allInBody: boolean): Plan {
  const wanted = input.foldNits
    ? input.findings.blocking
    : [...input.findings.blocking, ...input.findings.nits]
  const inline: CleanedFinding[] = []
  const rest: CleanedFinding[] = []
  let places = 0
  for (const finding of wanted) {
    // an answered point takes its place among the comments and leaves it empty: no other finding moves up into it
    const commented = !allInBody && anchored(finding) && places < MAX_COMMENTS
    if (commented) places += 1
    if (commented && input.answeredAt?.has(finding) !== true) inline.push(finding)
    else rest.push(finding)
  }
  const comments = inline.map((finding) => asComment(input, finding))
  const asks = requestingIds(input)
  const first = fixFirstIds(input)
  // Listed, and not one of those only said to be able to follow.
  const listed = rest.filter(
    (f) => isAboveNit(f.severity) && (asks.has(f.id) || first.size === 0 || first.has(f.id)),
  )
  const nits = input.foldNits ? input.findings.nits : rest.filter((f) => !isAboveNit(f.severity))
  return {
    comments,
    onLine: new Set(inline),
    inBody:
      listed.length + input.findings.questions.length + input.findings.dropped.length + nits.length,
    inlineMarker: comments.some((comment) => SHOWN_MARKER.test(comment.body)),
  }
}

/** What `publish` keeps of its input after the one check: its own copy of every field it uses. */
type ReadInput = Omit<Shared, 'readPull' | 'hidden' | 'scanHold' | 'run' | 'prowletAddress'> & {
  run: { passes: number; minutes: number } | null
  prowletAddress: string | null
  decision: { kind: Decision['kind']; reason: Decision['reason']; draftAllowed: boolean }
  readPull: PullReader
  /** The caller says the pull request is the owner's own. */
  own: boolean
  /** The writer's draft call, read once at the check and bound to its writer. */
  create: DraftWriter['createPendingReview']
  /** The Comment pieces, read once and bound; null unless the decision is a comment or an approval. */
  comment: {
    post: CommentWriter['createCommentReview']
    beforeSubmit: CommentInput['beforeSubmit']
    lookUpPosted: ApproveInput['lookUpPosted']
  } | null
  /** The approval pieces, read once and bound; null unless the decision is an approval. */
  approval: {
    post: ApprovalWriter['createApprovalReview']
    before: ApproveInput['beforeApprove']
    log: ApproveInput['logApproval']
  } | null
  /** The request pieces, read once and bound; null unless the decision is a request for changes. */
  changes: {
    post: RequestWriter['createChangesReview']
    before: ChangesInput['beforeRequest']
    log: ChangesInput['logRequest']
    lookUpOnce: NonNullable<ChangesInput['lookUpOnce']> | null
    notMade: NonNullable<ChangesInput['notMade']> | null
    waitRetry: NonNullable<ChangesInput['waitRetry']> | null
    adoptOrphan: NonNullable<ChangesInput['adoptOrphan']> | null
  } | null
  foldNits: boolean
  fixFirst: boolean
  nitDetail: NitDetail
  diagrams: boolean
  redacted: boolean
  hidden: HiddenInCode | null
  scanHold: { places: ScanStops | null } | null
  /** What the review's first lines are about. */
  headline: Headline
  /** Why a short Comment is not an approval. */
  notApproved: NotApprovedWhy
  /** The decision is an approval that lists minor findings. */
  listsMinors: boolean
  /** Set by the last look when the pull request was merged meanwhile; see `onMerged`. */
  merged: Merged | null
  /** Set on the review that is written when some of its comments are left out because they were answered. */
  answeredAt?: ReadonlyMap<CleanedFinding, string>
  answeredMarks?: readonly AnsweredMark[]
}

const DECISION_KINDS: readonly string[] = [
  'silent',
  'needs-you',
  'draft',
  'comment',
  'approve',
  'request-changes',
]

/** A web address that nothing can leave a Markdown link from. */
const ADDRESS = /^https:\/\/[A-Za-z0-9._~/-]+$/

function readRun(value: unknown): { passes: number; minutes: number } | null {
  if (!isRecord(value)) return null
  const passes = wholeNumber(value.passes)
  const minutes = wholeNumber(value.minutes)
  return passes === null || minutes === null ? null : { passes, minutes }
}

function readCounts(value: unknown): { read?: { full: number; lightly: number; inPart: number } } {
  if (!isRecord(value)) return {}
  const full = wholeNumber(value.full)
  const lightly = wholeNumber(value.lightly)
  const inPart = wholeNumber(value.inPart)
  if (full === null || lightly === null || inPart === null) return {}
  return { read: { full, lightly, inPart } }
}

const MAX_NOTE_CHARS = 400

/** The state notes tested the same way, or null. */
function readNotes(value: unknown): StateNote[] | null {
  if (!Array.isArray(value)) return null
  const notes: StateNote[] = []
  for (const entry of value as unknown[]) {
    if (!isRecord(entry)) return null
    const { text, blocks, because, ownerSide, ownLimit } = entry
    if (!isText(text) || typeof blocks !== 'boolean') return null
    if (typeof ownerSide !== 'boolean' || typeof ownLimit !== 'boolean') return null
    if (text.length > MAX_NOTE_CHARS) return null
    if (because !== undefined && (!isText(because) || because.length > MAX_NOTE_CHARS)) return null
    notes.push({
      text,
      blocks,
      ownerSide,
      ownLimit,
      ...(because === undefined ? {} : { because }),
    })
  }
  return notes
}

/** The "since the last review" facts tested the same way: undefined when absent, null when malformed. */
function readSince(value: unknown): Since | undefined | null {
  if (value === undefined) return undefined
  if (!isRecord(value) || !Array.isArray(value.fixed) || !Array.isArray(value.open)) return null
  const fixedIn: unknown[] = [...value.fixed]
  const openIn: unknown[] = [...value.open]
  if (fixedIn.length + openIn.length > MAX_SINCE_LISTED) return null
  const more = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0
  if (!more(value.moreFixed) || !more(value.moreOpen)) return null
  const stable = (text: unknown): text is string => {
    if (!isText(text)) return false
    const done = scrubText(text, 'line')
    return done !== null && done.text === text
  }
  const fixed: { title: string; cited: string }[] = []
  for (const entry of fixedIn) {
    if (!isRecord(entry) || !stable(entry.title) || !stable(entry.cited)) return null
    fixed.push({ title: entry.title, cited: entry.cited })
  }
  const open: { title: string; status: 'still' | 'unsure' }[] = []
  for (const entry of openIn) {
    if (!isRecord(entry) || !stable(entry.title)) return null
    if (entry.status !== 'still' && entry.status !== 'unsure') return null
    open.push({ title: entry.title, status: entry.status })
  }
  const dismissed = readDismissed(value.dismissed, value.moreDismissed, stable)
  if (dismissed === null) return null
  const aside = value.noteAside
  if (aside !== undefined && (!more(aside) || aside === 0)) return null
  return {
    fixed,
    open,
    moreFixed: value.moreFixed,
    moreOpen: value.moreOpen,
    ...dismissed,
    ...(aside === undefined ? {} : { noteAside: aside }),
  }
}

/** The dismissed notes of a `Since`, tested the same way: an empty object when absent, null when malformed. */
function readDismissed(
  list: unknown,
  moreIn: unknown,
  stable: (text: unknown) => text is string,
): { dismissed: DismissedNote[]; moreDismissed: number } | Record<string, never> | null {
  if (list === undefined) return moreIn === undefined ? {} : null
  if (!Array.isArray(list)) return null
  const given: unknown[] = [...list]
  const more = moreIn === undefined ? 0 : moreIn
  if (given.length === 0 || given.length > MAX_DISMISSED_LISTED) return null
  if (typeof more !== 'number' || !Number.isInteger(more) || more < 0) return null
  const notes: DismissedNote[] = []
  for (const entry of given) {
    if (!isRecord(entry) || !stable(entry.title) || !stable(entry.path)) return null
    if (typeof entry.date !== 'string' || !DATE_TEXT.test(entry.date)) return null
    if (typeof entry.security !== 'boolean') return null
    const severity = SEVERITIES.find((candidate) => candidate === entry.severity)
    if (severity === undefined) return null
    const raised =
      entry.raised === undefined ? undefined : RAISED.find((one) => one === entry.raised)
    if (entry.raised !== undefined && raised === undefined) return null
    const was =
      entry.was === undefined ? undefined : SEVERITIES.find((candidate) => candidate === entry.was)
    if (entry.was !== undefined && was === undefined) return null
    notes.push({
      severity,
      path: entry.path,
      ...outsideOf(entry.outside),
      title: entry.title,
      date: entry.date,
      security: entry.security,
      ...(raised === undefined ? {} : { raised }),
      ...(was === undefined ? {} : { was }),
    })
  }
  return { dismissed: notes, moreDismissed: more }
}

/** A copy of a list whose entries are all strings, or null. */
function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const copy: unknown[] = [...value]
  return copy.every((entry) => typeof entry === 'string') ? (copy as string[]) : null
}

/** A copy of a list of folder counts, or null. */
function folderCounts(value: unknown): FolderCount[] | null {
  if (!Array.isArray(value)) return null
  const out: FolderCount[] = []
  for (const one of [...value] as unknown[]) {
    if (!isRecord(one)) return null
    const { folder, count, of } = one
    if (typeof folder !== 'string' || !isCount(count) || !isCount(of)) return null
    out.push({ folder, count: count as number, of: of as number })
  }
  return out
}

/** A copy of a list of findings the cleaning guard made, or null. */
function cleanedList(value: unknown): CleanedFinding[] | null {
  if (!Array.isArray(value)) return null
  const copy: unknown[] = [...value]
  return copy.every((entry) => typeof entry === 'object' && entry !== null && vouched.has(entry))
    ? (copy as CleanedFinding[])
    : null
}

/**
 * A copy of the `folded` map, or undefined when there is none, or null when it is malformed: not a record, a key
 * that is not the id of a listed entry, or a value that is empty or not made of vouched findings.
 */
function readFolded(
  value: unknown,
  lists: readonly (readonly CleanedFinding[])[],
): Folded | undefined | null {
  if (value === undefined) return undefined
  if (!isRecord(value)) return null
  const listed = new Set<string>(lists.flatMap((list) => list.map((entry) => entry.id)))
  const copy: Record<string, readonly CleanedFinding[]> = {}
  for (const [id, members] of Object.entries(value)) {
    const clean = cleanedList(members)
    if (!listed.has(id) || clean === null || clean.length === 0) return null
    copy[id] = clean
  }
  return copy
}

/** A copy of the `requesting` ids, or undefined when there are none given, or null when one is not the id of a listed standing entry. */
function readRequesting(
  value: unknown,
  blocking: readonly CleanedFinding[],
): readonly string[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  const listed = new Set<string>(blocking.map((entry) => entry.id))
  const ids: unknown[] = [...value]
  const named = ids.filter((id): id is string => typeof id === 'string' && listed.has(id))
  return named.length === ids.length && new Set(named).size === named.length ? named : null
}

const READINGS_UNREAD: readonly unknown[] = ['first', 'second', 'extra']

/** The readings not read whole, rebuilt from their two fields. It only words the review, so anything else is left out. */
function readUnread(value: unknown): { unreadAnswers?: UnreadAnswer[] } {
  if (!Array.isArray(value)) return {}
  const read = value.flatMap((entry: unknown): UnreadAnswer[] => {
    if (!isRecord(entry) || !READINGS_UNREAD.includes(entry['reading'])) return []
    const reading = entry['reading'] as UnreadAnswer['reading']
    const count = entry['count']
    const again = entry['readAgain'] === true ? { readAgain: true as const } : {}
    if (count === undefined) return [{ reading, ...again }]
    return isCount(count) ? [{ reading, count, ...again }] : []
  })
  return read.length === 0 ? {} : { unreadAnswers: read }
}

/** A copy of the `fixFirst` ids that name a listed entry. It only words the review, so anything else is left out. */
function readFixFirst(
  value: unknown,
  listed: readonly CleanedFinding[],
): { fixFirst?: readonly string[] } {
  if (!Array.isArray(value)) return {}
  const ids = new Set<unknown>(value)
  return { fixFirst: listed.filter((entry) => ids.has(entry.id)).map((entry) => entry.id) }
}

/**
 * The input tested field by field against its declared type, each field read once, or null. Nothing
 * else in `publish` runs before this, and nothing after it reads `given` again.
 */
function readInput(given: PublishInput): ReadInput | null {
  try {
    const {
      decision,
      reviewedHead,
      again,
      tookBack,
      job,
      findings,
      lensesRan,
      notOpened,
      deleted,
      binary,
      openedOnly,
      footerFiles,
      footerStyle,
      riskKinds,
      unfinishedLists,
      unreadAnswers,
      foldNits,
      fixFirst,
      nitDetail,
      diagrams,
      stateNotes,
      approvalFollows,
      requestStill,
      heldBy,
      since,
      team,
      beforeSubmit,
      lookUpPosted,
      beforeApprove,
      logApproval,
      beforeRequest,
      logRequest,
      lookUpOnce,
      notMade,
      waitRetry,
      adoptOrphan,
      requestWriter,
      answers,
      own,
      ownerLogin,
      viewerLogin,
      readPull,
      writer,
    } = given as unknown as Record<string, unknown>
    if (!isRecord(decision) || !isRecord(job) || !isRecord(findings) || !isRecord(writer)) {
      return null
    }
    const { kind, reason, summary, draftAllowed, noFindingsDue, notApproved, requestStands } =
      decision
    if (typeof kind !== 'string' || !DECISION_KINDS.includes(kind) || !isText(reason)) return null
    if (kind === 'needs-you' && (!isText(summary) || typeof draftAllowed !== 'boolean')) return null
    if (kind === 'silent' && typeof noFindingsDue !== 'boolean') return null
    const { repo, number, head } = job
    const { blocking, questions, dropped, nits } = findings
    if (!isText(repo) || !isCount(number) || !isText(head)) return null
    const asks = again === undefined ? 0 : again
    if (typeof asks !== 'number') return null
    if (tookBack !== undefined && tookBack !== true) return null
    if (!isText(reviewedHead) || markerFor(reviewedHead, asks) === null) return null
    if (!isText(ownerLogin) || !USER_LOGIN.test(ownerLogin) || !isText(viewerLogin)) return null
    const create = writer.createPendingReview
    if (typeof readPull !== 'function' || typeof create !== 'function') return null
    const post =
      kind === 'comment' || kind === 'approve' || kind === 'request-changes'
        ? writer.createCommentReview
        : null
    const lookUp = callable<ApproveInput['lookUpPosted']>(lookUpPosted) ? lookUpPosted : null
    const submitLook = callable<CommentInput['beforeSubmit']>(beforeSubmit) ? beforeSubmit : null
    const piecesGiven = typeof post === 'function' && submitLook !== null && lookUp !== null
    if ((kind === 'comment' || kind === 'request-changes') && !piecesGiven) return null
    // The approval call is read only for an approval decision, like the Comment call is for a Comment.
    const approve = kind === 'approve' ? writer.createApprovalReview : undefined
    const approveLook = callable<ApproveInput['beforeApprove']>(beforeApprove)
      ? beforeApprove
      : null
    const logger = callable<ApproveInput['logApproval']>(logApproval) ? logApproval : null
    const approvable =
      kind === 'approve' &&
      piecesGiven &&
      typeof approve === 'function' &&
      approveLook !== null &&
      logger !== null
    // An approval without everything it needs is refused, like any input of the wrong shape.
    if (kind === 'approve' && !approvable) return null
    // So is a request for changes: its call, its last look and its ledger write are all needed, and its text must have findings to list.
    const requestPort = kind === 'request-changes' ? requestWriter : undefined
    const request =
      kind === 'request-changes' && isRecord(requestPort)
        ? requestPort.createChangesReview
        : undefined
    const requestLook = callable<ChangesInput['beforeRequest']>(beforeRequest)
      ? beforeRequest
      : null
    const requestLog = callable<ChangesInput['logRequest']>(logRequest) ? logRequest : null
    const requestable =
      kind === 'request-changes' &&
      piecesGiven &&
      typeof request === 'function' &&
      requestLook !== null &&
      requestLog !== null
    if (kind === 'request-changes' && !requestable) return null
    if (requestStands !== undefined && requestStands !== true) return null
    if (requestStands === true && kind !== 'comment') return null
    if (notApproved !== undefined && !NOT_APPROVED_WHY.includes(notApproved as NotApprovedWhy)) {
      return null
    }
    if (
      footerFiles !== undefined &&
      footerFiles !== null &&
      (typeof footerFiles !== 'number' || !Number.isSafeInteger(footerFiles) || footerFiles < 1)
    ) {
      return null
    }
    if (footerStyle !== undefined && !FOOTER_STYLES.includes(footerStyle as FooterStyle)) {
      return null
    }
    const kinds: unknown = riskKinds ?? []
    if (!Array.isArray(kinds) || !kinds.every(isFileKind)) return null
    if (
      nitDetail !== undefined &&
      nitDetail !== 'short' &&
      nitDetail !== 'title' &&
      nitDetail !== 'full'
    )
      return null
    if (foldNits !== undefined && typeof foldNits !== 'boolean') return null
    if (diagrams !== undefined && typeof diagrams !== 'boolean') return null
    const { redacted, hidden, scanHold } = given as unknown as Record<string, unknown>
    if (scanHold !== undefined && !isRecord(scanHold)) return null
    if (redacted !== undefined && typeof redacted !== 'boolean') return null
    const hiddenIn = hidden === undefined ? null : readHidden(hidden)
    if (hidden !== undefined && hiddenIn === null) return null
    const { howRead } = given as unknown as Record<string, unknown>
    let read: HowRead | undefined
    if (howRead !== undefined) {
      if (!isRecord(howRead)) return null
      const lines = stringList(howRead.lines)
      const notReached = stringList(howRead.notReached)
      const { outOfMoney, partial, nothingLooked } = howRead
      if (lines === null || notReached === null || typeof outOfMoney !== 'boolean') return null
      if (typeof nothingLooked !== 'boolean') return null
      if (partial !== null && partial !== 0 && !isCount(partial)) return null
      const unread = folderCounts(howRead.unread)
      if (unread === null) return null
      read = {
        lines,
        notReached,
        outOfMoney,
        partial: partial as number | null,
        nothingLooked,
        unread,
        ...readCounts(howRead.read),
      }
    }
    if (unfinishedLists !== undefined && !isCount(unfinishedLists)) return null
    const { changedFiles, run, prowletAddress } = given as unknown as Record<string, unknown>
    const changed = wholeNumber(changedFiles)
    if (changed === null) return null
    const lenses = stringList(lensesRan)
    const skipped = stringList(notOpened)
    const gone = stringList(deleted)
    const media = stringList(binary)
    const opened = openedOnly === undefined ? [] : stringList(openedOnly)
    const notes = readNotes(stateNotes)
    const sinceIn = readSince(since)
    if (sinceIn === null) return null
    if (
      lenses === null ||
      skipped === null ||
      gone === null ||
      media === null ||
      opened === null ||
      notes === null
    ) {
      return null
    }
    let teamNote: { slug: string | null } | undefined
    if (team !== undefined) {
      if (!isRecord(team) || (team.slug !== null && typeof team.slug !== 'string')) return null
      teamNote = { slug: team.slug }
    }
    const groups = {
      blocking: cleanedList(blocking),
      questions: cleanedList(questions),
      dropped: cleanedList(dropped),
      nits: cleanedList(nits),
    }
    if (
      groups.blocking === null ||
      groups.questions === null ||
      groups.dropped === null ||
      groups.nits === null
    ) {
      return null
    }
    const foldedIn = readFolded(findings.folded, [
      groups.blocking,
      groups.questions,
      groups.dropped,
      groups.nits,
    ])
    if (foldedIn === null) return null
    const requestingIn = readRequesting(findings.requesting, groups.blocking)
    if (requestingIn === null) return null
    // A request lists what it rests on: one with nothing to list is refused. A Comment that says one stands needs the same.
    if (kind === 'request-changes' && (requestingIn?.length ?? 0) === 0) return null
    if (
      !groups.blocking.every((f) => isAboveNit(f.severity)) ||
      !groups.questions.every((f) => isAboveNit(f.severity)) ||
      !groups.dropped.every((f) => isAboveNit(f.severity)) ||
      !groups.nits.every((f) => !isAboveNit(f.severity))
    ) {
      return null
    }
    return {
      decision: {
        kind: kind as Decision['kind'],
        reason: reason as Decision['reason'],
        draftAllowed: draftAllowed === true,
      },
      reviewedHead,
      again: asks,
      ...(tookBack === true ? { tookBack: true as const } : {}),
      job: { repo, number, head },
      findings: {
        blocking: groups.blocking,
        questions: groups.questions,
        dropped: groups.dropped,
        nits: groups.nits,
        ...(foldedIn === undefined ? {} : { folded: foldedIn }),
        ...(requestingIn === undefined ? {} : { requesting: requestingIn }),
        ...readFixFirst(findings.fixFirst, [...groups.blocking, ...groups.questions]),
        ...(findings.noneCanFollow === true ? { noneCanFollow: true as const } : {}),
      },
      lensesRan: lenses,
      changedFiles: changed,
      // neither only words the review, so what cannot be read is left out
      run: readRun(run),
      prowletAddress:
        typeof prowletAddress === 'string' && ADDRESS.test(prowletAddress) ? prowletAddress : null,
      ...(unfinishedLists === undefined ? {} : { unfinishedLists }),
      ...readUnread(unreadAnswers),
      notOpened: skipped,
      deleted: gone,
      binary: media,
      openedOnly: opened,
      footerFiles: footerFiles ?? null,
      footerStyle: (footerStyle as FooterStyle | undefined) ?? DEFAULT_FOOTER_STYLE,
      riskKinds: kinds,
      ...(read === undefined ? {} : { howRead: read }),
      foldNits: foldNits ?? true,
      fixFirst: fixFirst !== false,
      nitDetail: nitDetail ?? 'title',
      diagrams: diagrams ?? true,
      redacted: redacted === true,
      hidden: hiddenIn,
      // places that cannot be read are left out; the sentence still stands
      scanHold: scanHold === undefined ? null : { places: readScan(scanHold['places']) },
      stateNotes: notes,
      ...(approvalFollows === true ? { approvalFollows: true as const } : {}),
      ...(requestStill === true ? { requestStill: true as const } : {}),
      ...(NOT_APPROVED_WHY.includes(heldBy as NotApprovedWhy)
        ? { heldBy: heldBy as NotApprovedWhy }
        : {}),
      ...(sinceIn === undefined ? {} : { since: sinceIn }),
      ...(teamNote === undefined ? {} : { team: teamNote }),
      ownerLogin,
      viewerLogin,
      ...(isRecord(answers) && typeof answers['read'] === 'function'
        ? { answers: answers as unknown as Answers }
        : {}),
      readPull: readPull as PullReader,
      create: (create as DraftWriter['createPendingReview']).bind(writer),
      own: own === true,
      comment:
        post === null || !piecesGiven
          ? null
          : {
              post: (post as CommentWriter['createCommentReview']).bind(writer),
              beforeSubmit: submitLook,
              lookUpPosted: lookUp,
            },
      approval: approvable
        ? {
            post: (approve as ApprovalWriter['createApprovalReview']).bind(writer),
            before: approveLook,
            log: logger,
          }
        : null,
      changes: requestable
        ? {
            post: (request as RequestWriter['createChangesReview']).bind(requestPort),
            before: requestLook,
            log: requestLog,
            lookUpOnce: callable<NonNullable<ChangesInput['lookUpOnce']>>(lookUpOnce)
              ? lookUpOnce
              : null,
            notMade: callable<NonNullable<ChangesInput['notMade']>>(notMade) ? notMade : null,
            waitRetry: callable<NonNullable<ChangesInput['waitRetry']>>(waitRetry)
              ? waitRetry
              : null,
            adoptOrphan: callable<NonNullable<ChangesInput['adoptOrphan']>>(adoptOrphan)
              ? adoptOrphan
              : null,
          }
        : null,
      // An approval with comments that ends as a Comment is the Comment that lists the findings. A request for changes
      // that is held back is that Comment too; a Comment that says a request still stands says so only with findings to list.
      headline:
        kind === 'request-changes'
          ? 'requested'
          : requestStands === true && (requestingIn?.length ?? 0) > 0
            ? 'request_stands'
            : reason === 'approved_with_comments'
              ? 'findings'
              : kind === 'approve' || (kind === 'comment' && reason === 'no_blocking')
                ? 'short'
                : 'findings',
      listsMinors: reason === 'approved_with_comments',
      notApproved: (notApproved as NotApprovedWhy | undefined) ?? 'unspecified',
      merged: null,
    }
  } catch {
    return null
  }
}

/**
 * The threads, when they can matter: this review is to be posted and at least one of its comments could be left out.
 * A read that fails leaves every comment as it is.
 */
async function readThreads(input: ReadInput): Promise<ThreadRead | null> {
  if (input.answers === undefined || input.comment === null) return null
  if (!mayBeAnswered(input.findings, plan(input, false).onLine)) return null
  try {
    return await input.answers.read()
  } catch {
    return null
  }
}

/**
 * The posted review with the answered points left off the lines. When its text would then not fit, it is posted as if
 * nothing had been answered.
 */
function withAnswers(
  view: ReadInput,
  threads: ThreadRead | null,
  author: string,
  marker: string,
): ReadInput {
  const { answers, job } = view
  if (answers === undefined || threads === null) return view
  let found: Map<CleanedFinding, number>
  try {
    found = answeredThreads({
      answers,
      threads,
      repo: job.repo,
      viewer: view.viewerLogin,
      author,
      findings: view.findings,
      commented: plan(view, false).onLine,
    })
  } catch {
    return view
  }
  if (found.size === 0) return view
  const answered: ReadInput = {
    ...view,
    answeredAt: new Map(
      [...found].map(([finding, id]) => [finding, threadAddress(job.repo, job.number, id)]),
    ),
    answeredMarks: [...found].map(([finding, thread]) => ({ id: finding.id, thread })),
  }
  const fits = [false, true].every(
    (allInBody) => bodyFor(answered, plan(answered, allInBody), marker, true) !== null,
  )
  return fits ? answered : view
}

/** The input for a private draft: the owner reads and edits it, so nits stay inline with their body and diagrams stay. */
function whole(input: ReadInput): ReadInput {
  return { ...input, foldNits: false, nitDetail: 'full', diagrams: true }
}

/**
 * The input for a merged pull request. The approval and the request pieces are dropped, so nothing after this can
 * reach either writer; what speaks of approving or of a standing request is left out, since the merge settles both.
 */
function onMerged(input: ReadInput, live: LivePull): ReadInput {
  return {
    ...input,
    approval: null,
    changes: null,
    headline: input.headline === 'short' ? 'short' : 'findings',
    stateNotes: [],
    merged: { laterHead: live.headSha !== input.reviewedHead },
  }
}

/** The reader's answer tested the same way, with its own copy of what is used, or null. */
function readLive(answer: unknown): LivePull | null {
  try {
    if (!isRecord(answer)) return null
    const { repo, number, state, merged, draft, headSha, labels, author } = answer
    if (!isRecord(author)) return null
    const { login, isBot } = author
    const names = stringList(labels)
    const users = stringList(answer.requestedUsers)
    const teamIds = Array.isArray(answer.requestedTeamIds)
      ? [...(answer.requestedTeamIds as unknown[])]
      : null
    if (users === null || teamIds === null || !teamIds.every((id) => typeof id === 'number'))
      return null
    if (!isText(repo) || !isCount(number) || (state !== 'open' && state !== 'closed')) return null
    if (typeof merged !== 'boolean' || typeof draft !== 'boolean' || !isText(headSha)) return null
    if (names === null || !isText(login) || typeof isBot !== 'boolean') return null
    return {
      repo: repo as LivePull['repo'],
      number,
      state,
      merged,
      draft,
      headSha,
      labels: names,
      author: { login, isBot },
      requestedUsers: users,
      requestedTeamIds: teamIds as number[],
      repositoryId: typeof answer.repositoryId === 'string' ? answer.repositoryId : null,
    }
  } catch {
    return null
  }
}

/** The keys of the findings a request for changes rests on. */
function findingKeys(input: ReadInput): string[] {
  const asks = new Set(input.findings.requesting ?? [])
  return input.findings.blocking
    .filter((f) => asks.has(f.id))
    .map((f) => fingerprintOf(f.path, f.category, f.title))
}

/** The pull request read now, or why it cannot be told. */
async function readAgain(
  input: ReadInput,
): Promise<LivePull | 'facts_failed' | 'pull_request_gone'> {
  let answer: unknown
  try {
    const readPull = input.readPull
    answer = await readPull(input.job.repo, input.job.number)
  } catch {
    return 'facts_failed'
  }
  if (answer === null) return 'pull_request_gone'
  const live = readLive(answer)
  if (
    live === null ||
    live.repo.toLowerCase() !== input.job.repo.toLowerCase() ||
    live.number !== input.job.number
  ) {
    return 'facts_failed'
  }
  return live
}

/** What the gates before a write read of the pull request besides its state and head: its labels, and whether a bot opened it. */
const gatedOf = (live: LivePull): string =>
  JSON.stringify([[...live.labels].sort(), live.author.isBot])

/** What changed on the pull request since `first` was read; null when nothing that matters here did. */
type ChangedSince =
  | { merged: LivePull }
  | { relabelled: LivePull }
  | 'closed'
  | 're_review_needed'
  | 'now_a_draft'
  | 'unreadable'
  | null

/**
 * The second read of an approval or a request for changes, right before its record. A merge takes the merged path; a
 * close, a new commit and a draft end as they do at the first read; other labels, or another kind of author, are looked at
 * again, since either may forbid the write; and `unreadable`, when it cannot be told, holds the approval or the request back.
 */
async function changedSince(input: ReadInput, first: LivePull): Promise<ChangedSince> {
  const live = await readAgain(input)
  if (live === 'pull_request_gone') return 'closed'
  if (typeof live === 'string') return 'unreadable'
  if (live.merged) return { merged: live }
  if (live.state !== 'open') return 'closed'
  if (live.draft) return 'now_a_draft'
  if (live.headSha !== input.reviewedHead) return 're_review_needed'
  return gatedOf(live) === gatedOf(first) ? null : { relabelled: live }
}

/** The approval's own last look; a look that fails is a reason to hold it back. */
async function approvalHoldNow(
  approval: NonNullable<ReadInput['approval']>,
  live: LivePull,
): Promise<ApprovalHold | null> {
  try {
    return await approval.before(live)
  } catch {
    return { why: 'unreadable' }
  }
}

/** The request's own last look; a look that fails is a reason to hold it back. */
async function requestHoldNow(
  changes: NonNullable<ReadInput['changes']>,
  live: LivePull,
): Promise<NotRequestedWhy | null> {
  try {
    return await changes.before(live)
  } catch {
    return 'unreadable'
  }
}

/**
 * Writes one review pinned to the reviewed commit, or writes nothing and says why. A draft is one
 * pending review. A `comment` decision is first checked once more (`beforeSubmit`); if that says go, the
 * review is posted as a Comment in a single request, and if it says no (or the pull request moved) the same
 * review is left as a private draft. An `approve` or `request-changes` decision is the same with its own last look and
 * its own record written first. Never a delete, never a dismissal.
 */
export async function publish(
  given: PublishInput,
  /** Set by the write itself, never by a caller: the request was refused for certain, nothing was made, and the review goes out as the Comment it would have been. */
  afterRefusal?: 'refused' | 'not_sent' | 'request_standing',
): Promise<PublishOutcome> {
  let input = readInput(given)
  if (input === null) return outcome('bad_input')
  switch (input.decision.kind) {
    case 'silent':
      return outcome('silent')
    case 'needs-you':
      if (!input.decision.draftAllowed) return outcome('needs_you_no_write')
      break
    default:
      break
  }

  const marker = markerFor(input.reviewedHead, input.again ?? 0)
  if (marker === null) return outcome('bad_input')

  // Before the last looks, so nothing comes between them and the write.
  const threads = await readThreads(input)
  const read = await readAgain(input)
  if (typeof read === 'string') return outcome(read)
  let live = read
  if (!live.merged) {
    if (live.state !== 'open') return outcome('closed')
    if (live.draft) return outcome('now_a_draft')
  }
  // a merge ends the pull request, so a later commit on a merged one is said in the review and not reviewed again
  if (
    (!live.merged && live.headSha !== input.reviewedHead) ||
    input.job.head !== input.reviewedHead
  ) {
    return outcome('re_review_needed')
  }
  // The owner's own pull request takes one Comment, asked for as such, and nothing else; anybody else's never does.
  const own = isOwnPull(live.author.login, input.viewerLogin)
  const ownComment = input.own && input.decision.kind === 'comment'
  if (own ? !ownComment || input.approval !== null || input.changes !== null : input.own) {
    return outcome('own_pull_request')
  }
  if (live.merged) input = onMerged(input, live)

  // An approval is written only when every approval gate holds right now and its record is written first;
  // when one does not, the review goes out as the Comment the policy would have chosen.
  let approvalWhy: NotApprovedWhy | null = null
  let notesNow: readonly StateNote[] | undefined
  if (input.approval !== null) {
    let hold = await approvalHoldNow(input.approval, live)
    const since = await changedSince(input, live)
    if (since === 'unreadable') hold ??= { why: 'unreadable' }
    else if (typeof since === 'string') return outcome(since)
    else if (since !== null && 'relabelled' in since) {
      live = since.relabelled
      hold ??= await approvalHoldNow(input.approval, live)
    } else if (since !== null) {
      live = since.merged
      input = onMerged(input, live)
    }
    approvalWhy = hold?.why ?? null
    notesNow = hold?.notes
    if (approvalWhy === null && input.approval !== null) {
      try {
        if ((await input.approval.log()) === 'already') return outcome('approval_unconfirmed')
      } catch {
        approvalWhy = 'not_logged'
      }
    }
  }
  const approving = input.approval !== null && approvalWhy === null

  // A request for changes is written only when its own last look agrees, the body is known to fit, and its ledger row is
  // written first; when one of those does not hold, the review goes out as the Comment the policy would have chosen.
  let requestWhy: NotRequestedWhy | null = afterRefusal ?? null
  if (input.changes !== null && afterRefusal === undefined) {
    requestWhy = await requestHoldNow(input.changes, live)
    if (requestWhy === null) {
      const keys = findingKeys(input)
      // The row is written after the body is known to fit, in both layouts the write may use, so a review that cannot be
      // posted never leaves a row behind that blocks the next request.
      const asking: ReadInput = {
        ...input,
        headline: 'requested',
        findings: { ...input.findings, dropped: [] },
      }
      const fits = [false, true].every(
        (allInBody) => bodyFor(asking, plan(asking, allInBody), marker, true) !== null,
      )
      if (!fits) return outcome('review_too_long')
      // A request of PRowlet's own that stands although no ledger row has it is the request: no second one is made.
      if (input.changes.adoptOrphan !== null) {
        let orphan: 'adopted' | 'none' | 'cut' | 'partial' | 'unreadable' = 'unreadable'
        try {
          orphan = await input.changes.adoptOrphan(keys)
        } catch {
          // a look that failed is a no
        }
        if (orphan === 'adopted') return publish(given, 'request_standing')
        if (orphan === 'cut') requestWhy = 'reviews_cut'
        if (orphan === 'partial') requestWhy = 'reviews_partial'
        if (orphan === 'unreadable') requestWhy = 'unreadable'
      }
    }
    const since = await changedSince(input, live)
    if (since === 'unreadable') requestWhy ??= 'unread_before_write'
    else if (typeof since === 'string') return outcome(since)
    else if (since !== null && 'relabelled' in since) {
      live = since.relabelled
      requestWhy ??= await requestHoldNow(input.changes, live)
    } else if (since !== null) {
      live = since.merged
      input = onMerged(input, live)
    }
    if (requestWhy === null && input.changes !== null) {
      try {
        if ((await input.changes.log(findingKeys(input))) === 'already') {
          return outcome('request_unconfirmed')
        }
      } catch {
        requestWhy = 'not_logged'
      }
    }
  }
  const requesting = input.changes !== null && requestWhy === null

  // A Comment is posted only when the last look agrees; otherwise the same review is a draft.
  let keptWhy: NotPostedWhy | null = null
  if (input.comment !== null && !approving && !requesting) {
    try {
      keptWhy = await input.comment.beforeSubmit(live)
    } catch {
      keptWhy = 'unreadable'
    }
  }
  const post =
    input.approval !== null && approving
      ? { post: input.approval.post }
      : input.changes !== null && requesting
        ? { post: input.changes.post }
        : input.comment !== null && keptWhy === null
          ? { post: input.comment.post }
          : null
  // on the owner's own pull request there is no draft to fall back to
  if (input.own && post === null && input.merged === null) {
    return { ...outcome('own_not_posted'), why: keptWhy ?? 'unreadable' }
  }
  // on a merged pull request the Comment is the only thing written
  if (input.merged !== null && post === null) {
    return { ...outcome('merged_not_posted'), ...(keptWhy === null ? {} : { why: keptWhy }) }
  }
  // A posted Comment never lists what the verifier dropped; a draft does, even one made from a Comment.
  // A request for changes that is held back is the Comment that lists its findings as findings.
  const shown: ReadInput = {
    ...input,
    headline: approving
      ? input.listsMinors
        ? 'approved_with_comments'
        : 'approved'
      : input.changes !== null && !requesting
        ? 'findings'
        : input.headline,
    notApproved: approvalWhy ?? input.notApproved,
    // notes a held approval read say nothing about a pull request that merged since
    stateNotes: input.merged === null ? (notesNow ?? input.stateNotes) : [],
  }
  const view: ReadInput =
    post === null
      ? whole(shown)
      : withAnswers(
          { ...shown, findings: { ...shown.findings, dropped: [] } },
          threads,
          live.author.login,
          marker,
        )
  const why = keptWhy === null ? {} : { why: keptWhy }
  // Why a short Comment is not an approval, for the owner's notification (the Comment itself says it in public words).
  // A review that lists findings was never approved at all when its decision already carried the gate that stopped it.
  const notApprovedNow =
    shown.headline === 'short'
      ? shown.notApproved
      : (approvalWhy ?? (input.notApproved === 'unspecified' ? null : input.notApproved))
  const notApprovedOutcome =
    notApprovedNow === null || input.merged !== null
      ? {}
      : {
          notApproved: notApprovedNow,
          notApprovedSentence: notApprovedSentence(notApprovedNow, shown.stateNotes),
          ...(notApprovedNow === 'state' && onlyChecksRunning(shown.stateNotes)
            ? { checksRunningOnly: true as const }
            : {}),
        }
  // Why a decided request went out as a Comment: the request's own reasons; the Comment's own look speaks for itself.
  const notRequestedNow =
    requestWhy === null || !isOwnRequestReason(requestWhy) ? {} : { notRequested: requestWhy }
  const mergedNow = input.merged === null ? {} : { merged: input.merged }

  let attempt = plan(view, false)
  let result = await write(view, attempt, marker, post)
  if (!result.ok && result.kind === 'line_not_in_diff' && attempt.comments.length > 0) {
    attempt = plan(view, true)
    result = await write(view, attempt, marker, post)
  }
  if (result.ok) {
    const done = {
      reviewId: result.reviewId,
      inline: attempt.comments.length,
      inBody: attempt.inBody,
      body: result.body,
    }
    const answered = view.answeredMarks === undefined ? {} : { answered: view.answeredMarks }
    if (post !== null) {
      if (requesting) {
        return { kind: 'requested', ...done, ...answered, sentence: SENTENCES.requested }
      }
      return approving
        ? { kind: 'approved', ...done, ...answered, sentence: SENTENCES.approved }
        : {
            kind: 'posted',
            ...done,
            ...answered,
            sentence: SENTENCES.posted,
            ...notApprovedOutcome,
            ...notRequestedNow,
            ...mergedNow,
          }
    }
    if (keptWhy !== null) {
      return {
        kind: 'kept_as_draft',
        reviewId: result.reviewId,
        why: keptWhy,
        sentence: NOT_POSTED_SUMMARIES[keptWhy],
        body: result.body,
      }
    }
    return { kind: 'drafted', ...done, sentence: SENTENCES.drafted }
  }
  // The ledger row is written, so whatever GitHub answered, a request for changes may be on the pull request: only a
  // call that never reached GitHub proves nothing was made. The review is looked for by its marker; if it is not found
  // it is kept as a private draft and the owner is told it may be live.
  if (requesting && input.comment !== null) {
    // A clear refusal is looked for in the whole reviews list, twice with a wait between: when it shows no request,
    // nothing was made, the row is settled as such, and the review goes out as the Comment it would have been (after
    // the wait GitHub asked for, when the answer was a rate limit).
    if (REFUSED.has(result.kind) && input.changes !== null && afterRefusal === undefined) {
      const refused = await refusedRequest(input, result)
      // the request that was found is the one sent, with the comments left off it
      if (refused?.kind === 'found') {
        const marks = view.answeredMarks
        return marks === undefined ? refused.outcome : { ...refused.outcome, answered: marks }
      }
      if (refused !== null) {
        // GitHub said how long to wait: the Comment that follows is not sent into the same limit
        if (result.kind === 'rate_limited' && result.retryAfterMs !== undefined) {
          try {
            await input.changes.waitRetry?.(Math.min(result.retryAfterMs, MAX_RETRY_WAIT_MS))
          } catch {
            // no wait: the Comment goes out anyway
          }
        }
        return publish(given, refused.why)
      }
    }
    const look = input.comment.lookUpPosted
    const found = await lookedUp(() => look(true))
    if (found !== null) {
      return {
        kind: 'requested',
        reviewId: found,
        inline: null,
        inBody: null,
        ...(view.answeredMarks === undefined ? {} : { answered: view.answeredMarks }),
        ...(result.sent === undefined ? {} : { body: result.sent }),
        sentence: SENTENCES.requested,
      }
    }
    const maybe = !NEVER_SENT.has(result.kind)
    const kept: ReadInput = whole({ ...input, headline: 'findings' })
    const drafted = await write(kept, plan(kept, false), marker, null)
    if (drafted.ok) {
      return {
        kind: 'request_failed',
        reviewId: drafted.reviewId,
        body: drafted.body,
        failure: result.kind === 'too_long' ? 'internal' : result.kind,
        maybePosted: maybe,
        sentence: SENTENCES.request_failed,
      }
    }
    return {
      kind: 'write_failed',
      failure: result.kind === 'too_long' ? 'internal' : result.kind,
      ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
      ...(result.sent === undefined ? {} : { body: result.sent }),
      ...(maybe ? { maybePosted: true as const, requesting: true as const } : {}),
      sentence: SENTENCES.write_failed,
    }
  }
  if (result.kind === 'too_long') return outcome('review_too_long')
  if (result.kind === 'pending_review_exists') {
    return { ...outcome('pending_review_exists'), ...why, ...mergedNow }
  }
  // A failure that may have posted the review anyway: look for it before saying it was not written.
  let maybePosted = false
  if (post !== null && input.comment !== null && AMBIGUOUS.has(result.kind)) {
    const look = input.comment.lookUpPosted
    const found = await lookedUp(() => look(approving))
    if (found !== null) {
      const posted = {
        reviewId: found,
        inline: null,
        inBody: null,
        ...(view.answeredMarks === undefined ? {} : { answered: view.answeredMarks }),
        ...(result.sent === undefined ? {} : { body: result.sent }),
      }
      return approving
        ? { kind: 'approved', ...posted, sentence: SENTENCES.approved }
        : {
            kind: 'posted',
            ...posted,
            sentence: SENTENCES.posted,
            ...notApprovedOutcome,
            ...notRequestedNow,
            ...mergedNow,
          }
    }
    maybePosted = true
  }
  if (approving) {
    // The record is written, so the approval is not tried again; the review is kept as a private draft so nothing is lost.
    const kept: ReadInput = whole({
      ...input,
      headline: input.listsMinors ? 'findings' : 'short',
      notApproved: 'approval_failed',
    })
    const drafted = await write(kept, plan(kept, false), marker, null)
    if (drafted.ok) {
      return {
        kind: 'approval_failed',
        reviewId: drafted.reviewId,
        body: drafted.body,
        failure: result.kind,
        maybePosted,
        sentence: SENTENCES.approval_failed,
      }
    }
  }
  return {
    kind: 'write_failed',
    failure: result.kind,
    ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
    ...(result.sent === undefined ? {} : { body: result.sent }),
    ...why,
    ...mergedNow,
    ...(maybePosted ? { maybePosted: true as const } : {}),
    ...(maybePosted && approving ? { approving: true as const } : {}),
    sentence: SENTENCES.write_failed,
  }
}

/** The longest wait, after a rate-limited request, before the Comment that replaces it is sent. */
const MAX_RETRY_WAIT_MS = 60_000

/** Failures that prove the request was not made, once the reviews show no request of PRowlet's: GitHub refused it (401, 403, 404, 422, 429, any other 4xx) or the writer refused to send it. */
const REFUSED: ReadonlySet<string> = new Set([
  'auth',
  'forbidden',
  'not_found',
  'rate_limited',
  'rejected',
  'pending_review_exists',
  'line_not_in_diff',
  'commit_not_in_pull_request',
  'bad_request',
])

/** The refusals the writer itself makes, before GitHub is asked: nothing was sent. */
const NOT_SENT: ReadonlySet<string> = new Set(['bad_request'])

/**
 * What follows a request that was refused for certain: the reviews are looked at (twice, a wait between, by the caller's
 * own look) for the request's marker. Found: it was made after all. Not found and the row settled as never made: the
 * review is a Comment from here on, and `why` says whether GitHub refused the request or the writer never sent it.
 * Anything unclear (the look failed or was cut short, the row would not settle) returns null, and the caller treats the
 * request as one that may be live.
 */
async function refusedRequest(
  input: ReadInput,
  result: Extract<Written, { ok: false }>,
): Promise<
  | { kind: 'found'; outcome: Extract<PublishOutcome, { kind: 'requested' }> }
  | { kind: 'comment'; why: 'refused' | 'not_sent' }
  | null
> {
  const { changes } = input
  if (changes === null || changes.lookUpOnce === null || changes.notMade === null) return null
  let once: number | 'none' | 'unreadable'
  try {
    once = await changes.lookUpOnce()
  } catch {
    once = 'unreadable'
  }
  if (typeof once === 'number') {
    return {
      kind: 'found',
      outcome: {
        kind: 'requested',
        reviewId: once,
        inline: null,
        inBody: null,
        ...(result.sent === undefined ? {} : { body: result.sent }),
        sentence: SENTENCES.requested,
      },
    }
  }
  if (once === 'unreadable') return null
  let settled = false
  try {
    settled = changes.notMade()
  } catch {
    // a row that cannot be settled stays as it is: the request is treated as one that may be live
  }
  if (!settled) return null
  return { kind: 'comment', why: NOT_SENT.has(result.kind) ? 'not_sent' : 'refused' }
}

/** The reasons that are the request's own (the rest are the Comment's last look, which speaks for itself). */
function isOwnRequestReason(why: NotRequestedWhy): why is Exclude<NotRequestedWhy, NotPostedWhy> {
  return (
    why === 'owner_switch_off' ||
    why === 'not_opted_in' ||
    why === 'dismissed' ||
    why === 'request_standing' ||
    why === 'request_refused_before' ||
    why === 'owner_dismissed_request' ||
    why === 'reviews_cut' ||
    why === 'reviews_partial' ||
    why === 'not_logged' ||
    why === 'hidden_in_code' ||
    why === 'own_review' ||
    why === 'taken_off' ||
    why === 'refused' ||
    why === 'not_sent' ||
    why === 'unread_before_write'
  )
}

/** Failures of a write that mean GitHub was never asked: nothing was made. Every other answer, and every one GitHub's refusals have not been proved, may leave a request on the pull request. */
const NEVER_SENT: ReadonlySet<string> = new Set(['refused_after_stop', 'token_unavailable'])

async function lookedUp(look: () => Promise<number | null>): Promise<number | null> {
  try {
    return await look()
  } catch {
    return null
  }
}

type Written =
  | { ok: true; reviewId: number; body: string }
  | {
      ok: false
      kind: WriteFailureKind | 'too_long'
      retryAfterMs?: number
      /** The body that was sent when the write failed; absent when none was built. A write that failed for good hands it on so the review record keeps the text. */
      sent?: string
    }

async function write(
  input: ReadInput,
  attempt: Plan,
  marker: string,
  poster: { post: CommentWriter['createCommentReview'] } | null,
): Promise<Written> {
  const body = bodyFor(input, attempt, marker, poster !== null)
  if (body === null) return { ok: false, kind: 'too_long' }
  try {
    const create = poster === null ? input.create : poster.post
    const res = await create({
      repo: input.job.repo,
      number: input.job.number,
      commitId: input.reviewedHead,
      body,
      comments: attempt.comments,
    })
    if (res.ok) return { ok: true, reviewId: res.reviewId, body }
    return {
      ok: false,
      kind: res.kind,
      sent: body,
      ...(res.retryAfterMs === undefined ? {} : { retryAfterMs: res.retryAfterMs }),
    }
  } catch {
    return { ok: false, kind: 'internal', sent: body }
  }
}
