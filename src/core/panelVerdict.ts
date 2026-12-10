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
//                   unreadFiles required files no Read covered in full (information; it can hold an approval back)
//                   deletionsUnsearched   the change deletes files, has no required file and no pass ran a Grep or Glob:
//                               it is posted but not approved
//                   riskFiles   the changed files on the risk list
//                   blocking / questions / dropped / nits   the verified findings, as cleaned findings. A
//                   question is a dropped finding whose verdict is `unsure`, whatever the examiner said or
//                   whether it examined the finding: it is posted as a question. A refuted finding stays
//                   `dropped`: a draft lists it, a Comment never does
//                   findings    with `fold_duplicates` (on by default) findings the cross-examiner called the same
//                               problem, inside one group, are one entry in these lists (the others are named by
//                               the publisher); the counts above are still made from every finding
//                   redactions  secrets and home paths the cleaning replaced with markers in the model's text, with
//                               the same count by kind (`redactionKinds`); neither changes the decision
//                   tooBig      false: a diff too big for a review ends before the panel runs
//
// A result that contradicts itself (a PASS with a blocking finding, a blocking nit) is not trusted and
// gives no verdict. So does a finding whose text would change under the cleaning again. The findings
// leave as plain `CleanedFinding`s: the lens, the examiner and the verifier's remarks stay behind.

import { foldDuplicates } from './foldDuplicates.js'
import type { SamePair } from './foldDuplicates.js'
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
  'lowered',
  'tiebreak',
] as const

function plain(finding: PanelFinding): Finding {
  const copy: Record<string, unknown> = { ...finding }
  for (const key of PANEL_ONLY) delete copy[key]
  return copy as unknown as Finding
}

/** The verifier could not disprove it; the cross-examination's stance and the finding's group do not matter. */
const isQuestion = (finding: PanelFinding): boolean => finding.verdict === 'unsure'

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

/** Every "this is the same problem as that" the cross-examiner gave, as pairs of finding ids. */
function samePairs(panel: PanelResult): SamePair[] {
  const pairs: SamePair[] = []
  for (const finding of [...panel.blocking, ...panel.nits, ...panel.dropped]) {
    const other = finding.examiner?.sameAs
    if (typeof other === 'string') pairs.push([finding.id, other])
  }
  return pairs
}

/**
 * `foldDuplicates` (on unless a caller says otherwise) posts findings the examiner linked as one problem, inside
 * one group, as one entry: only the lists in `findings` get shorter. Every count in `verdict` is taken from all of
 * them either way.
 */
export function panelVerdict(
  panel: PanelResult,
  options: { foldDuplicates?: boolean } = {},
): PanelVerdict {
  if (inconsistencies(panel).length > 0) return { ok: false }
  const blocking = cleaned(panel.blocking)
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
  const all: PublishFindings = { blocking, questions, dropped, nits }
  const folded =
    options.foldDuplicates === false ? null : foldDuplicates(all, panel.groups, samePairs(panel))
  return {
    ok: true,
    findings:
      folded === null
        ? all
        : Object.keys(folded.folded).length === 0
          ? folded.lists
          : { ...folded.lists, folded: folded.folded },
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
      refutedTrace: panel.dropped.filter(
        (finding) =>
          !isQuestion(finding) && finding.lens === 'trace' && finding.verdict === 'refuted',
      ).length,
      questions: questions.length,
      nits: nits.length,
      lowered: panel.nits.filter((finding) => finding.lowered).length,
      notOpened: notOpenedOf(panel),
      unreadFiles: panel.coverage.required.filter((file) => !file.covered).length,
      deletionsUnsearched:
        panel.coverage.required.length === 0 &&
        panel.coverage.notOpened.some((file) => file.reason === 'deleted') &&
        panel.coverage.grepCalls === 0 &&
        panel.coverage.globCalls === 0,
      riskFiles: panel.riskFiles.map((file) => file.path),
      lensesRan: panel.lenses.filter((lens) => lens.ran).map((lens) => lens.lens),
      redactions: secrets + homePaths,
      redactionKinds: panel.signals.redactionKinds,
      tooBig: false,
    },
  }
}
