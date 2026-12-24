// A big review keeps each finder pass it finished, so that a review stopped by a new commit, a usage limit or a
// restart does not pay for that pass again. What is kept is the parsed answer and which files were opened, never
// the prompt or the diff. This module decides what is kept and when it may be used; the table is in the store.
//
//   pass finished, answer read ─► save(pull, hash of everything that was sent)
//   next review, same pass     ─► hash equal? younger than two days? no opened file differs since its commit?
//                                   yes ─► the kept answer goes through the same parser as a fresh one, free
//                                   no  ─► the pass runs
//
// Never kept: the pass across the parts, the follow-up check, the cross-examination, the verifier, the
// tie-break, the top-up and the second reading before an approval. They run on the newest commit.

import { INERT_PREFIX, foldName, isInstructionName } from './sanitize.js'
import { parseDiagnosis } from './bigPlan.js'
import type { PassName } from './budget.js'
import { placeInRoot } from './coverage.js'
import type { ParsedDiff } from './diffParse.js'
import { NO_SIGNALS, addSignals } from './findings.js'
import type { Finding, TextSignals, ValidatedFindings } from './findings.js'
import { isRecord } from './jsonShape.js'
import { stripHidden } from './markup.js'
import { parseFindings } from './passOutput.js'
import { redactHomePaths, redactSecrets } from './redact.js'
import type { ToolCall } from './streamRun.js'

/** The passes of a big review whose answer is kept. */
export const KEPT_PASSES: ReadonlySet<PassName> = new Set<PassName>([
  'diagnosis',
  'trace',
  'correctness',
  'intent',
  'security',
  'scrutiny',
  'lighter',
  'skimmed',
])

/** A kept pass older than this is not used and the retention sweep removes it. */
export const KEPT_PASS_MS = 2 * 86_400_000
/**
 * The most rows one pull request may hold: a very large one is some ten groups of code with up to five passes
 * each, plus the tests, the diagnosis and a few rows of an earlier commit.
 */
export const KEPT_PASSES_PER_PULL = 100
/** The most rows in all, so a few large pull requests stopped at once cannot grow the file without bound. */
export const KEPT_PASSES_IN_ALL = 400
/** A pass whose kept text would be longer than this is not kept: it bounds the rows' size too. */
export const KEPT_BODY_CHARS = 500_000

export type KeptPassRow = {
  hash: string
  pass: string
  commit: string
  costUsd: number
  body: string
  createdAt: number
}

/** What a review is given to keep its passes with, already bound to its pull request. */
export type KeptPassSettings = {
  /** The kept row with this hash, or null. May throw: that is no row. */
  find(hash: string): KeptPassRow | null
  /** Keeps a row. May throw: the pass is then not kept. */
  save(row: KeptPassRow): void
  /** PRowlet's version, part of every hash. */
  version: string
  now(): number
}

/** Everything a pass is sent that decides what it answers. */
export type PassAsk = {
  pass: PassName
  prompt: string
  model: string | null
  effort: string
  tools: readonly string[]
}

/** A pass taken from an earlier review. */
export type TakenPass = {
  /** The answer as text, for the same parser a fresh answer goes through. */
  text: string
  toolCalls: ToolCall[]
  /** Puts back what the cleaner removed when the answer was first read. */
  restore(answer: ValidatedFindings): ValidatedFindings
}

export type PassKeeper = {
  take(ask: PassAsk): Promise<TakenPass | null>
  /** Keeps a finished pass whose answer was read; does nothing when it may not be kept. */
  save(
    ask: PassAsk,
    content: ValidatedFindings | { diagnosis: string },
    run: { toolCalls: readonly ToolCall[]; forbiddenRefused: number; costUsd: number },
  ): void
}

type KeptFinding = {
  id: string
  severity: string
  category: string
  path: string
  line?: number
  endLine?: number
  title: string
  body: string
  evidence?: string
  suggestion?: string
  diagram?: string
  claim?: true
  note?: string
  signals: TextSignals
}

type KeptRead = {
  tool: string
  /** A Read's path inside the checkout; null for a call that names none or is not a Read. */
  path: string | null
  offset: number | null
  limit: number | null
  ok: boolean | null
  invalidWindow?: true
  lookup?: true
}

type KeptBody = { reads: KeptRead[] } & ({ findings: KeptFinding[] } | { diagnosis: string })

/** Whether redaction would change a string: such a pass is not kept, rather than kept altered. */
const holdsSecret = (text: string): boolean =>
  redactHomePaths(redactSecrets(stripHidden(text).text).text).text !== text

function keptFinding(finding: Finding): KeptFinding {
  const { id, severity, category, path, line, endLine, title, body, signals } = finding
  return {
    id,
    severity,
    category,
    path,
    ...(line === null ? {} : { line }),
    ...(endLine === null ? {} : { endLine }),
    title,
    body,
    ...(finding.evidence === null ? {} : { evidence: finding.evidence }),
    ...(finding.suggestion === null ? {} : { suggestion: finding.suggestion }),
    ...(finding.diagram ? { diagram: finding.diagram } : {}),
    ...(finding.claim === true ? { claim: true as const } : {}),
    ...(finding.note === undefined ? {} : { note: finding.note }),
    signals,
  }
}

/** The tool calls as they are kept, or null when one of them makes the pass one that must not be kept. */
function keptReads(calls: readonly ToolCall[], roots: readonly string[]): KeptRead[] | null {
  const reads: KeptRead[] = []
  for (const call of calls) {
    if (call.forbidden === true || call.pathTooLong === true) return null
    let path: string | null = null
    if (call.tool === 'Read' && call.path !== null) {
      const placed = placeInRoot(call.path, roots)
      if (placed.at !== 'inside') return null
      path = call.path.endsWith('/') ? `${placed.rel}/` : placed.rel
      if (holdsSecret(path)) return null
    }
    reads.push({
      tool: call.tool,
      path,
      offset: call.offset,
      limit: call.limit,
      ok: call.ok,
      ...(call.invalidWindow === true ? { invalidWindow: true as const } : {}),
      ...(call.lookup === true ? { lookup: true as const } : {}),
    })
  }
  return reads
}

const isCount = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)

const isKeptRead = (value: unknown): value is KeptRead =>
  isRecord(value) &&
  typeof value['tool'] === 'string' &&
  (value['path'] === null || typeof value['path'] === 'string') &&
  isCount(value['offset']) &&
  isCount(value['limit']) &&
  (value['ok'] === null || typeof value['ok'] === 'boolean')

function isSignals(value: unknown): value is TextSignals {
  if (!isRecord(value) || !isRecord(value['redactionKinds'])) return false
  return Object.entries(NO_SIGNALS).every(
    ([key, start]) => typeof start !== 'number' || typeof value[key] === 'number',
  )
}

/** The row's text, or null when it is not one this version wrote. */
function readBody(text: string): KeptBody | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(value) || !Array.isArray(value['reads']) || !value['reads'].every(isKeptRead)) {
    return null
  }
  const { findings, diagnosis } = value
  if (typeof diagnosis === 'string') return value as KeptBody
  if (!Array.isArray(findings)) return null
  return findings.every((one) => isRecord(one) && isSignals(one['signals']))
    ? (value as KeptBody)
    : null
}

const answerText = (findings: readonly KeptFinding[]): string =>
  JSON.stringify({ findings: findings.map(({ signals: _, ...finding }) => finding) })

/**
 * Whether a file a pass opened is one of `changed`. A file renamed out of the way in the checkout (an
 * instruction file) cannot be traced back to its name in git, so any change to such a name counts.
 */
export function openedDiffers(opened: readonly string[], changed: readonly string[]): boolean {
  const folded = changed.map(foldName)
  const instructions = changed.some((path) => path.split('/').some(isInstructionName))
  return opened.some((path) => {
    const own = foldName(path).replace(/\/+$/, '')
    if (instructions && path.split('/').some((part) => part.startsWith(INERT_PREFIX))) return true
    return folded.some((other) => other === own || other.startsWith(`${own}/`))
  })
}

export type PassKeeperInput = {
  settings: KeptPassSettings
  hash(text: string): string
  commit: string
  /** The paths git lists as changed between an earlier commit and `commit`; null when it cannot say. */
  changedSince?: ((from: string) => Promise<readonly string[] | null>) | undefined
  /** Every spelling of the checkout. */
  roots: readonly string[]
  diff: ParsedDiff
  inCommit: ReadonlySet<string>
}

export function createPassKeeper(input: PassKeeperInput): PassKeeper {
  const { settings, commit } = input
  const since = new Map<string, Promise<readonly string[] | null>>()
  const changedFrom = (from: string): Promise<readonly string[] | null> => {
    let known = since.get(from)
    if (known === undefined) {
      known = (input.changedSince?.(from) ?? Promise.resolve(null)).catch(() => null)
      since.set(from, known)
    }
    return known
  }
  const hashOf = (ask: PassAsk): string =>
    input.hash(
      JSON.stringify([ask.pass, ask.prompt, ask.model, ask.effort, ask.tools, settings.version]),
    )

  return {
    async take(ask) {
      if (!KEPT_PASSES.has(ask.pass)) return null
      let row: KeptPassRow | null
      try {
        row = settings.find(hashOf(ask))
      } catch {
        return null
      }
      if (row === null || settings.now() - row.createdAt >= KEPT_PASS_MS) return null
      const body = readBody(row.body)
      if (body === null) return null
      const opened = body.reads.flatMap((read) => (read.path === null ? [] : [read.path]))
      if (row.commit !== commit && opened.length > 0) {
        const changed = await changedFrom(row.commit)
        if (changed === null || openedDiffers(opened, changed)) return null
      }
      const toolCalls: ToolCall[] = body.reads.map((read) => ({ ...read }))
      if ('diagnosis' in body) {
        if (ask.pass !== 'diagnosis' || parseDiagnosis(body.diagnosis) === null) return null
        return { text: body.diagnosis, toolCalls, restore: (answer) => answer }
      }
      if (ask.pass === 'diagnosis') return null
      const text = answerText(body.findings)
      // A row the parser no longer takes is no row, so the pass runs again.
      const source = { pass: 'reviewer' as const, lens: ask.pass }
      if (!parseFindings(text, input.diff, source, input.inCommit).ok) return null
      return {
        text,
        toolCalls,
        restore(answer) {
          let signals = NO_SIGNALS
          const findings = answer.findings.map((finding, i) => {
            const kept = body.findings[i]?.signals ?? finding.signals
            signals = addSignals(signals, kept)
            return { ...finding, signals: kept }
          })
          return { findings, signals }
        },
      }
    },

    save(ask, content, run) {
      // A pass that tried something its sandbox refused is paid for again, so that the refusal is seen again.
      if (!KEPT_PASSES.has(ask.pass) || run.forbiddenRefused > 0) return
      const reads = keptReads(run.toolCalls, input.roots)
      if (reads === null) return
      let body: KeptBody
      if ('diagnosis' in content) {
        if (holdsSecret(content.diagnosis)) return
        body = { reads, diagnosis: content.diagnosis }
      } else {
        const findings = content.findings.map(keptFinding)
        const texts = findings.flatMap((f) => [
          f.path,
          f.title,
          f.body,
          f.evidence ?? '',
          f.suggestion ?? '',
          f.diagram ?? '',
          f.note ?? '',
        ])
        if (texts.some(holdsSecret)) return
        body = { reads, findings }
      }
      const text = JSON.stringify(body)
      if (text.length > KEPT_BODY_CHARS) return
      try {
        settings.save({
          hash: hashOf(ask),
          pass: ask.pass,
          commit,
          costUsd: run.costUsd,
          body: text,
          createdAt: settings.now(),
        })
      } catch {
        // keeping is a saving, never a reason for a review to fail
      }
    },
  }
}
