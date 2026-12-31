// The publication policy: what happens to a finished review. A pure function over facts already
// gathered; it calls nothing, stores nothing and writes nothing.
//
//   verdict + pull request facts + opt-in + labels + pause + files + pre-trust scan
//                                   │
//                                   ▼
//                      decidePublication ──► silent | needs-you | draft | comment | approve
//
// The rules run in order and the first that matches decides. The repository's approval mode (`strict`, `balanced`,
// `lenient`) comes after every one of them: it only decides how much a review that is otherwise approvable may carry. Nothing here can approve while the switch in code
// is off (approvalSwitch.ts); the approval gates themselves are in approvalGates.ts. Reasons are fixed codes,
// never text from the model or the pull request.
// A repository whose `publish` is "post" gets a `comment` (a submitted Comment review) where the same
// review would otherwise be a draft or silent; every needs-you reason still holds a private draft.
// A review whose text was redacted is decided like any other: the markers stand in the text, and the
// redaction count never changes the decision (the owner is told which kinds were replaced).

import {
  approvalBlock,
  approvalFactsNow,
  changeApprovalBlock,
  localApprovalBlock,
  onlyChecksRunning,
} from './approvalGates.js'
import { codeSwitch } from './approvalSwitch.js'
import type { ApprovalGateFacts, NotApprovedWhy } from './approvalGates.js'
import { NOTHING_TO_READ } from './panelResult.js'
import { firstNotOrdinary, firstSensitiveKind, unlistedExtension } from './publication-files.js'
import type {
  ApprovalInput,
  Decision,
  NeedsYouReason,
  PolicyInput,
  ReviewVerdict,
} from './publication-types.js'
import { PRETRUST_CODES } from './pretrust.js'
import type { PreTrustResult } from './pretrust.js'
import { stateNotes } from './prState.js'
import type { ApprovalMode } from './watch-scope.js'

/** Author associations GitHub gives to people the repository already trusts. */
/** The author associations whose pull requests may be approved. */
export const TRUSTED_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'MEMBER',
  'OWNER',
  'COLLABORATOR',
])

/** The lens whose run a fully confident review needs. */
const INTENT_LENS = 'intent'

/** The gate reason that says the model attempted a tool call it was forbidden. */
export const FORBIDDEN_TOOL_REASON = 'forbidden_tool_attempt'

/** One fixed sentence per reason a pull request goes to the owner. */
export const NEEDS_YOU_SUMMARIES: Record<NeedsYouReason, string> = {
  malformed_facts: 'The pull request details could not be read, so it needs your own review.',
  no_lenses: 'The review did not run any lens, so it needs your own review.',
  files_unknown: 'The list of changed files was empty or unknown, so it needs your own review.',
  malformed_verdict: 'The review result could not be read, so it needs your own review.',
  unknown_gate:
    'The review ended with a verdict PRowlet does not know, so it needs your own review.',
  unknown_author: 'The pull request author could not be identified, so it needs your own review.',
  unknown_viewer: 'Your own account could not be identified, so it needs your own review.',
  untrusted_author:
    'The author is not a member, owner or collaborator of the repository, so it needs your own review.',
  fork: 'The pull request comes from a fork, so it needs your own review.',
  teams_not_listable:
    'Your teams could not be listed, so a team-only request could not be ruled out and it needs your own review.',
  repository_mismatch:
    'The repository is not the one the approval opt-in was recorded for, so it needs your own review.',
  head_moved: 'The pull request changed after the review read it, so it needs a fresh look.',
  pretrust_hit:
    'The pull request text has hidden characters or phrases aimed at an AI reviewer, so it needs your own review.',
  too_big: 'The change was too big to review in full, so it needs your own review.',
  gate_reasons: 'The review could not cover everything, so it needs your own review.',
  inconsistent_verdict:
    'The review passed but also reported blocking findings, so it needs your own review.',
  gate_stop: 'The review stopped with a serious concern, so it needs your own review.',
  steered_tool_call:
    'The review tried a tool call it was not allowed, which can mean the pull request steered it, so it needs your own review.',
  sensitive_files:
    'The change touches files that always need your own review (workflows, dependencies, ownership and settings, review instructions, migrations, secrets or infrastructure).',
  files_not_ordinary:
    'The change touches files outside ordinary source, tests and docs, so it needs your own review.',
  note_set_aside:
    'One of your notes set a finding aside, so PRowlet left this pull request to you; prowlet findings shows which.',
}

/** What `pretrust_hit` says now: it is raised only when the scan could not read everything. */
export const SCAN_UNREAD_SUMMARY =
  "PRowlet's safety scan could not read all of the pull request's text, so it needs your own review."

/**
 * What the pre-trust scan found, as the decision sees it: `none`; `matched`, every signal names something the scan
 * read, so the review goes on and is never an approval or a request for changes; or `unread`, the text was not read
 * whole (cut off, too many signals, an error, a hit with no signal or a code nobody knows), so it goes to the owner.
 */
export function scanVerdict(preTrust: PreTrustResult): 'none' | 'matched' | 'unread' {
  if (!preTrust.hit && preTrust.signals.length === 0) return 'none'
  const read = preTrust.signals.every((signal) => {
    const kind = Object.hasOwn(PRETRUST_CODES, signal.code)
      ? PRETRUST_CODES[signal.code]?.kind
      : undefined
    return kind !== undefined && kind !== 'limit'
  })
  return preTrust.signals.length > 0 && read ? 'matched' : 'unread'
}

/**
 * Whether a needs-you reason may still carry a private draft. True only when the review itself is
 * sound and the owner's own rule says to post it: the fixed sensitive files, a STOP, and a gate that
 * gave reasons. Every reason that casts doubt on the input, the author or
 * the review is false. The reasons in `DRAFT_WHEN_FINDINGS` are false here and become true in
 * `needsYou` when the review has something to show.
 */
export const DRAFT_ALLOWED: Record<NeedsYouReason, boolean> = {
  malformed_facts: false,
  malformed_verdict: false,
  no_lenses: false,
  files_unknown: false,
  unknown_gate: false,
  unknown_author: false,
  unknown_viewer: false,
  untrusted_author: false,
  fork: false,
  teams_not_listable: false,
  repository_mismatch: false,
  head_moved: false,
  pretrust_hit: false,
  too_big: false,
  inconsistent_verdict: false,
  gate_reasons: true,
  gate_stop: true,
  steered_tool_call: false,
  sensitive_files: true,
  files_not_ordinary: false,
  note_set_aside: false,
}

/**
 * The reasons whose draft is useful only if the review found something: the three about who asked or
 * wrote (where the draft also needs the review itself to be sound, see `decideWithSwitch`) and the files
 * outside the ordinary set.
 */
const DRAFT_WHEN_FINDINGS: ReadonlySet<NeedsYouReason> = new Set([
  'untrusted_author',
  'fork',
  'teams_not_listable',
  'files_not_ordinary',
  'note_set_aside',
])

const NOTHING_TO_READ_SUMMARY =
  'There was nothing PRowlet could read in this change (no text file changed), so it needs your own review.'

const UNLISTED_OPENING = 'The change touches a `.'
const UNLISTED_CLOSING =
  '` file, and PRowlet does not list that extension as source or documentation, so it needs your own review.'

/** The sentence for a change with a file whose extension PRowlet lists as neither source nor documentation. */
export const unlistedExtensionSentence = (ext: string): string =>
  `${UNLISTED_OPENING}${ext}${UNLISTED_CLOSING}`

/** Whether a recorded sentence is one `unlistedExtensionSentence` made, so a list keyed by sentence can treat it as `files_not_ordinary`. */
export const isUnlistedExtensionSentence = (sentence: string): boolean =>
  sentence.startsWith(UNLISTED_OPENING) && sentence.endsWith(UNLISTED_CLOSING)

const needsYou = (reason: NeedsYouReason, hasFindings = false, summary?: string): Decision => ({
  kind: 'needs-you',
  reason,
  summary: summary ?? NEEDS_YOU_SUMMARIES[reason],
  draftAllowed: DRAFT_ALLOWED[reason] || (DRAFT_WHEN_FINDINGS.has(reason) && hasFindings),
})

const count = (n: unknown): boolean => typeof n === 'number' && Number.isInteger(n) && n >= 0
const text = (s: unknown): s is string => typeof s === 'string' && s.trim() !== ''
const isObject = (o: unknown): o is Record<string, unknown> =>
  typeof o === 'object' && o !== null && !Array.isArray(o)
const stringOrNull = (s: unknown): boolean => s === null || typeof s === 'string'

/** The places of hidden characters in added lines, as the scan reports them: a file, a line, a code point, and a count of the rest. */
function wellFormedHidden(hidden: unknown): boolean {
  if (!isObject(hidden) || !Array.isArray(hidden.places) || !count(hidden.more)) return false
  return (hidden.places as unknown[]).every(
    (place) =>
      isObject(place) &&
      text(place.path) &&
      typeof place.line === 'number' &&
      Number.isInteger(place.line) &&
      place.line >= 1 &&
      typeof place.cp === 'number' &&
      Number.isInteger(place.cp) &&
      place.cp >= 0 &&
      place.cp <= 0x10ffff,
  )
}

/** The facts, opt-in, labels, files and scan are all present and of the right type. */
function wellFormedInput(input: PolicyInput): boolean {
  const { facts, optIn, labels, files, preTrust } = input
  if (!isObject(facts) || !isObject(optIn) || !isObject(preTrust)) return false
  if (!Array.isArray(labels) || !labels.every((l) => typeof l === 'string')) return false
  if (
    typeof preTrust.hit !== 'boolean' ||
    !Array.isArray(preTrust.signals) ||
    !Array.isArray(files)
  )
    return false
  if (preTrust.hidden !== undefined && !wellFormedHidden(preTrust.hidden)) return false
  if (
    !files.every(
      (f) =>
        isObject(f) &&
        text(f.path) &&
        stringOrNull(f.oldPath) &&
        (f.modes === undefined ||
          (Array.isArray(f.modes) && f.modes.every((m) => typeof m === 'string' || m === null))) &&
        (f.changedLines === null ||
          (Array.isArray(f.changedLines) && f.changedLines.every((l) => typeof l === 'string'))),
    )
  ) {
    return false
  }
  return (
    typeof facts.fork === 'boolean' &&
    typeof facts.requestedOnlyViaTeam === 'boolean' &&
    typeof facts.teamsListable === 'boolean' &&
    stringOrNull(facts.authorLogin) &&
    stringOrNull(facts.viewerLogin) &&
    stringOrNull(facts.authorAssociation) &&
    stringOrNull(facts.repositoryId) &&
    stringOrNull(optIn.repositoryId)
  )
}

/** The counts of "must this be fixed before merging?" answers: whole numbers, never more than the plain minors. */
function malformedAnswers(v: ReviewVerdict): boolean {
  const { minorsCleared = 0, minorsUnanswered = 0 } = v
  return (
    !count(minorsCleared) ||
    !count(minorsUnanswered) ||
    minorsCleared + minorsUnanswered > v.blockingMinors + (v.questionMinors ?? 0)
  )
}

function malformed(v: ReviewVerdict, currentHead: string): boolean {
  return (
    !isObject(v) ||
    !count(v.blocking) ||
    !count(v.blockingMinors) ||
    !count(v.blockingMajors) ||
    !count(v.blockingSecurity) ||
    !count(v.blockingIntent) ||
    v.blockingMinors + v.blockingMajors + v.blockingSecurity + v.blockingIntent !== v.blocking ||
    (v.requesting !== undefined && (!count(v.requesting) || v.requesting > v.blocking)) ||
    (v.requestable !== undefined && (!count(v.requestable) || v.requestable > v.blocking)) ||
    !count(v.dropped) ||
    !count(v.refutedTrace) ||
    v.refutedTrace > v.dropped ||
    !count(v.questions) ||
    (v.questionMinors !== undefined &&
      (!count(v.questionMinors) || v.questionMinors > v.questions)) ||
    malformedAnswers(v) ||
    !count(v.nits) ||
    !count(v.earlierFixed) ||
    !count(v.earlierStill) ||
    !count(v.earlierUnsure) ||
    !count(v.lowered) ||
    (v.heldByNote !== undefined && !count(v.heldByNote)) ||
    !count(v.unreadFiles) ||
    typeof v.deletionsUnsearched !== 'boolean' ||
    !count(v.redactions) ||
    !Array.isArray(v.reasons) ||
    !v.reasons.every(text) ||
    !Array.isArray(v.lensesRan) ||
    !v.lensesRan.every(text) ||
    typeof v.tooBig !== 'boolean' ||
    !text(v.reviewedHead) ||
    !text(currentHead)
  )
}

function repositoryMismatch(input: PolicyInput): boolean {
  const { optIn, facts } = input
  if (optIn.repositoryId === null) return optIn.approve === true
  if (optIn.approve === true && (!text(optIn.repositoryId) || !text(facts.repositoryId)))
    return true
  return facts.repositoryId === null || optIn.repositoryId !== facts.repositoryId
}

function untrustedReason(input: PolicyInput): NeedsYouReason | null {
  const { facts } = input
  const trusted =
    facts.authorAssociation !== null && TRUSTED_ASSOCIATIONS.has(facts.authorAssociation)
  // The one place that asks whether a bot opened it. GitHub gives a bot no association, so for one the
  // proof of trust is where its branch is: it can only push here when the repository gave it that right.
  // A fork of its own is an outsider's fork (the next line). Past this a bot is an author like any other.
  if (!trusted && facts.authorIsBot !== true) return 'untrusted_author'
  if (facts.fork) return 'fork'
  if (!facts.teamsListable) return 'teams_not_listable'
  return null
}

/**
 * The decision for a finished review. Same as `decideWithSwitch` with the real switch; this is the
 * only entry point callers use.
 */
export function decidePublication(input: PolicyInput): Decision {
  return decideWithSwitch(input, codeSwitch())
}

/**
 * The policy with the approval switch passed in, so tests can prove the approve row works when the
 * switch is on. Production code calls `decidePublication`, which passes the constant.
 */
export function decideWithSwitch(input: PolicyInput, approvalEnabled: boolean): Decision {
  if (!isObject(input) || !wellFormedInput(input)) return needsYou('malformed_facts')
  const { verdict, facts } = input
  const author = text(facts.authorLogin) ? facts.authorLogin.toLowerCase() : null
  const viewer = text(facts.viewerLogin) ? facts.viewerLogin.toLowerCase() : null

  if (isOwnPull(facts.authorLogin, facts.viewerLogin)) return decideOwn(input)

  if (author === null) return needsYou('unknown_author')
  if (viewer === null) return needsYou('unknown_viewer')
  const broken = unreadableReview(input)
  if (broken !== null) return broken

  const untrusted = untrustedReason(input)
  if (untrusted !== null) {
    // The reason stays who-asked-or-wrote, but a draft goes beside the notice only when the review has
    // findings and the same pull request from a trusted requester would itself get a draft or an approval.
    const rest = decideAfterWho(input, approvalEnabled)
    const restDrafts =
      rest.kind === 'draft' ||
      rest.kind === 'approve' ||
      rest.kind === 'comment' ||
      rest.kind === 'request-changes' ||
      (rest.kind === 'needs-you' && rest.draftAllowed)
    // text that matched the scan never gets a draft beside an author or a fork the owner has to judge
    const clean = scanVerdict(input.preTrust) === 'none'
    return needsYou(untrusted, clean && hasFindings(verdict) && restDrafts)
  }
  return decideAfterWho(input, approvalEnabled)
}

/** Whether the pull request is the signed-in account's own; an unknown login is nobody's. */
export function isOwnPull(author: unknown, viewer: unknown): boolean {
  return text(author) && text(viewer) && author.toLowerCase() === viewer.toLowerCase()
}

const NOTHING_FOR_OWN: Decision = {
  kind: 'silent',
  reason: 'own_pull_request',
  noFindingsDue: false,
}

/**
 * The owner's own pull request: a Comment under `own_pull_requests = "post"`, whatever `publish` says, and otherwise
 * nothing on GitHub. It is never approved, never asks for changes and is never a draft. The rules about who wrote it or
 * asked do not apply; the ones about the review itself do, and what they would hand to the owner posts nothing.
 */
function decideOwn(input: PolicyInput): Decision {
  if (input.ownPullRequests !== 'post') return NOTHING_FOR_OWN
  const { verdict } = input
  const broken = unreadableReview(input)
  if (broken !== null) return broken
  const approval = approvalOf(input)
  const decided = decideAfterWho(
    {
      ...input,
      publish: 'post',
      optIn: { ...input.optIn, approve: false },
      // a note that set a finding aside holds approvals only, and none is made here
      approval: { ...(approval as PolicyInput['approval']), noteAsideHoldsApproval: false },
      changes: { enabled: false, ownerSwitch: false, standing: 'unknown' },
    },
    false,
  )
  if (decided.kind === 'needs-you') return { ...decided, draftAllowed: false }
  if (decided.kind !== 'comment') return NOTHING_FOR_OWN
  // why it was not approved is not said: nobody could have approved it
  return {
    kind: 'comment',
    reason: verdict.blocking > 0 || verdict.questions > 0 ? 'findings' : 'no_blocking',
    ...(decided.notApproved === 'scan_signal' ? { notApproved: 'scan_signal' as const } : {}),
  }
}

/** Why a finished review cannot be placed at all, or null. */
function unreadableReview(input: PolicyInput): Decision | null {
  const { verdict } = input
  if (malformed(verdict, input.currentHead)) return needsYou('malformed_verdict')
  if (verdict.gate !== 'PASS' && verdict.gate !== 'REVISE' && verdict.gate !== 'STOP') {
    return needsYou('unknown_gate')
  }
  // A large pull request of recorded data alone, whose glance failed, is posted: it says nothing was looked at.
  if (verdict.lensesRan.length === 0 && verdict.bigHold !== 'big_data_only') {
    return needsYou('no_lenses')
  }
  if (input.files.length === 0) return needsYou('files_unknown')
  return null
}

/** The verdict is well-formed here, so its counts are whole numbers. */
const hasFindings = (v: ReviewVerdict): boolean =>
  v.blocking > 0 || v.dropped > 0 || v.questions > 0 || v.nits > 0

/** Whether one of the owner's notes set a finding aside in this review. The posted review always says so. */
const heldByNote = (v: ReviewVerdict): boolean => (v.heldByNote ?? 0) > 0

/**
 * Whether a review in which a note set a finding aside is kept from approving: with the repository's
 * `note_aside_holds_approval` true, which is the default, any value but an explicit false takes the same stricter rule.
 * Held, the review is left to the owner when that rule is the only thing between it and an approval: the owner is told
 * the pull request needs him, and nothing is posted. Anything else that keeps the review from approving decides as it
 * would without notes. Not held, the review may approve when every other gate passes, and the approval says so.
 */
export function noteAsideHolds(setting: unknown): boolean {
  return setting !== false
}

/** What the history line says follows from a note setting a finding aside. */
export const heldByNoteConsequence = (holds: boolean): string =>
  holds ? 'so this review does not approve' : 'and the review says so'

/** The first approval gate that does not hold, or null. A decision-time look: skip lists and the request were checked when the review was claimed. */
export function approvalWhy(input: PolicyInput, approvalEnabled: boolean): NotApprovedWhy | null {
  const { approval } = input
  const approvalInput = isObject(approval) ? approval : null
  try {
    return approvalBlock(gatesOf(input, approvalInput, approvalEnabled))
  } catch {
    // state facts of a shape nobody expected cannot approve
    return 'unreadable'
  }
}

/**
 * What in the verdict itself, and in no gate, keeps a review with findings from being approved; null where nothing does.
 * It only words the review.
 */
export function heldByVerdict(input: PolicyInput): NotApprovedWhy | null {
  const { verdict } = input
  const approval = approvalOf(input)
  if (holdingDroppedOf(verdict, approval) > 0) return 'dropped'
  if (verdict.lowered > 0 && loweredHoldsOf(approval)) return 'lowered'
  const noted = heldByNote(verdict) && noteAsideHolds(approval?.noteAsideHoldsApproval)
  return noted ? 'note_set_aside' : null
}

/**
 * Whether the note rule alone stands between this review and an approval: a note set a finding aside, the repository
 * holds an approval for that, and every approval gate would let the review approve without it. Where the repository
 * does not post, or the queue is paused, that is a matter of the mode and not of the review, so it does not count as
 * something else standing: the gates are read as for a posting queue. For a repository that does not post the pull
 * request's state was never read, so the gates that need it are not asked; the switches, the opt-in and the gates the
 * decision knows (the label, the intent lens, unread files, sensitive files, unsearched deletions) are. The caller has
 * seen to the findings that stand.
 */
function leftToOwnerByNote(input: PolicyInput, approvalEnabled: boolean): boolean {
  const approvalInput = approvalOf(input)
  if (!heldByNote(input.verdict) || !noteAsideHolds(approvalInput?.noteAsideHoldsApproval)) {
    return false
  }
  try {
    const facts = {
      ...gatesOf(input, approvalInput, approvalEnabled),
      posting: true,
      paused: false,
      // the question is what stands between the review and an approval once it is read in full
      lightRead: false,
    }
    return input.publish === 'post'
      ? approvalBlock(facts) === null
      : localApprovalBlock(facts) === null && changeApprovalBlock(facts) === null
  } catch {
    return false
  }
}

/**
 * Whether checks still running are all of the pull request's state that stops an approval: asked only of a review the
 * `state` gate stopped, which is the last gate, so every other one holds. Such a review can be approved later.
 */
function waitsForRunningChecks(input: PolicyInput): boolean {
  const approval = approvalOf(input)
  const state = approval?.state ?? null
  return (
    state !== null && onlyChecksRunning(stateNotes(state, approval?.acceptStaleApproval === true))
  )
}

function gatesOf(
  input: PolicyInput,
  approvalInput: PolicyInput['approval'] | null,
  approvalEnabled: boolean,
): ApprovalGateFacts {
  const { verdict, facts, optIn } = input
  return approvalFactsNow({
    codeSwitch: approvalEnabled,
    ownerSwitch: approvalInput?.ownerSwitch === true,
    // the skip lists and the request were checked when the review was claimed
    settings: {
      approve: optIn.approve === true,
      publish: input.publish,
      acceptStaleApproval: approvalInput?.acceptStaleApproval === true,
      // anything but an explicit off holds
      holdForOthers: approvalInput?.holdForOthers !== false,
      skipLabels: [],
      skipAuthors: [],
    },
    pin: text(optIn.repositoryId) ? optIn.repositoryId : null,
    paused: input.paused,
    pull: {
      headSha: input.currentHead,
      labels: input.labels,
      authorLogin: facts.authorLogin ?? '',
      repositoryId: facts.repositoryId,
      closed: false,
    },
    viewerLogin: facts.viewerLogin,
    ownRequestStands: approvalInput?.ownRequestStands === true,
    ownRequestIds: approvalInput?.ownRequestIds ?? [],
    reviewedHead: verdict.reviewedHead,
    reviewedBaseRef: approvalInput?.reviewedBaseRef ?? '',
    intentRan: verdict.lensesRan.includes(INTENT_LENS),
    state: approvalInput?.state ?? null,
    unreadHolds: approvalInput?.requireFullRead !== false && verdict.unreadFiles > 0,
    sensitiveKind: firstSensitiveKind(input.files),
    deletionsUnsearched: verdict.deletionsUnsearched,
    hiddenInCode: input.preTrust.hidden !== undefined,
    bigHold: verdict.bigHold ?? null,
    lightRead: verdict.lightRead === true,
    unfinishedRead: verdict.unfinishedRead === true,
    scanMatched: scanVerdict(input.preTrust) === 'matched',
  })
}

/** What a request for changes needs, read strictly: anything but an exact `true` is off, and an unknown standing is `unknown`. */
function changesOf(input: PolicyInput): {
  enabled: boolean
  ownerSwitch: boolean
  standing: string
} {
  const changes: unknown = input.changes
  if (!isObject(changes)) return { enabled: false, ownerSwitch: false, standing: 'unknown' }
  const standing = changes.standing
  return {
    enabled: changes.enabled === true,
    ownerSwitch: changes.ownerSwitch === true,
    standing: standing === 'none' || standing === 'stands' ? standing : 'unknown',
  }
}

/** The approval facts when they are an object; anything else reads as the defaults. */
const approvalOf = (input: PolicyInput): PolicyInput['approval'] | null =>
  isObject(input.approval) ? input.approval : null

/** The repository settings the minors rule reads. */
type MinorsSettings = Pick<
  ApprovalInput,
  'approvalMode' | 'loweredHoldsApproval' | 'refutedHoldsApproval'
>

/** The repository's approval mode: absent is `balanced`, and any value that is not one of the three is `strict`. */
export function approvalModeOf(approval: { approvalMode?: unknown } | null): ApprovalMode {
  const mode: unknown = approval?.approvalMode
  if (mode === undefined) return 'balanced'
  return mode === 'balanced' || mode === 'lenient' ? mode : 'strict'
}

/** Whether a refuted trace candidate holds an approval: only with `refuted_holds_approval = "all"`; any value but the default "lens" takes the stricter rule. */
export function refutedTraceHolds(setting: unknown): boolean {
  return !(setting === undefined || setting === 'lens')
}

/** The verifier's dropped findings that hold an approval: with `refuted_holds_approval = "lens"` (the default) a refuted trace candidate holds nothing, with "all" every one does; any other value takes the stricter rule. */
function holdingDroppedOf(verdict: ReviewVerdict, approval: MinorsSettings | null): number {
  return refutedTraceHolds(approval?.refutedHoldsApproval)
    ? verdict.dropped
    : verdict.dropped - verdict.refutedTrace
}

/** Whether a finding lowered to a nit holds an approval: only with `lowered_holds_approval = true`. Absent is false, as the default is, and an unreadable value holds. */
export function loweredNitsHold(setting: unknown): boolean {
  return !(setting === undefined || setting === false)
}

const loweredHoldsOf = (approval: MinorsSettings | null): boolean =>
  loweredNitsHold(approval?.loweredHoldsApproval)

/**
 * Whether a review whose findings above a nit are all minors may still approve under the mode: no major or blocker,
 * no finding of the security lens, no intent finding (from the intent lens, or a major or blocker tagged by any pass as an unmet claim), no open
 * question that is not a plain minor (a minor question counts as one minor), nothing the verifier dropped that holds an
 * approval and no lowered finding that holds one; `balanced` also needs every one of those minors answered "no" to
 * "must this be fixed before merging?", however many there are. A REVISE has minors of its own; a PASS can only
 * qualify through its minor questions. This is the review's part of the answer: the approval gates and the
 * repository's other settings come before it.
 */
export function approvesWithMinors(
  verdict: ReviewVerdict,
  approval: MinorsSettings | null,
): boolean {
  const mode = approvalModeOf(approval)
  if (mode === 'strict') return false
  if (verdict.gate !== 'REVISE' && verdict.gate !== 'PASS') return false
  if (malformed(verdict, verdict.reviewedHead)) return false
  const minorQuestions = verdict.questionMinors ?? 0
  const minors = verdict.blockingMinors + minorQuestions
  if (minors === 0) return false
  if (verdict.blockingMajors > 0 || verdict.blockingSecurity > 0 || verdict.blockingIntent > 0) {
    return false
  }
  if (verdict.questions > minorQuestions || holdingDroppedOf(verdict, approval) > 0) return false
  if (verdict.lowered > 0 && loweredHoldsOf(approval)) return false
  return mode === 'lenient' || (verdict.minorsCleared ?? 0) === minors
}

/** Every rule after the author, fork and team checks; the input is already known to be well-formed. */
function decideAfterWho(input: PolicyInput, approvalEnabled: boolean): Decision {
  const { verdict } = input
  if (repositoryMismatch(input)) return needsYou('repository_mismatch')
  if (input.currentHead !== verdict.reviewedHead) return needsYou('head_moved')
  const scan = scanVerdict(input.preTrust)
  if (scan === 'unread') return needsYou('pretrust_hit', false, SCAN_UNREAD_SUMMARY)
  const decided = decideReview(input, approvalEnabled)
  if (scan === 'none') return decided
  return heldByScan(decided, input.verdict)
}

/**
 * The decision of a review whose pull request's text matched the scan: nothing becomes an approval or a request for
 * changes, a Comment says why it is not an approval, and a review that would have said nothing is left as a draft
 * instead, so it never reads as clean. What goes to the owner still does.
 */
export function heldByScan(decided: Decision, verdict: ReviewVerdict): Decision {
  const comment = (reason: 'findings' | 'no_blocking'): Decision => ({
    kind: 'comment',
    reason,
    notApproved: 'scan_signal',
  })
  switch (decided.kind) {
    case 'approve':
      return comment(
        decided.reason === 'approved_with_comments' || verdict.blocking > 0 || verdict.questions > 0
          ? 'findings'
          : 'no_blocking',
      )
    case 'request-changes':
      return comment('findings')
    case 'comment':
      return { ...decided, notApproved: 'scan_signal' }
    case 'silent':
      return decided.noFindingsDue ? { kind: 'draft', reason: 'scan_signal' } : decided
    case 'draft':
    case 'needs-you':
      return decided
  }
}

/** The rows after the scan: the same for a review whose text matched as for any other. */
function decideReview(input: PolicyInput, approvalEnabled: boolean): Decision {
  const { verdict } = input
  if (verdict.tooBig) return needsYou('too_big')
  if (verdict.reasons.includes(FORBIDDEN_TOOL_REASON)) return needsYou('steered_tool_call')
  if (verdict.reasons.length > 0) {
    return needsYou(
      'gate_reasons',
      false,
      verdict.reasons.every((reason) => reason === NOTHING_TO_READ)
        ? NOTHING_TO_READ_SUMMARY
        : undefined,
    )
  }
  if (verdict.gate === 'PASS' && verdict.blocking > 0) return needsYou('inconsistent_verdict')
  if (verdict.gate === 'STOP') return needsYou('gate_stop')
  // `sensitive_files` and `unusual_files`: "post" (the default) lets the review go on through the rows below, where a
  // sensitive change is posted but never approved (the approval gates see to that); any other value hands it over.
  const approval = approvalOf(input)
  const sensitiveSetting: unknown = approval?.sensitiveFiles
  if (
    firstSensitiveKind(input.files) !== null &&
    !(sensitiveSetting === undefined || sensitiveSetting === 'post')
  ) {
    return needsYou('sensitive_files')
  }
  const unusualSetting: unknown = approval?.unusualFiles
  if (
    firstNotOrdinary(input.files) !== null &&
    !(unusualSetting === undefined || unusualSetting === 'post')
  ) {
    const ext = unlistedExtension(input.files)
    return needsYou(
      'files_not_ordinary',
      hasFindings(verdict),
      ext === null ? undefined : unlistedExtensionSentence(ext),
    )
  }

  // A paused queue still drafts: it does not post.
  const posting = input.publish === 'post' && input.paused === false
  const standing = verdict.blocking > 0 || verdict.questions > 0
  // A second reading that was needed and did not finish is said beside the findings too.
  const comment = (): Decision => ({
    kind: 'comment',
    reason: standing ? 'findings' : 'no_blocking',
    ...(posting && verdict.unfinishedRead === true && approval?.ownerSwitch === true
      ? { notApproved: 'light_read' as const }
      : {}),
  })
  // Under `refuted_holds_approval = "lens"` (the default) a refuted trace candidate holds nothing; "all" holds on every one.
  // Any other value than absent or "lens" is not recognised and takes the stricter rule.
  const holdingDropped = holdingDroppedOf(verdict, approval)
  const loweredHolds = loweredHoldsOf(approval)

  // Only minors survived, and the repository's approval mode lets a review carry them: it may approve, and the
  // approval lists them. Every approval gate still applies; when one does not hold, this is the Comment below. A PASS
  // gets here only through minor questions, which the approval asks in the open part of its body.
  const approvedWithMinors = (): Decision => {
    if (leftToOwnerByNote(input, approvalEnabled)) return needsYou('note_set_aside', true)
    const stoppedBy = approvalWhy(input, approvalEnabled)
    return stoppedBy === null
      ? { kind: 'approve', reason: 'approved_with_comments' }
      : { kind: 'comment', reason: 'findings', notApproved: stoppedBy }
  }

  // A REVISE with nothing above a nit to show is not posted as "no blocking findings": it stays a draft.
  if (verdict.gate === 'REVISE') {
    // A finding the verifier confirmed at the level its kind sets asks for changes, ahead of every approval row (it
    // is a different outcome from the approve-with-minors one: such a review has a major or a blocker, never only
    // minors). Only where the repository's own entry says so and the review posts; the owner's switch stops a new
    // request, and a request that already stands is never made twice.
    const changes = changesOf(input)
    if (posting && changes.enabled && (verdict.requesting ?? 0) > 0) {
      if (changes.standing === 'stands') {
        return { kind: 'comment', reason: 'findings', requestStands: true }
      }
      // Hidden characters in added code never end in a request, as they never end in an approval: the Comment below.
      // making one needs the second check too
      if (
        (verdict.requestable ?? 0) > 0 &&
        changes.ownerSwitch &&
        changes.standing === 'none' &&
        input.preTrust.hidden === undefined
      ) {
        return { kind: 'request-changes', reason: 'findings' }
      }
    }
    if (posting && approvesWithMinors(verdict, approval)) return approvedWithMinors()
    // Not posting, the note is the only thing that keeps minors from "approved with comments": left to the owner, as a PASS with nits is.
    if (
      !posting &&
      approvesWithMinors(verdict, approval) &&
      leftToOwnerByNote(input, approvalEnabled)
    ) {
      return needsYou('note_set_aside', true)
    }
    return posting && standing ? comment() : { kind: 'draft', reason: 'gate_revise' }
  }
  // A PASS with minor questions approves when nothing else stops it. When checks still running are what stops it, the
  // Comment carries that reason, so it is read again like any approval and held until they pass; when anything else or a
  // note does, it is posted exactly as a PASS with a question always was, with no reason added here (`comment()` says an
  // unfinished reading).
  if (posting && verdict.questions > 0 && approvesWithMinors(verdict, approval)) {
    const decided = approvedWithMinors()
    if (decided.kind === 'approve') return decided
    if (
      decided.kind === 'comment' &&
      decided.notApproved === 'state' &&
      waitsForRunningChecks(input) &&
      // a finding a note set aside holds the later approval too, so nothing would wait
      !(heldByNote(verdict) && noteAsideHolds(approval?.noteAsideHoldsApproval))
    ) {
      return decided
    }
  }
  if (holdingDropped > 0 || verdict.questions > 0) {
    // Nothing is approved beside a held finding the verifier dropped or was unsure of; the short Comment says so (or that approving is off).
    return posting
      ? {
          ...comment(),
          ...(standing ? {} : { notApproved: approvalEnabled ? 'dropped' : 'switch_off' }),
        }
      : { kind: 'draft', reason: 'dropped_findings' }
  }
  // A finding a note set aside, with nothing else in the way of an approval, is left to the owner: told, never posted
  // (a Comment would read as clean, and the label cannot stand for the owner's look). Whatever else stands decides below.
  if (!(verdict.lowered > 0 && loweredHolds) && leftToOwnerByNote(input, approvalEnabled)) {
    return needsYou('note_set_aside', hasFindings(verdict))
  }
  // Only refuted trace candidates are left: no approval is held for them, and a repository that does not post still
  // gets the draft that lists them as refuted.
  if (verdict.dropped > 0 && !posting) return { kind: 'draft', reason: 'dropped_findings' }
  if (verdict.lowered > 0 && loweredHolds) {
    // With the repository's `lowered_holds_approval = true`, a finding the verifier corrected down to a nit, or the
    // tie-break settled as one, holds the approval exactly like a dropped one. Otherwise it is one more nit.
    return posting
      ? {
          kind: 'comment',
          reason: 'no_blocking',
          notApproved: approvalEnabled ? 'lowered' : 'switch_off',
        }
      : { kind: 'draft', reason: 'lowered_findings' }
  }

  const why = approvalWhy(input, approvalEnabled)
  if (why === null) return { kind: 'approve', reason: 'clean_pass_opted_in' }
  if (posting) return { kind: 'comment', reason: 'no_blocking', notApproved: why }
  // Nits do not block approval; the publisher posts every one with it.
  if (verdict.nits > 0) return { kind: 'draft', reason: 'nits' }
  // Hidden characters in the change's added lines are told to the owner in a draft even when there is nothing else to say.
  if (input.preTrust.hidden !== undefined) return { kind: 'draft', reason: 'hidden_in_code' }
  return { kind: 'silent', reason: 'clean_pass_not_approved', noFindingsDue: true }
}
