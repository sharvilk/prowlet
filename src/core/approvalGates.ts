// The gates an approval has to pass, as one pure function over facts. The publication policy runs it
// when a review ends; the publisher's last look and the head-move pass's re-decision run it again over
// facts read fresh, so all three agree on what an approval needs. It reads nothing and writes nothing.
//
//   switches (code, owner) ─┐
//   repository opt-in ──────┤
//   pause, skip, request ───┤
//   label, intent lens ─────┼─► approvalBlock ──► null (every gate holds) | the first gate that does not
//   head ───────────────────┤
//   pull request state ─────┤      state blockers: a conflict, checks not passing, a base that needs an
//   stale-approval rule ────┤      up-to-date branch, merge gates, a draft or closed pull request
//   others' change requests ┘
//
// Gates run in a fixed order and the first that fails is the answer, so the reason a short Comment gives
// is always the first thing standing in the way. `state` is last: a review that comes back `state` was
// blocked by the pull request's state alone. That, `others_changes_requested` and `request_standing` (just before it)
// are the blocks that can lift by themselves.

import { isBotAccount } from './github-parse.js'
import { asciiLower } from './marker.js'
import { CHECKS_RUNNING_CLAUSE, stateBlocks } from './prState.js'
import { othersRequestChanges } from './prStateReviews.js'
import type { PrState, StateNote } from './prState.js'
import type { SensitiveKind } from './publication-types.js'
import { APPROVED_TITLE, SCAN_HELD_SENTENCE, titleLine } from './reviewText.js'
import { WRITTEN_UP_TO_BETA_25 } from './reviewLines.js'
import type { PostSettings } from './watch-scope.js'

/**
 * Whether a review's body opens PRowlet's own approval: its title as the first line, or the headline as versions up to
 * 0.1.0-beta.25 wrote it, with or without comments, with or without the lines they could put before the headline: that the owner asked for it again, and that it took back its earlier request in the same breath. Anything else, a review the owner wrote by hand included, is not.
 */
export const isOwnApprovalBody = (body: string): boolean => {
  let headline = body.trimStart()
  if (headline.split('\n', 1)[0]?.trimEnd() === titleLine(APPROVED_TITLE)) return true
  // Each first line PRowlet can put before the headline, once, in either order.
  const lines: string[] = [WRITTEN_UP_TO_BETA_25.tookBack, WRITTEN_UP_TO_BETA_25.askedAgain]
  for (let step = 0; step < 2; step++) {
    const at = lines.findIndex((line) => headline.startsWith(`${line}\n`))
    if (at < 0) break
    headline = headline.slice(lines[at]!.length).trimStart()
    lines.splice(at, 1)
  }
  return (
    headline.startsWith(WRITTEN_UP_TO_BETA_25.approved) ||
    headline.startsWith(WRITTEN_UP_TO_BETA_25.approvedWithComments)
  )
}

/** The label that keeps a pull request from being approved. */
export const NO_APPROVE_LABEL = 'no-ai-approve'

/** Why a big pull request may not be approved. */
export type BigHold = Extract<NotApprovedWhy, `big_${string}`>

/** Every reason an otherwise clean review was not approved, in the order the gates run (the policy adds `dropped` and `lowered`, the publisher `not_logged`). */
export const NOT_APPROVED_WHY = [
  'switch_off',
  'owner_switch_off',
  'not_opted_in',
  'not_posting',
  'paused',
  'skipped',
  'bot_author',
  'label',
  'lens',
  'unread',
  'big_data_only',
  'big_stopped',
  'big_not_reached',
  'big_unopened',
  'big_installed',
  'big_pass_failed',
  'big_trace_off',
  'sensitive_files',
  'deletions_unsearched',
  'hidden_in_code',
  'scan_signal',
  'own_review',
  'taken_off',
  'closed',
  'base_moved',
  'head_moved',
  'unreadable',
  'stale_rule',
  'light_read',
  'not_reread',
  'request_standing',
  'others_changes_requested',
  'state',
  'dismissal_undone',
  'dropped',
  'lowered',
  'note_set_aside',
  'not_logged',
  'approval_failed',
  'unspecified',
] as const

export type NotApprovedWhy = (typeof NOT_APPROVED_WHY)[number]

/** What the safety scan matching means, in words that accuse nobody: most matches are ordinary words. */
export const SCAN_REASON =
  'text in this pull request reads like an order to an AI reviewer or holds hidden characters'

/** The new sentence, or the one versions up to 0.1.0-beta.25 wrote. */
export const isScanHeldBody = (body: string): boolean =>
  body.includes(SCAN_HELD_SENTENCE) || body.includes(WRITTEN_UP_TO_BETA_25.scan)

/** The short Comment's reason for each; `state` is worded from the state notes (see `stateReason`). */
export const NOT_APPROVED_SENTENCES: Readonly<Record<NotApprovedWhy, string>> = {
  switch_off: 'approving is not switched on in PRowlet',
  owner_switch_off: 'approvals are turned off (`prowlet approvals on` turns them back on)',
  not_opted_in: 'approving is not turned on for this repository',
  not_posting: 'this repository leaves private drafts, so PRowlet does not approve there',
  paused: 'PRowlet is paused',
  skipped: 'the pull request or its author is on a skip list',
  bot_author: 'a bot opened this pull request, and PRowlet never approves those',
  label: `the pull request has the ${NO_APPROVE_LABEL} label`,
  lens: 'the intent check did not run',
  unread: 'some changed files were reviewed from the diff only',
  big_data_only:
    'this large pull request is only recorded data, lock files or installed packages, which are only skimmed',
  big_stopped: 'Claude stopped answering part way through the review of this large pull request',
  big_not_reached:
    'some of this large pull request was not reached or shown (`[review] big_review_budget_usd` sets what one may spend)',
  big_unopened: 'some files of this large pull request were not opened, or only in part',
  big_installed: 'this large pull request changes installed packages (`node_modules`)',
  big_pass_failed: 'a check of this large pull request did not finish or could not be read whole',
  big_trace_off: 'this is a large pull request and the trace pass is turned off (`[review] trace`)',
  sensitive_files:
    'the change touches files that always need your own approval (workflows, dependencies, ownership and settings, review instructions, migrations, secrets or infrastructure)',
  deletions_unsearched: 'no check searched for remaining uses of the deleted files',
  hidden_in_code:
    'the change adds invisible characters to code, so PRowlet never approves it (the review says where)',
  closed: 'the pull request is closed',
  base_moved:
    'the pull request now targets another base branch than the one it was reviewed against',
  head_moved: 'the pull request changed after it was reviewed',
  unreadable: "the pull request's state could not be read",
  scan_signal: SCAN_REASON,
  own_review: 'you have a review of your own on this pull request that PRowlet will not go over',
  taken_off: 'PRowlet only comments on this review',
  stale_rule:
    'the base branch does not dismiss approvals on new commits and this repository has not accepted that',
  light_read: 'the final, more thorough check of this commit did not finish',
  not_reread: 'this review did not run the final, more thorough check that an approval needs',
  request_standing: "PRowlet's own request for changes on this pull request still stands",
  others_changes_requested:
    "another reviewer's request for changes still stands (`hold_for_others = false` in this repository's entry of config.toml lets PRowlet approve over it)",
  state: "the pull request's state is not ready for an approval",
  dismissal_undone: 'a finding you dismissed is no longer dismissed, so it holds the approval',
  dropped: 'the verifier dropped a finding it could not confirm, which PRowlet leaves to you',
  lowered: 'the verifier or the tie-break lowered a finding to a nit, which PRowlet leaves to you',
  note_set_aside: 'one of your notes set a finding aside, which PRowlet leaves to you',
  not_logged: 'PRowlet could not record the approval before posting it',
  approval_failed: 'the approval could not be posted',
  unspecified: 'PRowlet leaves approving this pull request to you',
}

/** What the owner is told, after the sentence of a request that stands, when the Comment left a hold that approves once it is taken back. */
export const REQUEST_STANDING_WAIT_CLAUSE = ', and an approval waits until it is taken back'

/** What the owner is told, after the sentence of checks still running, when the Comment left a hold that approves with its comments once they pass. */
export const CHECKS_WAIT_CLAUSE = ', and an approval with these comments waits for them to pass'

/** What a posted Comment tells its reader (the author) in place of an owner-side reason. */
const PUBLIC_CLAUSES = {
  settings: "approval is held by the reviewer's settings",
  left_to_reviewer: 'approving is left to the reviewer',
} as const

const NEUTRAL_SENTENCES: ReadonlySet<string> = new Set(Object.values(PUBLIC_CLAUSES))

/**
 * Who each reason speaks to. `author` reasons are about the pull request and stay as they are in a posted
 * Comment, so its author can act on them; the others are about the owner or PRowlet's own workings, which
 * the author cannot act on, and post one of `PUBLIC_CLAUSES`.
 * A new reason has to be classified here or the compiler fails.
 */
export const NOT_APPROVED_VOICE: Readonly<
  Record<NotApprovedWhy, keyof typeof PUBLIC_CLAUSES | 'author'>
> = {
  switch_off: 'settings',
  owner_switch_off: 'settings',
  not_opted_in: 'settings',
  not_posting: 'settings',
  paused: 'settings',
  skipped: 'settings',
  stale_rule: 'settings',
  light_read: 'author',
  not_reread: 'author',
  request_standing: 'author',
  others_changes_requested: 'left_to_reviewer',
  dropped: 'left_to_reviewer',
  lowered: 'left_to_reviewer',
  note_set_aside: 'left_to_reviewer',
  unspecified: 'left_to_reviewer',
  bot_author: 'left_to_reviewer',
  label: 'author',
  lens: 'left_to_reviewer',
  unread: 'author',
  big_data_only: 'left_to_reviewer',
  big_stopped: 'left_to_reviewer',
  big_not_reached: 'left_to_reviewer',
  big_unopened: 'left_to_reviewer',
  big_installed: 'left_to_reviewer',
  big_pass_failed: 'left_to_reviewer',
  big_trace_off: 'left_to_reviewer',
  sensitive_files: 'left_to_reviewer',
  deletions_unsearched: 'left_to_reviewer',
  hidden_in_code: 'author',
  scan_signal: 'author',
  own_review: 'left_to_reviewer',
  taken_off: 'left_to_reviewer',
  closed: 'author',
  base_moved: 'author',
  head_moved: 'author',
  unreadable: 'left_to_reviewer',
  state: 'author',
  dismissal_undone: 'left_to_reviewer',
  not_logged: 'left_to_reviewer',
  approval_failed: 'left_to_reviewer',
}

/** Reasons a Comment that lists findings leaves unsaid: the owner's private matters, and those it says another way. */
const UNSAID: ReadonlySet<NotApprovedWhy> = new Set<NotApprovedWhy>([
  'own_review',
  'taken_off',
  // each says itself: the scan and the hidden characters open the review, the state notes are listed under it
  'scan_signal',
  'hidden_in_code',
  'state',
  // said only where the reading is what holds the approval, which the decision then says itself
  'light_read',
  'not_reread',
  'unspecified',
])

/** Whether a Comment that lists findings, none of which must be fixed, names this as what holds its approval. */
export const saysWhyHeld = (why: NotApprovedWhy): boolean =>
  NOT_APPROVED_VOICE[why] !== 'settings' && !UNSAID.has(why)

export type ApprovalGateFacts = {
  /** The switch in code, or the override a test passes. */
  codeSwitch: boolean
  /** The owner's `prowlet approvals` switch. */
  ownerSwitch: boolean
  /** The repository's entry says `approve = true` and its pinned id is the pull request's repository. */
  optedIn: boolean
  /** The repository's `publish` is `post`. */
  posting: boolean
  paused: boolean
  /** A skip label or skipped author is on the pull request now. */
  skipped: boolean
  /** A bot opened the pull request: it is reviewed like any, and never approved, whatever any setting says. */
  botAuthor: boolean
  /** The pull request carries `no-ai-approve`. */
  labelBlocks: boolean
  /** The intent lens ran in the review. */
  intentRan: boolean
  /** The repository requires every changed file to be read in full for an approval, and some were not. */
  unreadHolds: boolean
  /** The kind of sensitive file the change touches, or null: such a change is never approved, whatever any setting says. */
  sensitiveKind: SensitiveKind | null
  /** The change only deletes files (no file a review reads) and no pass searched for what still uses them. */
  deletionsUnsearched: boolean
  /** The pre-trust scan found hidden characters in lines the change adds: such a change is never approved, whatever any setting says. */
  hiddenInCode: boolean
  /** Why a big pull request was not reviewed as it should be; absent or null means it was, or it is not big. */
  bigHold?: BigHold | null
  /** The pre-trust scan matched in the pull request's text: such a commit is never approved, whatever any setting says. */
  scanMatched: boolean
  /** The pull request is closed or merged. */
  closed: boolean
  /** The branch the review was made against. */
  reviewedBaseRef: string
  /** The head the review read. */
  reviewedHead: string
  /** The head the pull request has now. */
  currentHead: string
  /** The pull request's state at the reviewed head; null when it could not be read. */
  state: PrState | null
  /** The repository's `accept_stale_approval`. */
  staleAcknowledged: boolean
  /** The repository's `hold_for_others`. */
  holdForOthers: boolean
  /** The review read the trace lightly and the deeper reading did not finish. */
  lightRead?: boolean
  unfinishedRead?: boolean
  /** A request for changes of PRowlet's own stands on the pull request (the ledger has a live row for it). */
  ownRequestStands: boolean
  /**
   * Another reviewer's request for changes stands: true when one does, false when none does (the author's, the
   * author's and PRowlet's own are not another's; the owner's own request by hand is); null when the reviews could not be read.
   */
  othersRequestChanges: boolean | null
}

/** The gates that need nothing from GitHub: the switches, the opt-in, publishing and the pause. They run first, so a caller can stop before it reads anything. */
export function localApprovalBlock(
  f: Pick<ApprovalGateFacts, 'codeSwitch' | 'ownerSwitch' | 'optedIn' | 'posting' | 'paused'>,
): NotApprovedWhy | null {
  if (!f.codeSwitch) return 'switch_off'
  if (!f.ownerSwitch) return 'owner_switch_off'
  if (!f.optedIn) return 'not_opted_in'
  if (!f.posting) return 'not_posting'
  if (f.paused) return 'paused'
  return null
}

/** The gates about the pull request itself that a decision knows without reading its state: a bot author, the label, the intent lens, unread files, sensitive files and unsearched deletions. */
export function changeApprovalBlock(
  f: Pick<
    ApprovalGateFacts,
    | 'botAuthor'
    | 'labelBlocks'
    | 'intentRan'
    | 'unreadHolds'
    | 'sensitiveKind'
    | 'deletionsUnsearched'
    | 'hiddenInCode'
    | 'bigHold'
    | 'scanMatched'
  >,
): NotApprovedWhy | null {
  if (f.botAuthor) return 'bot_author'
  if (f.labelBlocks) return 'label'
  // A large review's own reason says more than that one of its passes, the intent check, did not run.
  if (f.bigHold != null) return f.bigHold
  if (!f.intentRan) return 'lens'
  if (f.unreadHolds) return 'unread'
  if (f.sensitiveKind !== null) return 'sensitive_files'
  if (f.deletionsUnsearched) return 'deletions_unsearched'
  if (f.hiddenInCode) return 'hidden_in_code'
  if (f.scanMatched) return 'scan_signal'
  return null
}

/** The first gate that does not hold, or null when every one does. */
export function approvalBlock(f: ApprovalGateFacts): NotApprovedWhy | null {
  const local = localApprovalBlock(f)
  if (local !== null) return local
  if (f.skipped) return 'skipped'
  const change = changeApprovalBlock(f)
  if (change !== null) return change
  if (f.closed) return 'closed'
  if (f.state !== null && f.state.baseRef !== f.reviewedBaseRef) return 'base_moved'
  if (f.currentHead !== f.reviewedHead) return 'head_moved'
  if (f.state === null) return 'unreadable'
  if (f.state.headSha !== f.reviewedHead) return 'head_moved'
  if (f.state.staleApprovalRule !== 'on' && !f.staleAcknowledged) return 'stale_rule'
  // ahead of the blocks that lift by themselves, so no hold is ever left that could approve a light reading
  if (f.lightRead === true) return f.unfinishedRead === true ? 'light_read' : 'not_reread'
  if (f.ownRequestStands) return 'request_standing'
  if (f.holdForOthers) {
    if (f.othersRequestChanges === null) return 'unreadable'
    if (f.othersRequestChanges) return 'others_changes_requested'
  }
  if (stateBlocks(f.state).length > 0) return 'state'
  return null
}

/** Whether the pull request carries a label from the list (names compared without regard to ASCII case). */
export const hasLabel = (labels: readonly string[], wanted: readonly string[]): boolean =>
  labels.some((l) => wanted.some((w) => asciiLower(w) === asciiLower(l)))

/** Whether the pull request or its author is on a skip list of the configuration. */
export const onSkipList = (
  settings: Pick<PostSettings, 'skipLabels' | 'skipAuthors'>,
  pull: { labels: readonly string[]; authorLogin: string },
): boolean =>
  hasLabel(pull.labels, settings.skipLabels) ||
  settings.skipAuthors.some((a) => asciiLower(a) === asciiLower(pull.authorLogin))

/** What the facts for the gates are made from: the settings in force, the pull request as it is, and what was reviewed. */
export type ApprovalFactsInput = {
  codeSwitch: boolean
  ownerSwitch: boolean
  settings: Pick<
    PostSettings,
    'approve' | 'publish' | 'acceptStaleApproval' | 'holdForOthers' | 'skipLabels' | 'skipAuthors'
  >
  /** The repository id pinned when the repository was first read; null when none. */
  pin: string | null
  paused: boolean
  pull: {
    headSha: string
    labels: readonly string[]
    authorLogin: string
    /** GitHub's word on the author; a `[bot]` login counts without it. */
    authorIsBot: boolean
    repositoryId: string | null
    closed: boolean
  }
  /** The signed-in account (the owner, and so PRowlet): its request for changes holds an approval unless the ledger says it is PRowlet's own. */
  viewerLogin: string | null
  /** A request for changes of PRowlet's own stands. Absent means none does. */
  ownRequestStands?: boolean
  /** The review ids of PRowlet's own requests on the pull request (the ledger's). Absent means none. */
  ownRequestIds?: readonly number[]
  reviewedHead: string
  reviewedBaseRef: string
  intentRan: boolean
  /** The full-read guard holds the approval back; absent means it does not (the decision already looked). */
  unreadHolds?: boolean
  /**
   * The kind of sensitive file the change touches. Absent means none is known, which only the head-move pass says: it
   * re-decides a hold, and a hold is never recorded for a change with a sensitive file.
   */
  sensitiveKind?: SensitiveKind | null
  /** Absent means false: only the decision knows, and the later looks follow a decision that already held this gate. */
  deletionsUnsearched?: boolean
  /** Why a big pull request was not reviewed as it should be. Absent means nothing: only the decision knows. */
  bigHold?: BigHold | null
  /** Hidden characters were found in added lines. Absent means false: only the decision knows, and it never approves such a change, so no later look has one to re-decide. */
  hiddenInCode?: boolean
  /**
   * Absent means false: only a review's own decision knows. No hold is left for one that was read lightly; a hold made
   * by a version before the second reading existed is decided as that version would have.
   */
  lightRead?: boolean
  unfinishedRead?: boolean
  /** The scan matched in the pull request's text. Absent means false, as for `hiddenInCode`; a later look reads it from the review itself. */
  scanMatched?: boolean
  state: PrState | null
}

/** The one mapping from what a caller read to the gates' facts: the policy, the publisher's last look and the head-move pass all use it. */
export function approvalFactsNow(i: ApprovalFactsInput): ApprovalGateFacts {
  return {
    codeSwitch: i.codeSwitch,
    ownerSwitch: i.ownerSwitch,
    optedIn: i.settings.approve && i.pin !== null && i.pin === i.pull.repositoryId,
    posting: i.settings.publish === 'post',
    paused: i.paused,
    skipped: onSkipList(i.settings, i.pull),
    botAuthor: i.pull.authorIsBot || isBotAccount(i.pull.authorLogin),
    labelBlocks: hasLabel(i.pull.labels, [NO_APPROVE_LABEL]),
    intentRan: i.intentRan,
    unreadHolds: i.unreadHolds === true,
    sensitiveKind: i.sensitiveKind ?? null,
    deletionsUnsearched: i.deletionsUnsearched === true,
    hiddenInCode: i.hiddenInCode === true,
    bigHold: i.bigHold ?? null,
    lightRead: i.lightRead === true,
    unfinishedRead: i.unfinishedRead === true,
    scanMatched: i.scanMatched === true,
    closed: i.pull.closed,
    reviewedBaseRef: i.reviewedBaseRef,
    reviewedHead: i.reviewedHead,
    currentHead: i.pull.headSha,
    state: i.state,
    ownRequestStands: i.ownRequestStands === true,
    staleAcknowledged: i.settings.acceptStaleApproval,
    holdForOthers: i.settings.holdForOthers,
    othersRequestChanges:
      i.state === null || i.state.changeRequestedBy === null
        ? null
        : othersRequestChanges(i.state.changeRequestedBy, {
            author: i.pull.authorLogin,
            viewer: i.viewerLogin,
            ownIds: i.ownRequestIds ?? [],
          }),
  }
}

/** The state notes that stop an approval and are not the owner's own configuration, in a review's order. */
const blockingNotes = (notes: readonly StateNote[]): StateNote[] =>
  notes.filter((note) => note.blocks && !note.ownerSide && note.because !== undefined)

/**
 * Whether the checks still running are the only note that stops an approval for the state: exactly one blocking note,
 * and it is that one. The sentence cannot tell, because it names the first note about the pull request and leaves the
 * others out.
 */
export function onlyChecksRunning(notes: readonly StateNote[]): boolean {
  const blocking = blockingNotes(notes)
  return blocking.length === 1 && blocking[0]?.because === CHECKS_RUNNING_CLAUSE
}

/**
 * The sentence for a short Comment's reason that goes to the owner; for `state` the first blocking note's
 * own clause, then the clause of every other note about PRowlet's own reading, which the Comment words
 * neutrally and so would otherwise never be named, and the Comment's headline clause when a limit came first.
 */
export function notApprovedSentence(why: NotApprovedWhy, notes: readonly StateNote[]): string {
  if (why !== 'state') return NOT_APPROVED_SENTENCES[why]
  const blocking = blockingNotes(notes)
  const [first, ...rest] = blocking
  if (first === undefined) return NOT_APPROVED_SENTENCES.state
  // The first note about the pull request is what the Comment's headline says, so it stays in even after a limit.
  const aboutPull = blocking.find((note) => !note.ownLimit)
  const shown = rest.filter((note) => note.ownLimit || note === aboutPull)
  return [first, ...shown].map((note) => note.because).join('; ')
}

/**
 * The sentence a posted Comment shows for a reason: the exact one when it is about the pull request,
 * otherwise a neutral clause that names no setting. For `state` it is the first clause about the pull
 * request itself, or the neutral clause when every blocking note is a limit of PRowlet's own reading.
 */
const TOO_LARGE = "this pull request is too large to read whole within the reviewer's limits"
const PART_UNREAD = 'a part of this large pull request could not be read'

/** What a posted Comment says of a large review: its author should know why it was left to the reviewer. */
const PUBLIC_BIG: Partial<Record<NotApprovedWhy, string>> = {
  big_data_only:
    'it is only recorded data, lock files or installed packages, which are only skimmed',
  big_stopped: PART_UNREAD,
  big_not_reached: PART_UNREAD,
  big_unopened: PART_UNREAD,
  big_installed:
    'it changes installed packages (`node_modules`), so approving is left to the reviewer',
  big_pass_failed: 'one of the checks did not finish or could not be read whole',
}

export function publicNotApprovedSentence(
  why: NotApprovedWhy,
  notes: readonly StateNote[],
  tooLarge = true,
): string {
  // Only money or size makes it too large; a part that failed is a part not read.
  const big = why === 'big_not_reached' && tooLarge ? TOO_LARGE : PUBLIC_BIG[why]
  if (big !== undefined) return big
  const voice = NOT_APPROVED_VOICE[why]
  if (voice !== 'author') return PUBLIC_CLAUSES[voice]
  if (why !== 'state') return NOT_APPROVED_SENTENCES[why]
  const blocking = blockingNotes(notes)
  if (blocking.length === 0) return NOT_APPROVED_SENTENCES.state
  const first = blocking.find((note) => !note.ownLimit)
  return first?.because ?? PUBLIC_CLAUSES.left_to_reviewer
}

/**
 * The bullet lines a posted Comment lists for the state notes: the blocking notes about the pull request
 * itself, then the neutral sentence once when a reading limit also blocks and `sentence` (the line after
 * "Not approved because:") is not already neutral.
 */
export function publicStateLines(notes: readonly StateNote[], sentence: string): string[] {
  const shown = notes.filter((note) => note.blocks && !note.ownerSide)
  const lines = shown.filter((note) => !note.ownLimit).map((note) => note.text)
  const limited = shown.some((note) => note.ownLimit)
  if (limited && !NEUTRAL_SENTENCES.has(sentence)) {
    lines.push('Approving is left to the reviewer.')
  }
  return lines
}
