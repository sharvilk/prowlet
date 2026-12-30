// A big review keeps each finder pass it finished, so that a review stopped by a new commit, a usage limit or a
// restart does not pay for that pass again. What is kept is the parsed answer and which files were opened, never
// the prompt or the diff. This module decides what is kept and when it may be used; the table is in the store.
//
//   pass finished, answer read ─► save(pull, hash of the pass's prompt and settings)
//   next review, same pass     ─► hash equal? younger than two days? no opened or searched file differs since its
//                                 commit? yes ─► the kept answer goes through the same parser as a fresh one, free
//                                         no  ─► the pass runs
//
// What a kept answer did not look at is looked at again: a trace taken from an earlier commit is not the reading an
// approval rests on, so its part is traced again before one; the diagnosis is asked about tests, documents and data
// added since the kept plan was made, and about those whose size changed (bigReview.ts); and where the repository
// approves, a pass that searched the whole checkout runs again once any file changed (below), since such a search may
// answer differently now and nothing later asks the same.
//
// Known limit: a correctness pass that learned something by such a search is taken after a new commit. The trace of its
// part, run again on the new commit before an approval, is what asks the same question there.
//
// The hash leaves out what every commit changes and no answer rests on (see `PassAsk.same`), so that a new commit
// costs the parts it changed. The diagnosis's plan is kept under no prompt at all and taken while it still serves
// the files (`planFrom` in bigPlan.ts).
//
// Never kept: the pass across the parts, the follow-up check, the cross-examination, the verifier, the
// tie-break, the top-up and the second reading before an approval. They run on the newest commit.

import { INERT_PREFIX, foldName, isInstructionName } from './sanitize.js'
import type { PassName } from './budget.js'
import { placeInRoot } from './coverage.js'
import type { ParsedDiff } from './diffParse.js'
import { NO_SIGNALS, addSignals } from './findings.js'
import type { Finding, TextSignals, ValidatedFindings } from './findings.js'
import { isRecord } from './jsonShape.js'
import { stripHidden } from './markup.js'
import { parseFindings } from './passOutput.js'
import { redactHomeShapes, redactSecrets } from './redact.js'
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
 * The most rows one pull request may hold: 25 parts of five passes and the diagnosis. The rows least recently
 * used go first, so those of an earlier commit make room for the ones a review takes and saves.
 */
export const KEPT_PASSES_PER_PULL = 25 * 5 + 1
/** The most rows in all: three pull requests of the largest size. */
export const KEPT_PASSES_IN_ALL = 400
/** The most characters all the kept text may hold, so that rows near their longest cannot fill the disk. */
export const KEPT_CHARS_IN_ALL = 50_000_000
/** A pass whose kept text would be longer than this is not kept: it bounds the rows' size too. */
export const KEPT_BODY_CHARS = 500_000

export type KeptPassRow = {
  hash: string
  pass: string
  commit: string
  body: string
  /** What its age is counted from. */
  createdAt: number
  /** When it was last saved or taken: the rows longest unused are removed first. */
  usedAt: number
}

/** What a review is given to keep its passes with, already bound to its pull request. */
export type KeptPassSettings = {
  /** The kept row with this hash, or null. May throw: that is no row. */
  find(hash: string): KeptPassRow | null
  /** Keeps a row. May throw: the pass is then not kept. */
  save(row: KeptPassRow): void
  /** PRowlet's version, part of every hash. */
  version: string
  /** The base branch the review reads against, part of every hash: another base is another diff. */
  base: string
  now(): number
}

/** What makes a pass the same as one an earlier review ran. */
export type PassAsk = {
  pass: PassName
  /**
   * The pass's prompt without what every commit changes and the answer does not rest on: the map of the other
   * parts and, for the trace, the commit messages. Empty for the diagnosis, whose kept plan outlives a commit.
   */
  same: string
  model: string | null
  effort: string
  tools: readonly string[]
  /** The diagnosis only: whether the kept plan still serves these files. */
  usable?: (plan: string) => boolean
}

/** A pass taken from an earlier review. */
export type TakenPass = {
  /** The answer as text, for the same parser a fresh answer goes through. */
  text: string
  toolCalls: ToolCall[]
  /** It ran on a commit other than the one under review. */
  earlier: boolean
  createdAt: number
  /** Puts back what the cleaner removed when the answer was first read. */
  restore(answer: ValidatedFindings): ValidatedFindings
}

export type PassKeeper = {
  take(ask: PassAsk): Promise<TakenPass | null>
  /**
   * Keeps a finished pass whose answer was read; does nothing when it may not be kept. `since` is the age the row
   * keeps when it carries on an earlier one.
   */
  save(
    ask: PassAsk,
    content: ValidatedFindings | { diagnosis: string },
    run: { toolCalls: readonly ToolCall[]; forbiddenRefused: number },
    since?: number,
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
  fix?: string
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
  /** The folder or file a Grep or Glob was pointed at; absent for a search of the whole checkout. */
  searched?: string
  invalidWindow?: true
  shown?: number
  noLines?: true
  lookup?: true
}

type KeptBody = { reads: KeptRead[] } & ({ findings: KeptFinding[] } | { diagnosis: string })

/** Whether redaction would change a string: such a pass is not kept, rather than kept altered. */
const holdsSecret = (text: string): boolean =>
  redactHomeShapes(redactSecrets(stripHidden(text).text).text).text !== text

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
    ...(finding.fix === undefined ? {} : { fix: finding.fix }),
    ...(finding.diagram ? { diagram: finding.diagram } : {}),
    ...(finding.claim === true ? { claim: true as const } : {}),
    ...(finding.note === undefined ? {} : { note: finding.note }),
    signals,
  }
}

/**
 * What a Grep or Glob was pointed at: its path, and for a Glob also the folders its pattern names before the first
 * wildcard. Null for a search of the whole checkout.
 */
function searchedPlace(call: ToolCall): string | null {
  if (call.tool !== 'Glob' || call.pattern === undefined) return call.path
  const parts = call.pattern.split('/')
  const wild = parts.findIndex((part) => /[*?[{]/.test(part))
  const named = (wild === -1 ? parts : parts.slice(0, wild)).join('/')
  if (named === '') return call.path
  if (named.startsWith('/') || call.path === null) return named
  return `${call.path.replace(/\/$/, '')}/${named}`
}

/** The tool calls as they are kept, or null when one of them makes the pass one that must not be kept. */
function keptReads(calls: readonly ToolCall[], roots: readonly string[]): KeptRead[] | null {
  const reads: KeptRead[] = []
  for (const call of calls) {
    // a pattern too long to record may have named anything
    if (call.forbidden === true || call.pathTooLong === true || call.patternTooLong === true) {
      return null
    }
    // a call to no tool read nothing
    if (call.slip === true) continue
    let path: string | null = null
    if (call.tool === 'Read' && call.path !== null) {
      const placed = placeInRoot(call.path, roots)
      if (placed.at !== 'inside') return null
      path = call.path.endsWith('/') ? `${placed.rel}/` : placed.rel
      if (holdsSecret(path)) return null
    }
    let searched: string | null = null
    const place = call.tool === 'Grep' || call.tool === 'Glob' ? searchedPlace(call) : null
    if (place !== null) {
      const placed = placeInRoot(place, roots)
      if (placed.at === 'outside') return null
      if (placed.at === 'inside') searched = placed.rel
      if (searched !== null && holdsSecret(searched)) return null
    }
    reads.push({
      ...(searched === null ? {} : { searched }),
      tool: call.tool,
      path,
      offset: call.offset,
      limit: call.limit,
      ok: call.ok,
      ...(call.invalidWindow === true ? { invalidWindow: true as const } : {}),
      ...(call.shown === undefined ? {} : { shown: call.shown }),
      ...(call.noLines === true ? { noLines: true as const } : {}),
      ...(call.lookup === true ? { lookup: true as const } : {}),
    })
  }
  return reads
}

/** A Grep or Glob that had no place: it looked through the whole checkout. */
const searchedAll = (read: KeptRead): boolean =>
  (read.tool === 'Grep' || read.tool === 'Glob') && read.searched === undefined

const isCount = (value: unknown): value is number | null =>
  value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)

const isKeptRead = (value: unknown): value is KeptRead =>
  isRecord(value) &&
  typeof value['tool'] === 'string' &&
  (value['path'] === null || typeof value['path'] === 'string') &&
  isCount(value['offset']) &&
  isCount(value['limit']) &&
  (value['searched'] === undefined || typeof value['searched'] === 'string') &&
  (value['shown'] === undefined || (value['shown'] !== null && isCount(value['shown']))) &&
  (value['noLines'] === undefined || value['noLines'] === true) &&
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
  /** The repository approves and posts, so this review could end as an approval once the owner's switch is on. */
  approving: boolean
}

/** The passes whose question is asked again on the newest commit before an approval, or that find nothing themselves. */
const ASKED_AGAIN: ReadonlySet<PassName> = new Set<PassName>(['trace', 'correctness', 'diagnosis'])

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
      JSON.stringify([
        ask.pass,
        ask.same,
        ask.model,
        ask.effort,
        ask.tools,
        settings.version,
        settings.base,
      ]),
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
      const opened = body.reads.flatMap((read) => {
        const at = read.path ?? read.searched
        return at === undefined ? [] : [at]
      })
      // Any file at all may be what such a search would show differently: a merge of the base can remove a check.
      const all = input.approving && !ASKED_AGAIN.has(ask.pass) && body.reads.some(searchedAll)
      if (row.commit !== commit && (all || opened.length > 0)) {
        const changed = await changedFrom(row.commit)
        if (changed === null) return null
        if (all ? changed.length > 0 : openedDiffers(opened, changed)) return null
      }
      const toolCalls: ToolCall[] = body.reads.map(({ searched: _, ...read }) => read)
      const from = { toolCalls, earlier: row.commit !== commit, createdAt: row.createdAt }
      if ('diagnosis' in body) {
        if (ask.pass !== 'diagnosis' || ask.usable?.(body.diagnosis) !== true) return null
        return { ...from, text: body.diagnosis, restore: (answer) => answer }
      }
      if (ask.pass === 'diagnosis') return null
      const text = answerText(body.findings)
      // A row the parser no longer takes is no row, so the pass runs again.
      const source = { pass: 'reviewer' as const, lens: ask.pass }
      if (!parseFindings(text, input.diff, source, input.inCommit).ok) return null
      return {
        ...from,
        text,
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

    save(ask, content, run, since) {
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
          f.fix ?? '',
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
          body: text,
          createdAt: since ?? settings.now(),
          usedAt: settings.now(),
        })
      } catch {
        // keeping is a saving, never a reason for a review to fail
      }
    },
  }
}
