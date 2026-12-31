// A finished panel result for the tests of the steps after the panel: built the way the panel builds
// one (through `makePanelResult`, so the gate is the real chair's), from findings and a few switches.
// By default every changed file of the diff was read in full, so a result with no findings is a PASS.

import { computeCoverage } from '../src/core/coverage.js'
import type { Coverage } from '../src/core/coverage.js'
import { parseDiff } from '../src/core/diffParse.js'
import { NO_SIGNALS, isAboveNit } from '../src/core/findings.js'
import type { Finding, Severity, TextSignals } from '../src/core/findings.js'
import type { PanelReviewResult } from '../src/core/panel.js'
import { makePanelResult } from '../src/core/panelResult.js'
import type {
  EarlierOutcome,
  LensName,
  LensRecord,
  PanelFinding,
  PanelResult,
  PassRecord,
} from '../src/core/panelResult.js'
import type { RiskFile } from '../src/core/fileKinds.js'
import { SMALL_DIFF } from './findingFixtures.js'

export const HEAD_SHA = 'c'.repeat(40)

export type PanelRun = { panel: PanelResult; diff: string }

export type PanelRunSpec = {
  /** Findings that stand; one above a nit blocks, a nit is a nit. One whose `source.lens` is `intent` or `security` came from that lens. */
  kept?: Finding[]
  /** Findings the verifier corrected from above a nit to a nit: listed with the nits, marked lowered. */
  lowered?: Finding[]
  /** Findings above a nit the verifier refuted. */
  dropped?: Finding[]
  /** Findings above a nit the examiner disputed and the verifier was unsure about: posted as questions. */
  disputed?: Finding[]
  /** Findings above a nit the examiner agreed with and the verifier was unsure about: posted as questions. */
  agreed?: Finding[]
  /** Findings above a nit the examiner never examined and the verifier was unsure about: posted as questions. */
  unexamined?: Finding[]
  /** Findings above a nit the trace pass reported and the verifier refuted. */
  refutedTrace?: Finding[]
  /** Findings above a nit the examiner agreed with and the verifier refuted: never posted. */
  refutedAgreed?: Finding[]
  /** Findings above a nit the examiner disputed and the verifier refuted: never posted. */
  refutedDisputed?: Finding[]
  signals?: TextSignals
  diff?: string
  forbiddenRefused?: number
  head?: string
  /** Changed files that were read; every changed file when left out. */
  read?: readonly string[]
  lenses?: readonly LensName[]
  riskFiles?: RiskFile[]
  /** Replaces the coverage the diff and the reads give. */
  coverage?: Coverage
  fileListMismatch?: boolean
  /** How the follow-up check settled the earlier findings; the findings that stayed open are given in `kept` and the questions in `unexamined`. */
  earlier?: EarlierOutcome
  /** Findings of this review the owner had dismissed: set aside, in none of the lists, each with the time it was dismissed. */
  dismissed?: { finding: Finding; at: number; lens?: LensName }[]
  /** Findings of this review an owner's note set aside: in none of the lists, each with the id of the note. */
  noteAside?: {
    finding: Finding
    noteId: string
    held?: 'blocking' | 'dropped' | 'nit'
    carried?: boolean
    lens?: LensName
  }[]
  /** Findings of this review the owner dismissed earlier that the dismissal no longer reaches; also give them in `kept`. */
  raised?: {
    finding: Finding
    at: number
    why: 'severity' | 'security'
    was: Severity
    lens?: LensName
  }[]
}

const MUST = { must: true, why: '' } as const

const asPanelFinding = (
  f: Finding,
  verdict: PanelFinding['verdict'],
  lens: LensName,
  stance: 'agree' | 'dispute' | null = null,
): PanelFinding => ({
  // a real verifier answers for what it confirms above a minor; a fixture that means "no answer" removes it afterwards
  ...(verdict === 'confirmed' && (f.severity === 'major' || f.severity === 'blocker')
    ? { mustFix: MUST, confirmedTwice: true as const }
    : {}),
  ...f,
  lens,
  group: null,
  lensSeverity: f.severity,
  examiner: stance === null ? null : { stance, severity: f.severity, reason: '', sameAs: null },
  verdict,
  verifierReason: '',
  split: false,
  lowered: false,
  tiebreak: null,
})

export function panelRun(spec: PanelRunSpec = {}): PanelRun {
  const diff = spec.diff ?? SMALL_DIFF
  const parsed = parseDiff(diff)
  const changed = parsed.files.map((file) => file.path)
  const root = '/r'
  const reads = spec.read ?? changed
  const coverage =
    spec.coverage ??
    computeCoverage({
      changedPaths: changed,
      diff: parsed,
      toolCalls: reads.map((path) => ({
        tool: 'Read',
        path: `${root}/${path}`,
        offset: null,
        limit: null,
        ok: true,
      })),
      root,
      regularFiles: new Set(changed),
    })
  const lensNames = spec.lenses ?? ['correctness', 'intent']
  const lenses: LensRecord[] = (['correctness', 'intent', 'scrutiny'] as const).map((lens) =>
    lensNames.includes(lens)
      ? { lens, ran: true, findings: 0, costUsd: 0.1, readCalls: reads.length }
      : { lens, ran: false, why: 'no risk files' },
  )
  // the panel notes the follow-up check that answered the earlier findings, and the head-move pass reads it
  const asked = spec.earlier?.entries.length ?? 0
  if (asked > 0) {
    lenses.push({ lens: 'followup', ran: true, findings: asked, costUsd: 0.1, readCalls: 1 })
  }
  const kept = spec.kept ?? []
  const passRecords: PassRecord[] = lensNames.map((pass) => ({
    pass,
    costUsd: 0.1,
    readCalls: reads.length,
    forbiddenRefused: 0,
    outsideRefused: 0,
  }))
  const panel = makePanelResult({
    diffTruncated: false,
    fileListMismatch: spec.fileListMismatch ?? false,
    changedFiles: changed.length,
    head: spec.head ?? HEAD_SHA,
    blocking: kept
      .filter((f) => isAboveNit(f.severity))
      .map((f) =>
        asPanelFinding(
          f,
          'confirmed',
          f.source.lens === 'intent' || f.source.lens === 'security'
            ? f.source.lens
            : 'correctness',
        ),
      ),
    nits: [
      ...kept
        .filter((f) => !isAboveNit(f.severity))
        .map((f) => asPanelFinding(f, 'unverified', 'correctness')),
      ...(spec.lowered ?? []).map((f) => ({
        ...asPanelFinding({ ...f, severity: 'nit' }, 'confirmed', 'correctness'),
        lensSeverity: f.severity,
        lowered: true,
      })),
    ],
    dropped: [
      ...(spec.dropped ?? []).map((f) => asPanelFinding(f, 'refuted', 'correctness')),
      ...(spec.disputed ?? []).map((f) => asPanelFinding(f, 'unsure', 'correctness', 'dispute')),
      ...(spec.agreed ?? []).map((f) => asPanelFinding(f, 'unsure', 'correctness', 'agree')),
      ...(spec.unexamined ?? []).map((f) => asPanelFinding(f, 'unsure', 'correctness')),
      ...(spec.refutedTrace ?? []).map((f) => asPanelFinding(f, 'refuted', 'trace')),
      ...(spec.refutedAgreed ?? []).map((f) =>
        asPanelFinding(f, 'refuted', 'correctness', 'agree'),
      ),
      ...(spec.refutedDisputed ?? []).map((f) =>
        asPanelFinding(f, 'refuted', 'correctness', 'dispute'),
      ),
    ].filter((f) => isAboveNit(f.severity)),
    groups: [],
    coverage,
    riskFiles: spec.riskFiles ?? [],
    lenses,
    unsureOnSerious: 0,
    verifierUnread: 0,
    forbiddenRefused: spec.forbiddenRefused ?? 0,
    passRecords,
    passes: passRecords.length,
    costUsd: 0.2,
    signals: spec.signals ?? NO_SIGNALS,
    ...(spec.earlier === undefined ? {} : { earlier: spec.earlier }),
    ...(spec.dismissed === undefined
      ? {}
      : {
          dismissed: spec.dismissed.map((d) => ({
            finding: asPanelFinding(d.finding, 'confirmed', d.lens ?? 'correctness'),
            held: 'blocking' as const,
            at: d.at,
          })),
        }),
    ...(spec.noteAside === undefined
      ? {}
      : {
          noteAside: spec.noteAside.map((d) => ({
            finding: asPanelFinding(d.finding, 'confirmed', d.lens ?? 'correctness'),
            held: d.held ?? ('blocking' as const),
            noteId: d.noteId,
            carried: d.carried ?? false,
          })),
        }),
    ...(spec.raised === undefined
      ? {}
      : {
          dismissedRaised: spec.raised.map((d) => ({
            finding: asPanelFinding(d.finding, 'confirmed', d.lens ?? 'correctness'),
            at: d.at,
            why: d.why,
            was: d.was,
          })),
        }),
  })
  return { panel, diff }
}

/** What the panel port returns for a finished review. */
export const panelReview = (spec: PanelRunSpec = {}): PanelReviewResult => {
  const { panel, diff } = panelRun(spec)
  return { ok: true, panel, diff }
}

/** The result as the panel returns it for a job: the panel always reads the commit it was asked for. */
export const atHead = (head: string, result: PanelReviewResult): PanelReviewResult =>
  result.ok ? { ...result, panel: { ...result.panel, head } } : result
