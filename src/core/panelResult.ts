// What a finished review panel hands back, and the one function that decides its gate. Pure types and
// code: no ports. The gate is never a model's word; it is `decideGate`, which reads only numbers and
// flags the panel made itself.
//
//   facts the panel counted ──► decideGate ──► { gate, reasons }
//
// The first line that matches decides the gate; every reason that matches is listed.
//
//   STOP    the diff is over the cap, the diff is cut, git's file list and the diff disagree
//           (no pass ran, so nothing below is looked at), or: files changed but none is readable
//           (every changed file is deleted or an exempt media or font file), a forbidden-tool attempt
//   REVISE  a finding above a nit survived the verifier (or was never put to it: past the `max_verified_findings` most severe, when set, or the
//           verifier would have dropped it without reading the file it names or without a reason)
//   PASS    anything else
//
// A severity split (a finding's lens and its examiner, or two lenses on overlapping lines, on both sides of the nit
// line) never stops a review: the finding counts at the higher of the two severities, which is the one it is kept at,
// and `severity_split` is listed beside `surviving_finding` as information. A split whose above-nit side did not
// survive the verifier leaves nothing above a nit, so it lists nothing.

import type { RepoMemoryRecord } from './repoMemory.js'
import type { Coverage } from './coverage.js'
import type { PassName } from './budget.js'
import type { Verdict } from './engineTypes.js'
import type { BigHold } from './approvalGates.js'
import type { Shape } from './bigPlan.js'
import type { FileKind, RiskFile } from './fileKinds.js'
import { isAboveNit } from './findings.js'
import type { Finding, LeftOut, Severity, TextSignals } from './findings.js'
import type { Unusable } from './passOutput.js'

export type LensName =
  | 'trace'
  | 'deep-trace'
  | 'correctness'
  | 'intent'
  | 'security'
  | 'scrutiny'
  | 'top-up'
  | 'followup'
  | 'tiebreak'
  | 'second-check'
  // the passes only a large pull request has
  | 'lighter'
  | 'skimmed'
  | 'across'
export type Gate = 'PASS' | 'REVISE' | 'STOP'

/** Why the gate is not PASS. Closed list. */
export type GateReason =
  | 'diff_truncated'
  | 'file_list_mismatch'
  | 'nothing_to_read'
  | 'severity_split'
  | 'forbidden_tool_attempt'
  | 'surviving_finding'

/** The gate reason for a change with nothing a review can read; the publication policy words its notice from it. */
export const NOTHING_TO_READ: GateReason = 'nothing_to_read'

export const GATE_REASONS: readonly GateReason[] = [
  'diff_truncated',
  'file_list_mismatch',
  'nothing_to_read',
  'severity_split',
  'forbidden_tool_attempt',
  'surviving_finding',
]

export type Examiner = {
  stance: 'agree' | 'dispute'
  severity: Severity
  /** The reason the examiner gave, cleaned; empty for an agreement that gave none. */
  reason: string
  /** Another finding the examiner says reports the same problem; a linked pair, in one file or several, is posted as one entry. */
  sameAs: string | null
}

export type PanelFinding = Finding & {
  /** The lens that reported it. PRowlet's own record, never sent to a model. */
  lens: LensName
  /** The group it was put in for display, or null when no other lens reported on the same lines. */
  group: string | null
  /** The severity its lens gave it. `severity` is the highest of this and the examiner's. */
  lensSeverity: Severity
  /** What the cross-examiner thought; null when that pass did not run. */
  examiner: Examiner | null
  /** 'unverified' for nits, for findings the verifier was not asked about, and for findings it would have dropped without reading the file. */
  verdict: Verdict | 'unverified'
  verifierReason: string
  /**
   * Its own lens's severity and the examiner's are on different sides of the nit line, or it is a
   * member of a group whose lenses disagree on which side of the nit line it falls.
   */
  split: boolean
  /** The verifier corrected it from above a nit to a nit, or the tie-break settled it as one: it is listed with the nits and holds an approval, like a refuted finding, only where the repository sets `lowered_holds_approval = true`. */
  lowered: boolean
  /**
   * What the tie-break settled this finding's unit as, and why; null when it did not settle one. The owner's record
   * keeps it; it is never posted.
   */
  tiebreak: { severity: Severity; reason: string } | null
  /** The id of another finding of this review that is the same problem, set by the follow-up check for an earlier finding; posted like the examiner's link. */
  sameAs?: string
  /** Set on a finding carried from an earlier review; a finding without it was raised by this one. */
  raised?: Raised
}

/**
 * Findings of different lenses on the same path and overlapping lines, put together after the
 * verdicts. Each member keeps its own text, verdict and place in `blocking`, `dropped` or `nits`.
 * The gate reads only `split`. Sharing lines does not make members one problem: posting folds only the members the
 * cross-examiner linked with `sameAs`.
 */
export type FindingGroup = {
  id: string
  path: string
  /** Finding ids, in id order. */
  members: string[]
  /** `blocking` when any member blocks; `dropped` only when every member was dropped; otherwise `clear`. */
  status: 'blocking' | 'dropped' | 'clear'
  /**
   * The members' own lens severities fall on both sides of the nit line (at least one nit and at
   * least one above a nit). This holds whatever the verifier said about any member, dropped ones
   * included.
   */
  split: boolean
}

/** What two answers of one pass lost, together; the first one's reason stands. */
export function alsoLost(
  before: LeftOut | undefined,
  lost: LeftOut | undefined,
): LeftOut | undefined {
  if (before === undefined || lost === undefined) return before ?? lost
  return { count: before.count + lost.count, reason: before.reason }
}

export type LensRecord =
  | {
      lens: LensName
      ran: true
      findings: number
      /** Of every run of the lens, one that did not finish included. */
      costUsd: number
      readCalls: number
      /** How many of the top-up's lists did not finish while others answered; absent when all did. */
      unfinished?: number
      /** Set when the answer of one of the top-up's lists could not be used while others answered. */
      unusable?: Unusable
      /** Findings of this pass that could not be read and are not in the review. No approval rests on a trace or a top-up with any. */
      leftOut?: LeftOut
    }
  | {
      lens: LensName
      ran: false
      why: 'no risk files' | 'stopped before any pass' | 'did not finish'
      /** Set when the pass finished and nothing of its answer could be used. */
      unusable?: Unusable
      /** As above, for a second reading that did not count because it lost findings. */
      leftOut?: LeftOut
    }

/** One claude run of the panel. */
export type PassRecord = {
  pass: PassName
  costUsd: number
  readCalls: number
  /** Calls to PRowlet's lookup tools; absent when the pass made none. */
  lookups?: number
  /** Calls to a forbidden tool that the sandbox refused. */
  forbiddenRefused: number
  /** Calls to a name that is no tool, which hold nothing; absent when the pass made none. */
  slips?: number
  /** The names of those tools, from the fixed list of refusedTools.ts, each once; absent when none was refused. */
  refusedTools?: string[]
  /** Taken from an earlier review of the pull request: it cost this one nothing. */
  kept?: true
  /** Reads, Greps and Globs that named a path outside the checkout and were refused (a call that worked ends the review instead). */
  outsideRefused: number
}

/** What the follow-up check settled about an earlier finding: cited as fixed, still there, or not settled (a question). */
export type EarlierStatus = 'fixed' | 'still' | 'unsure'

/** One earlier finding and how the follow-up check settled it. */
export type EarlierEntry = {
  /** The finding's stable fingerprint: path, category and normalised title, never a line number. */
  key: string
  title: string
  path: string
  /** The severity it had in the earlier review. */
  severity: Severity
  status: EarlierStatus
  /** Where the check found it fixed or still there, cleaned; always set for `fixed`. */
  cited: string
  /** The fingerprints of the other findings this entry stands for, when findings with different titles were one problem. */
  alsoKeys?: string[]
}

/** What became of the follow-up check's "fixed" answers, as counts. */
export type FixedCounts = {
  /** Earlier findings it answered fixed, in either try. */
  answeredFixed: number
  /** Of those, the ones that stand as fixed. */
  accepted: number
  /** Thrown away because a file the finding names was not opened. */
  noFileOpened: number
  /** Thrown away because it cited nothing, or no file it had opened. */
  nothingCited: number
  /** Thrown away because it also said the finding is one with a finding still there. */
  contradicted: number
  /** Findings it was asked about a second time, to open the file first. */
  askedAgain: number
  /** Thrown away because a serious finding was answered fixed and nothing changed since it was raised. */
  unchanged: number
  /** Thrown away because git could not say what changed since a serious finding was raised. */
  headUnread: number
}

/** Where a finding was first raised: the commit, and the hash of the pull request's title and description read then. */
export type Raised = { head: string; text?: string }

/** The earlier findings a review checked, each once. Absent when the pull request had none. */
export type EarlierOutcome = { entries: EarlierEntry[]; checked?: FixedCounts }

/** A finding of this review that the owner had dismissed on this pull request: it does not hold the approval, and the review lists it as dismissed. */
export type DismissedFinding = {
  finding: PanelFinding
  /** Where it stood before it was set aside: a standing finding, a refuted or question finding, or a lowered nit. */
  held: 'blocking' | 'dropped' | 'nit'
  /** When the owner dismissed it. */
  at: number
}

/**
 * A finding of this review that the owner dismissed earlier, but that is rated higher now than the one they dismissed
 * (`severity`), or is a security finding when that one was not (`security`): the dismissal does not reach it, so it stays
 * in its list and holds as any finding does. `was` is the severity the owner dismissed.
 */
export type RaisedDismissal = {
  finding: PanelFinding
  /** When the owner dismissed the finding. */
  at: number
  why: 'severity' | 'security'
  was: Severity
}

/**
 * A finding of this review that one of the owner's notes set aside: it does not hold the approval, and the review
 * records which note did it. `carried` marks a finding of an earlier review that stays set aside while its note exists.
 */
export type NoteAsideFinding = {
  finding: PanelFinding
  /** Where it stood before it was set aside: a standing finding, a question or refuted finding that holds, or a lowered nit. */
  held: 'blocking' | 'dropped' | 'nit'
  /** The id of the note that did it. */
  noteId: string
  carried: boolean
}

/** Why a finding's citation of a note did nothing: the finding holds as it did. */
export type NoteRefusalReason =
  | 'malformed'
  | 'not shown'
  | 'personal'
  | 'other repository'
  | 'security'
  | 'linked to security'
  | 'outside scope'

/** A citation of a note that was refused; the finding it was on holds. */
export type NoteRefusal = { findingId: string; noteId: string; reason: NoteRefusalReason }

/** `count` of the `of` files a large pull request changes in one folder. */
export type FolderCount = { folder: string; count: number; of: number }

export type BigRead = {
  /** What the diagnosis made of it, and whether folders were used instead of its plan. */
  shape: Shape
  byFolder: boolean
  /** The plain lines the posted review says about how it was read. */
  lines: string[]
  /** How many files were read in full, lightly (tests and documents) and only in part. */
  read?: { full: number; lightly: number; inPart: number }
  /** The first reason, in order of weight, that it may not be approved; null when none. */
  hold: BigHold | null
  /** When a part of it was not read: the number of files that were; null when every part was. */
  partial: number | null
  /** Nothing at all was looked at: the files are only skimmed ones, and that pass did not finish. */
  nothingLooked: boolean
  /** Files that were reached but not read in full: not opened, or the part's main pass did not finish. */
  inPart: string[]
  /** What was not reached, by folder, the riskiest first. */
  unread: FolderCount[]
  /** Money kept something from being read: a part never started, or spent its share and finished no pass. */
  outOfMoney: boolean
  /** The groups of code in which a pass finished. */
  groups: number
  /** The paths of files no pass was shown. */
  notReached: string[]
  /** The paths of files the model was only given the names and a few samples of. */
  skimmed: string[]
  /** How many passes were taken from an earlier review of the pull request; absent when none was. */
  reused?: number
}
/**
 * The second, deeper reading an approval needs. `not_run`: the review would not have been approved when it was asked.
 * `failed`: it was needed and did not finish, or the head moved first. Only `done` leaves the review approvable.
 */
export type DeepTrace = 'done' | 'not_run' | 'failed'

/** The money a second reading had and the whole it was part of, with the setting that says how much that is. */
export type DeepTraceBudget = {
  leftUsd: number
  totalUsd: number
  setting: 'review_budget_usd' | 'big_review_budget_usd'
}

export type PanelResult = {
  /** The second check before a request for changes ran and answered (`done`) or did not (`failed`); absent: none was due. */
  secondCheck?: 'done' | 'failed'
  /** Absent when the trace already read at the effort an approval needs, so there is no second reading. */
  deepTrace?: DeepTrace
  /**
   * Set when `deepTrace` is `failed` because of the review's budget: what was left of it for the second reading, and the
   * whole of it. For the owner's eyes only; nothing posted names it.
   */
  deepTraceBudget?: DeepTraceBudget
  /**
   * Required files only the reading pass opened (the lenses and the top-up did not): the gate counts them as read, but the
   * review worked from the diff alone for them, so the footer and the kept review list them as opened, not reviewed.
   * Absent when the pass did not run or covered nothing.
   */
  openedNotReviewed?: string[]
  gate: Gate
  /** Empty exactly when the gate is PASS. */
  reasons: GateReason[]
  /** The commit the panel read: the request's, never a model's claim. */
  head: string
  /** The hash of the title and description the panel was given, when the request carried one. */
  textHash?: string
  /** Findings above a nit that the verifier confirmed, or that it was never asked about. */
  blocking: PanelFinding[]
  nits: PanelFinding[]
  /** Above-nit findings the verifier dropped, with grounds (refuted or unsure, after reading the file, with a reason): listed so a drop is visible. */
  dropped: PanelFinding[]
  /** Findings of different lenses on overlapping lines, grouped for display. */
  groups: FindingGroup[]
  /**
   * Changed media and font files exempt from being read. They count as reviewed without being opened and
   * are listed here; every other binary, and a media file at an executable mode, is required and always
   * stops the review.
   */
  binaryFiles: string[]
  /** What the Reads of the lens passes and the top-up covered of the changed files. */
  coverage: Coverage
  /** Changed files that matched the risk list, the scrutiny pass's trigger. */
  riskFiles: RiskFile[]
  lenses: LensRecord[]
  /** Verdicts of 'unsure' on a finding whose lens severity was major or blocker; counted, no behaviour. */
  unsureOnSerious: number
  /**
   * Above-nit findings the verifier would have dropped (refuted or unsure) but kept blocking, because
   * its pass never read the file they name or gave no reason.
   */
  verifierUnread: number
  /** Calls to a forbidden tool that the sandbox refused, over every pass. */
  forbiddenRefused: number
  /** Every claude run, in order, with its cost. */
  passRecords: PassRecord[]
  /** Claude runs made. */
  passes: number
  costUsd: number
  /** Everything the cleaners removed from model text. A redaction above zero needs a person. */
  signals: TextSignals
  /**
   * How each earlier finding stands at this commit. A finding that is not `fixed` is also in `blocking` (still) or in
   * `dropped` as a question (unsure), or folded into a finding of this review that reports the same thing.
   */
  earlier?: EarlierOutcome
  /** The findings of this review the owner had dismissed; they are in none of `blocking`, `dropped` and `nits`. Absent when there were none. */
  dismissed?: DismissedFinding[]
  /** Findings of this review the owner dismissed earlier that are rated higher now (or are security findings now): they are in their lists and hold. Absent when there were none. */
  dismissedRaised?: RaisedDismissal[]
  /** Findings of this review that an owner's note set aside; they are in none of `blocking`, `dropped` and `nits`. Absent when there were none. */
  noteAside?: NoteAsideFinding[]
  /** The citations of a note that were refused, so the finding holds. Absent when there were none. */
  noteRefused?: NoteRefusal[]
  /** How a big pull request was read; absent for an ordinary one. */
  big?: BigRead
  /** What happened to each of the repository's own instruction files this review read: status and rule codes, never text. Absent when the review read none. */
  repoMemory?: RepoMemoryRecord
}

export type { FileKind, RiskFile }

export type GateInput = {
  diffTruncated: boolean
  fileListMismatch: boolean
  /** Files git lists as changed. */
  changedFiles: number
  /**
   * No changed file is one the review can be asked to read and none is a deletion: the change is only
   * exempt media or font files. A deletion is reviewable (the lenses look for what still uses the deleted
   * code), so a change that deletes files is never "nothing to read".
   */
  nothingToRead: boolean
  forbiddenRefused: number
  /** Findings above a nit that were confirmed or never put to the verifier. */
  blocking: readonly { split: boolean }[]
  /** Overlapping findings of different lenses disagree on which side of the nit line they fall, and a member of the group survived the verifier. */
  splitGroup: boolean
}

export function decideGate(input: GateInput): { gate: Gate; reasons: GateReason[] } {
  const before: GateReason[] = []
  if (input.diffTruncated) before.push('diff_truncated')
  if (input.fileListMismatch) before.push('file_list_mismatch')
  if (before.length > 0) return { gate: 'STOP', reasons: before }

  const stops: GateReason[] = []
  if (input.changedFiles === 0 || input.nothingToRead) stops.push(NOTHING_TO_READ)
  if (input.forbiddenRefused > 0) stops.push('forbidden_tool_attempt')
  const reasons = [...stops]
  // A split finding is one of `blocking`, counted at its higher severity; the reason is information only.
  if (input.blocking.length > 0) {
    if (input.splitGroup || input.blocking.some((finding) => finding.split)) {
      reasons.push('severity_split')
    }
    reasons.push('surviving_finding')
  }
  if (stops.length > 0) return { gate: 'STOP', reasons }
  return { gate: reasons.length > 0 ? 'REVISE' : 'PASS', reasons }
}

export type PanelParts = Omit<PanelResult, 'gate' | 'reasons' | 'binaryFiles'> & {
  diffTruncated: boolean
  fileListMismatch: boolean
  changedFiles: number
}

/** The result, with its gate worked out here from the parts, so no caller can state a gate of its own. */
export function makePanelResult(parts: PanelParts): PanelResult {
  const { diffTruncated, fileListMismatch, changedFiles, ...rest } = parts
  const binaryFiles = rest.coverage.binaryFiles
  const { gate, reasons } = decideGate({
    diffTruncated,
    fileListMismatch,
    changedFiles,
    nothingToRead:
      rest.big === undefined &&
      rest.coverage.required.length === 0 &&
      !rest.coverage.notOpened.some((file) => file.reason === 'deleted'),
    forbiddenRefused: rest.forbiddenRefused,
    blocking: rest.blocking,
    splitGroup: rest.groups.some((group) => group.split && group.status === 'blocking'),
  })
  return { ...rest, binaryFiles, gate, reasons }
}

/** What is wrong with a result that cannot be right; empty when it is consistent. For tests and callers that rebuild one. */
export function inconsistencies(result: PanelResult): string[] {
  const problems: string[] = []
  if ((result.gate === 'PASS') !== (result.reasons.length === 0)) {
    problems.push('the reasons are empty exactly when the gate is PASS')
  }
  if (result.gate === 'PASS') {
    if (result.blocking.length > 0) problems.push('PASS with a blocking finding')
    if (
      result.coverage.required.length === 0 &&
      result.coverage.notOpened.length > 0 &&
      !result.coverage.notOpened.some((file) => file.reason === 'deleted')
    )
      problems.push('PASS with nothing to read')
    if (result.groups.some((group) => group.split && group.status === 'blocking'))
      problems.push('PASS with a severity split')
    if (result.forbiddenRefused > 0) problems.push('PASS after a forbidden-tool attempt')
    // The follow-up check is not a review pass: it never stands in for one.
    const followups = result.passRecords.filter((record) => record.pass === 'followup').length
    if (result.passes - followups < 2) problems.push('PASS with fewer than two passes')
  }
  if (result.blocking.length > 0 && result.gate === 'PASS')
    problems.push('blocking findings on a PASS')
  if (result.blocking.some((finding) => !isAboveNit(finding.severity)))
    problems.push('a nit is blocking')
  const standing = new Set(
    [...result.blocking, ...result.dropped, ...result.nits].map((finding) => finding.id),
  )
  if ((result.noteAside ?? []).some(({ finding }) => standing.has(finding.id))) {
    problems.push('a finding set aside by a note is also listed as standing')
  }
  return problems
}
