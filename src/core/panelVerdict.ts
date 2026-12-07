// The verdict the publication policy reads, built from the review panel's result. Pure: it reads the
// panel's counted facts and its own gate and invents nothing.
//
//   PanelResult ──► gate        the chair's gate, as it is
//                   reasons     the panel's reasons without `surviving_finding` (that one is what makes
//                               a REVISE and is counted in `blocking`); `forbidden_tool_attempt` is added
//                               when a tool call was refused, so the policy steers the pull request to
//                               its owner and writes no draft
//                   lensesRan   the lenses that ran, in order
//                   notOpened   deleted and exempt media files, plus every required file no Read opened
//                               in full
//                   riskFiles   the changed files on the risk list
//                   blocking / questions / dropped / nits   the verified findings, as cleaned findings. A
//                   question is a dropped finding whose verdict is `unsure`, whatever the examiner said or
//                   whether it examined the finding: it is posted as a question, unless it overlaps a finding
//                   that blocks (its group is blocking), when it stays `dropped`. A refuted finding stays
//                   `dropped`: a draft lists it, a Comment never does
//                   redactions  secrets and home paths the cleaning removed from the model's text
//                   tooBig      false: a diff too big for a review ends before the panel runs
//
// A result that contradicts itself (a PASS with an unread file, a blocking nit) is not trusted and
// gives no verdict. So does a finding whose text would change under the cleaning again. The findings
// leave as plain `CleanedFinding`s: the lens, the examiner and the verifier's remarks stay behind.

import { asCleanedFinding } from './publisher.js'
import type { CleanedFinding, PublishFindings } from './publisher.js'
import type { Finding } from './findings.js'
import { inconsistencies } from './panelResult.js'
import type { PanelFinding, PanelResult } from './panelResult.js'
import type { ReviewVerdict } from './publication-types.js'

export type PanelVerdict =
  | {
      ok: true
      verdict: ReviewVerdict
      findings: PublishFindings
      /** The parts of `verdict.notOpened`, for the review's footer: required files no Read covered in full, deleted files, and exempt binary files. */
      notRead: string[]
      deleted: string[]
      binary: string[]
    }
  | { ok: false }

const FORBIDDEN_TOOL_REASON = 'forbidden_tool_attempt'

/** The panel's own bookkeeping on a finding; none of it is shown. */
const PANEL_ONLY = [
  'lens',
  'group',
  'lensSeverity',
  'examiner',
  'verdict',
  'verifierReason',
  'split',
] as const

function plain(finding: PanelFinding): Finding {
  const copy: Record<string, unknown> = { ...finding }
  for (const key of PANEL_ONLY) delete copy[key]
  return copy as unknown as Finding
}

/**
 * The verifier could not disprove it; the cross-examination's stance does not matter. Not when it
 * overlaps a finding that blocks (its group is blocking): the posted finding already covers the same
 * lines, so the unsure one stays dropped and only a draft lists it.
 */
const isQuestionIn =
  (panel: PanelResult) =>
  (finding: PanelFinding): boolean =>
    finding.verdict === 'unsure' &&
    !panel.groups.some((group) => group.id === finding.group && group.status === 'blocking')

function cleaned(list: readonly PanelFinding[]): CleanedFinding[] | null {
  const out: CleanedFinding[] = []
  for (const finding of list) {
    const clean = asCleanedFinding(plain(finding))
    if (clean === null) return null
    out.push(clean)
  }
  return out
}

/** The files the review did not open in full, each once: the exempt ones, then the required ones no Read covered. */
function notOpenedOf(panel: PanelResult): string[] {
  const { coverage } = panel
  const paths = [
    ...coverage.notOpened.map((file) => file.path),
    ...coverage.filesNotRead,
    ...coverage.filesPartial,
  ]
  return [...new Set(paths)]
}

const unique = (paths: readonly string[]): string[] => [...new Set(paths)]

export function panelVerdict(panel: PanelResult): PanelVerdict {
  if (inconsistencies(panel).length > 0) return { ok: false }
  const blocking = cleaned(panel.blocking)
  const isQuestion = isQuestionIn(panel)
  const questions = cleaned(panel.dropped.filter(isQuestion))
  const dropped = cleaned(panel.dropped.filter((finding) => !isQuestion(finding)))
  const nits = cleaned(panel.nits)
  if (blocking === null || questions === null || dropped === null || nits === null) {
    return { ok: false }
  }
  const reasons: string[] = panel.reasons.filter((reason) => reason !== 'surviving_finding')
  if (panel.forbiddenRefused > 0 && !reasons.includes(FORBIDDEN_TOOL_REASON)) {
    reasons.push(FORBIDDEN_TOOL_REASON)
  }
  const { secrets, homePaths } = panel.signals
  return {
    ok: true,
    findings: { blocking, questions, dropped, nits },
    notRead: unique([...panel.coverage.filesNotRead, ...panel.coverage.filesPartial]),
    deleted: unique(
      panel.coverage.notOpened.filter((file) => file.reason === 'deleted').map((file) => file.path),
    ),
    binary: unique(
      panel.coverage.notOpened.filter((file) => file.reason === 'binary').map((file) => file.path),
    ),
    verdict: {
      gate: panel.gate,
      reasons,
      reviewedHead: panel.head,
      blocking: blocking.length,
      dropped: dropped.length,
      questions: questions.length,
      nits: nits.length,
      notOpened: notOpenedOf(panel),
      riskFiles: panel.riskFiles.map((file) => file.path),
      lensesRan: panel.lenses.filter((lens) => lens.ran).map((lens) => lens.lens),
      redactions: secrets + homePaths,
      tooBig: false,
    },
  }
}
