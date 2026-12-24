// What PRowlet keeps of a finished review: one record per reviewed job, built from the panel's result and what the
// publish step did, for answering questions about the review later.
//
//   PanelResult ──┐
//   PublishStep ──┼─► buildReviewRecord ─► NewReviewRecord ─► store.saveReviewRecord
//   usage totals ─┘
//
// Every text goes through the cleaners again here (hidden characters, then secrets, then home paths), whatever
// cleaning it had before, so nothing raw can reach the database. A record is a note about the review: building or
// saving one never changes what the review decided or did.

import { stripHidden } from './markup.js'
import type { NewNotification } from './notifications.js'
import { redactHomePaths, redactSecrets } from './redact.js'
import type { PanelFinding, PanelResult } from './panelResult.js'
import type { ScanStops } from './pretrust.js'
import type { RunUsage } from './usage.js'
import { sumUsage } from './usage.js'
import type {
  KeptBig,
  KeptCoverage,
  KeptFinding,
  KeptLens,
  NewOutcome,
  NewReviewRecord,
  PostedKind,
} from './watch-ports.js'
import type { ReviewJob } from './watch-types.js'

/** Text as it may be stored: invisible characters removed, then secrets, then paths into a home folder. */
export function cleanForRecord(text: string): string {
  return redactHomePaths(redactSecrets(stripHidden(text).text).text).text
}

function keptFinding(
  finding: PanelFinding,
  kept: boolean,
  dismissed = false,
  noteAside?: string,
): KeptFinding {
  return {
    id: cleanForRecord(finding.id),
    severity: finding.severity,
    category: finding.category,
    file: cleanForRecord(finding.path),
    line: finding.line,
    endLine: finding.endLine,
    text: cleanForRecord(
      `${finding.title}\n${finding.body}${finding.diagram == null ? '' : `\n${finding.diagram}`}`,
    ),
    ...(finding.diagram == null ? {} : { diagram: cleanForRecord(finding.diagram) }),
    kept,
    ...(dismissed ? { dismissed: true as const } : {}),
    ...(noteAside === undefined ? {} : { noteAside }),
    lens: finding.lens,
    verdict: finding.verdict,
    ...(finding.claim === true ? { claim: true as const } : {}),
    ...(finding.severity === 'nit' ? { lowered: finding.lowered === true } : {}),
    ...(finding.group === null ? {} : { group: finding.group }),
    ...(finding.examiner?.sameAs == null
      ? {}
      : { sameAs: cleanForRecord(finding.examiner.sameAs) }),
    ...(finding.tiebreak === null
      ? {}
      : {
          tiebreak: {
            severity: finding.tiebreak.severity,
            reason: cleanForRecord(finding.tiebreak.reason),
          },
        }),
  }
}

function findingsOf(panel: PanelResult): KeptFinding[] {
  return [
    ...panel.blocking.map((f) => keptFinding(f, true)),
    ...panel.nits.map((f) => keptFinding(f, true)),
    ...panel.dropped.map((f) => keptFinding(f, false)),
    // A finding the owner dismissed is kept as it stood, so undoing the dismissal makes it hold again.
    ...(panel.dismissed ?? []).map((d) => keptFinding(d.finding, d.held !== 'dropped', true)),
    // A finding one of the owner's notes set aside is kept as it stood, marked with the note, so the next review keeps
    // it set aside while the note exists and holds it again once the note is gone.
    ...(panel.noteAside ?? []).map((d) =>
      keptFinding(d.finding, d.held !== 'dropped', false, d.noteId),
    ),
  ]
}

function textOf(findings: readonly KeptFinding[]): string {
  return findings
    .map((f) => {
      const where = f.line === null ? f.file : `${f.file}:${f.line}`
      const note = f.kept ? '' : ' (refuted by the verifier)'
      const settled =
        f.tiebreak === undefined
          ? ''
          : ` (the tie-break settled this issue as ${f.tiebreak.severity}: ${f.tiebreak.reason})`
      return `[${f.severity}] ${where}${note}${settled}\n${f.text}`
    })
    .join('\n\n')
}

/** How many note citations were refused, by reason; nothing when none were. */
function refusedCoverage(panel: PanelResult): { noteRefused?: Record<string, number> } {
  const refused = panel.noteRefused ?? []
  if (refused.length === 0) return {}
  const counts: Record<string, number> = {}
  for (const { reason } of refused) counts[reason] = (counts[reason] ?? 0) + 1
  return { noteRefused: counts }
}

/** The scan's stops as stored: each path cleaned like any stored text, the code point and line kept as numbers. */
function scanOf(scan: ScanStops | undefined): { scan?: ScanStops } {
  if (scan === undefined) return {}
  return {
    scan: {
      total: scan.total,
      signals: scan.signals.map((s) => ({
        source: s.source,
        code: s.code,
        ...(s.path === undefined ? {} : { path: cleanForRecord(s.path) }),
        ...(s.line === undefined ? {} : { line: s.line }),
        ...(s.cp === undefined ? {} : { cp: s.cp }),
      })),
    },
  }
}

/** The keys of the earlier findings this review's follow-up check answered fixed; nothing when none. */
function answeredFixedOf(panel: PanelResult): { answeredFixed?: string[] } {
  const keys = (panel.earlier?.entries ?? [])
    .filter((entry) => entry.status === 'fixed')
    .map((entry) => entry.key)
  return keys.length === 0 ? {} : { answeredFixed: keys }
}

/** The most paths of each list of a big review that are kept. */
export const BIG_PATHS_KEPT = 200

function bigOf(panel: PanelResult): { big?: KeptBig } {
  if (panel.big === undefined) return {}
  const kept = (paths: readonly string[]): string[] =>
    paths.slice(0, BIG_PATHS_KEPT).map(cleanForRecord)
  const { groups, notReached, skimmed, inPart, shape, byFolder } = panel.big
  return {
    big: {
      shape,
      byFolder,
      groups,
      inPart: kept(inPart),
      inPartCount: inPart.length,
      notReached: kept(notReached),
      notReachedCount: notReached.length,
      skimmed: kept(skimmed),
      skimmedCount: skimmed.length,
    },
  }
}

function coverageOf(
  panel: PanelResult,
  foldDuplicates: boolean | undefined,
  scan: ScanStops | undefined,
  handedOver: boolean,
): KeptCoverage {
  const { coverage } = panel
  const opened = new Set(panel.openedNotReviewed ?? [])
  const paths = (list: readonly string[]): string[] => [...new Set(list.map(cleanForRecord))]
  // A file of a large review is in one list: not reached, read in part, or one of the two below.
  const elsewhere = new Set([...(panel.big?.notReached ?? []), ...(panel.big?.inPart ?? [])])
  const own = (list: readonly string[]): string[] =>
    paths(list.filter((path) => !elsewhere.has(path)))
  return {
    verdictsKept: true,
    ...(handedOver ? { handedOver: true as const } : {}),
    ...answeredFixedOf(panel),
    ...(foldDuplicates === undefined ? {} : { foldDuplicates }),
    readInFull: own(coverage.filesCovered.filter((path) => !opened.has(path))),
    diffOnly: own([...coverage.filesPartial, ...coverage.filesNotRead, ...opened]),
    ...(opened.size === 0 ? {} : { openedOnly: paths([...opened]) }),
    deleted: paths(coverage.notOpened.filter((f) => f.reason === 'deleted').map((f) => f.path)),
    binary: paths(coverage.notOpened.filter((f) => f.reason === 'binary').map((f) => f.path)),
    ...(Object.keys(panel.signals.redactionKinds).length === 0
      ? {}
      : { redactionKinds: { ...panel.signals.redactionKinds } }),
    ...bigOf(panel),
    ...refusedCoverage(panel),
    ...scanOf(scan),
    ...(panel.repoMemory === undefined ? {} : { repoMemory: panel.repoMemory }),
  }
}

function lensesOf(panel: PanelResult): KeptLens[] {
  return panel.lenses.map((l) =>
    l.ran
      ? { lens: l.lens, ran: true, findings: l.findings, why: null }
      : { lens: l.lens, ran: false, findings: null, why: l.why },
  )
}

const KIND_OF_OUTCOME: Record<NewOutcome['kind'], PostedKind> = {
  approved: 'approval',
  posted: 'comment',
  draft: 'draft',
  needs_you: 'draft',
}

function postedKindOf(
  outcome: NewOutcome | undefined,
  wroteBody: boolean,
  requested: boolean,
): PostedKind {
  if (outcome === undefined) return wroteBody ? 'draft' : 'nothing'
  // A needs-you outcome carries a review id only when a private draft was left.
  if (outcome.kind === 'needs_you' && outcome.reviewId === null) return 'nothing'
  // A request for changes is a posted outcome of its own kind: the stored word says what was done on GitHub.
  if (requested && outcome.kind === 'posted') return 'changes_requested'
  return KIND_OF_OUTCOME[outcome.kind]
}

/** Whether the review ended with a needs-you notice: handed to the owner, on whatever ground, so nothing in it is evidence. */
function handedToOwner(step: BuildRecordInput['step']): boolean {
  return step.outcome === undefined
    ? step.notification?.kind === 'needs_you'
    : step.outcome.kind === 'needs_you'
}

export type BuildRecordInput = {
  job: ReviewJob
  panel: PanelResult
  /** The runs the review used, in order (`PanelReviewResult.passUsage`). */
  passUsage: readonly { usage: RunUsage }[]
  /** What the publish step did: its outcome row and the review body it wrote, if any. */
  step: {
    outcome?: NewOutcome
    draftText?: string
    scan?: ScanStops
    notification?: Pick<NewNotification, 'kind'>
    /** The review written was a request for changes. */
    requested?: true
  }
  /** The `fold_duplicates` setting the review was written up with; kept in the record. */
  foldDuplicates?: boolean
  now: number
}

export function buildReviewRecord(input: BuildRecordInput): NewReviewRecord {
  const { job, panel, step } = input
  const findings = findingsOf(panel)
  const totals = sumUsage(input.passUsage.map((p) => p.usage))
  return {
    jobId: job.jobId,
    repo: `${job.repo.owner}/${job.repo.name}`.toLowerCase(),
    number: job.number,
    headSha: job.headSha,
    baseSha: job.baseSha,
    gate: panel.gate,
    reasons: [...panel.reasons],
    findingsText: textOf(findings),
    findings,
    draftText: step.draftText === undefined ? null : cleanForRecord(step.draftText),
    coverage: coverageOf(panel, input.foldDuplicates, step.scan, handedToOwner(step)),
    lenses: lensesOf(panel),
    postedKind: postedKindOf(step.outcome, step.draftText !== undefined, step.requested === true),
    reviewId: step.outcome?.reviewId ?? null,
    model: totals.models.length === 0 ? null : totals.models.join(', '),
    costUsd: totals.costUsd,
    // A figure that some pass did not report is a partial sum, marked as `prowlet usage` marks it.
    costPartial:
      totals.costUsd !== null && (totals.unreportedPasses > 0 || totals.partialPasses > 0),
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cacheReadTokens: totals.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens,
    createdAt: input.now,
  }
}
