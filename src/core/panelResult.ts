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
//           (every changed file is deleted or an exempt media or font file), or none was opened by a
//           successful Read, a changed file not fully read, a severity split (a finding's lens and its
//           examiner, or two lenses on overlapping lines, on both sides of the nit line), a forbidden-tool attempt
//   REVISE  a finding above a nit survived the verifier (or was never put to it: more than 20, or the
//           verifier would have dropped it without reading the file it names or without a reason)
//   PASS    anything else

import type { Coverage } from './coverage.js'
import type { PassName } from './budget.js'
import type { Verdict } from './engineTypes.js'
import type { FileKind, RiskFile } from './fileKinds.js'
import { isAboveNit } from './findings.js'
import type { Finding, Severity, TextSignals } from './findings.js'

export type LensName = 'correctness' | 'intent' | 'scrutiny'
export type Gate = 'PASS' | 'REVISE' | 'STOP'

/** Why the gate is not PASS. Closed list. */
export type GateReason =
  | 'diff_over_cap'
  | 'diff_truncated'
  | 'file_list_mismatch'
  | 'nothing_to_read'
  | 'no_read_call'
  | 'coverage_gap'
  | 'severity_split'
  | 'forbidden_tool_attempt'
  | 'surviving_finding'

export const GATE_REASONS: readonly GateReason[] = [
  'diff_over_cap',
  'diff_truncated',
  'file_list_mismatch',
  'nothing_to_read',
  'no_read_call',
  'coverage_gap',
  'severity_split',
  'forbidden_tool_attempt',
  'surviving_finding',
]

export type Examiner = {
  stance: 'agree' | 'dispute'
  severity: Severity
  /** The reason the examiner gave, cleaned; empty for an agreement that gave none. */
  reason: string
  /** Another finding the examiner says reports the same problem; recorded, never acted on. */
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
}

/**
 * Findings of different lenses on the same path and overlapping lines, put together after the
 * verdicts. Each member keeps its own text, verdict and place in `blocking`, `dropped` or `nits`.
 * The gate reads only `split`.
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

export type LensRecord =
  | { lens: LensName; ran: true; findings: number; costUsd: number; readCalls: number }
  | { lens: LensName; ran: false; why: 'no risk files' | 'stopped before any pass' }

/** One claude run of the panel. */
export type PassRecord = {
  pass: PassName
  costUsd: number
  readCalls: number
  /** Calls to a forbidden tool that the sandbox refused. */
  forbiddenRefused: number
  /** Reads, Greps and Globs that named a path outside the checkout and were refused (a call that worked ends the review instead). */
  outsideRefused: number
}

export type PanelResult = {
  gate: Gate
  /** Empty exactly when the gate is PASS. */
  reasons: GateReason[]
  /** The commit the panel read: the request's, never a model's claim. */
  head: string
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
  /** What the lens passes' Reads covered of the changed files. */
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
}

export type { FileKind, RiskFile }

export type GateInput = {
  diffOverCap: boolean
  diffTruncated: boolean
  fileListMismatch: boolean
  /** Files git lists as changed. */
  changedFiles: number
  /** No lens pass opened a changed file with a successful Read. */
  noRead: boolean
  /**
   * No changed file is one the review can be asked to read (every changed file is deleted or an exempt
   * media or font file).
   */
  nothingToRead: boolean
  /** A required changed file has a hunk no Read covered. */
  coverageGap: boolean
  forbiddenRefused: number
  /** Findings above a nit that were confirmed or never put to the verifier. */
  blocking: readonly { split: boolean }[]
  /** Overlapping findings of different lenses disagree on which side of the nit line they fall. */
  splitGroup: boolean
}

export function decideGate(input: GateInput): { gate: Gate; reasons: GateReason[] } {
  const before: GateReason[] = []
  if (input.diffOverCap) before.push('diff_over_cap')
  if (input.diffTruncated) before.push('diff_truncated')
  if (input.fileListMismatch) before.push('file_list_mismatch')
  if (before.length > 0) return { gate: 'STOP', reasons: before }

  const stops: GateReason[] = []
  if (input.changedFiles === 0 || input.nothingToRead) stops.push('nothing_to_read')
  else if (input.noRead) stops.push('no_read_call')
  if (input.coverageGap) stops.push('coverage_gap')
  if (input.splitGroup || input.blocking.some((finding) => finding.split))
    stops.push('severity_split')
  if (input.forbiddenRefused > 0) stops.push('forbidden_tool_attempt')
  const reasons = [...stops]
  if (input.blocking.length > 0) reasons.push('surviving_finding')
  if (stops.length > 0) return { gate: 'STOP', reasons }
  return { gate: reasons.length > 0 ? 'REVISE' : 'PASS', reasons }
}

export type PanelParts = Omit<PanelResult, 'gate' | 'reasons' | 'binaryFiles'> & {
  diffOverCap: boolean
  diffTruncated: boolean
  fileListMismatch: boolean
  changedFiles: number
}

/** The result, with its gate worked out here from the parts, so no caller can state a gate of its own. */
export function makePanelResult(parts: PanelParts): PanelResult {
  const { diffOverCap, diffTruncated, fileListMismatch, changedFiles, ...rest } = parts
  const binaryFiles = rest.coverage.binaryFiles
  const { gate, reasons } = decideGate({
    diffOverCap,
    diffTruncated,
    fileListMismatch,
    changedFiles,
    noRead: rest.coverage.noRead,
    nothingToRead: rest.coverage.required.length === 0,
    coverageGap: rest.coverage.required.some((file) => !file.covered),
    forbiddenRefused: rest.forbiddenRefused,
    blocking: rest.blocking,
    splitGroup: rest.groups.some((group) => group.split),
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
    if (result.coverage.required.some((file) => !file.covered))
      problems.push('PASS with an unread file')
    if (result.coverage.noRead && result.coverage.required.length > 0)
      problems.push('PASS without a Read')
    if (result.coverage.required.length === 0 && result.coverage.notOpened.length > 0)
      problems.push('PASS with nothing to read')
    if (result.groups.some((group) => group.split)) problems.push('PASS with a severity split')
    if (result.forbiddenRefused > 0) problems.push('PASS after a forbidden-tool attempt')
    if (result.passes < 2) problems.push('PASS with fewer than two passes')
  }
  if (result.blocking.length > 0 && result.gate === 'PASS')
    problems.push('blocking findings on a PASS')
  if (result.blocking.some((finding) => !isAboveNit(finding.severity)))
    problems.push('a nit is blocking')
  return problems
}
