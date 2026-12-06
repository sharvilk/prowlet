// Reads the model's answer text for each pass. The reviewer pass answers with a JSON object holding
// a list of findings, checked by the findings validator; the disprove pass with a JSON object holding
// one verdict per finding. A verdict that is missing or "unsure" counts as refuted; an answer that is
// not the expected shape is a failure.

import type { ParsedDiff } from './diffParse.js'
import { fail } from './engineTypes.js'
import type { FindingVerdict, Result, Verdict } from './engineTypes.js'
import { NO_SIGNALS, addSignals, scrubText, validateFindings } from './findings.js'
import type { Finding, FindingSource, TextSignals, ValidatedFindings } from './findings.js'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The most failed `{` starts tried while looking for the answer, and the number of latest starts tried when that runs out. */
const MAX_FAILED_STARTS = 100

/**
 * The deepest JSON nesting (objects and arrays inside each other) a candidate may have; a real answer nests about 5
 * deep. Text nested deeper is never a candidate, on any path (the whole text, a fence, a span), so the answer does not
 * depend on how deep this Node version's stack is. It is measured with a loop, never by recursion.
 */
export const MAX_JSON_DEPTH = 64

/** A read that found no JSON answer, or more than one different one. */
export type Read = { ok: true; value: unknown } | { ok: false; ambiguous?: true }

/** What a caller accepts as its answer: the shape it can go on to check. */
export type Accepts = (value: unknown) => boolean

/** The fixed failure words for an answer that held more than one JSON answer; `who` is the caller's name for the answer. */
export function ambiguousDetail(who: string): string {
  return `the ${who} answer holds more than one JSON answer`
}

/** Whether the JSON text nests deeper than `MAX_JSON_DEPTH`. A string-aware loop: brackets inside strings do not count. */
function tooDeep(text: string): boolean {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i)
    if (inString) {
      if (char === '\\') i += 1
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
    } else if (char === '{' || char === '[') {
      depth += 1
      if (depth > MAX_JSON_DEPTH) return true
    } else if (char === '}' || char === ']') {
      depth -= 1
    }
  }
  return false
}

function parsed(text: string): Read {
  if (tooDeep(text)) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

/** The content of every closed fenced block (three backticks on a line of their own, with an optional language word). */
function fenceContents(text: string): string[] {
  const found: string[] = []
  let open: string[] | null = null
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (open === null) {
      if (/^```[a-zA-Z]*$/.test(trimmed)) open = []
    } else if (trimmed === '```') {
      found.push(open.join('\n'))
      open = null
    } else {
      open.push(line)
    }
  }
  return found
}

/** The index just after the bracket that closes the one at `start`, or -1 when it never closes. Quotes and escapes inside it are respected, so a brace in a JSON string does not count. */
function closingIndex(text: string, start: number): number {
  const closers: string[] = []
  let inString = false
  for (let i = start; i < text.length; i += 1) {
    const char = text.charAt(i)
    if (inString) {
      if (char === '\\') i += 1
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
    } else if (char === '{') {
      closers.push('}')
      if (closers.length > MAX_JSON_DEPTH) return -1
    } else if (char === '[') {
      closers.push(']')
      if (closers.length > MAX_JSON_DEPTH) return -1
    } else if (char === '}' || char === ']') {
      if (closers.pop() !== char) return -1
      if (closers.length === 0) return i + 1
    }
  }
  return -1
}

/**
 * The balanced top-level `{...}` spans of the text that parse. The `{` starts are tried left to right; a span that
 * parses is kept and the scan jumps past its end, so the braces inside an answer cost nothing. Only FAILED attempts (a
 * start whose span never closes or does not parse) are counted, at most `MAX_FAILED_STARTS`. When that budget runs out
 * before the end of the text, the latest `MAX_FAILED_STARTS` starts are tried as well (outside the spans already
 * kept), so a long brace-heavy preamble cannot hide an answer at the end. The result says whether the left-to-right
 * scan reached the end of the text (`complete`), which spans came from the from-the-end pass (`tail`), and whether any
 * start was tried by neither pass (`untried`: more starts remain after the point where the left-to-right scan stopped
 * than the from-the-end pass covers). When the scan was cut short, the caller fails closed unless the tail pass found
 * an answer AND no start was left untried, because a value found while a start was never looked at (a quoted empty
 * answer at the end, say) could hide the real answer in the stretch nobody read.
 */
function objectSpans(text: string): {
  found: unknown[]
  tail: unknown[]
  complete: boolean
  untried: boolean
} {
  const starts: number[] = []
  for (let i = 0; i < text.length; i += 1) if (text.charAt(i) === '{') starts.push(i)
  const found: unknown[] = []
  const kept: Array<[number, number]> = []
  let failed = 0
  let reachedEnd = true
  let skipTo = 0
  let breakIndex = starts.length
  for (const [index, start] of starts.entries()) {
    if (start < skipTo) continue
    if (failed >= MAX_FAILED_STARTS) {
      reachedEnd = false
      breakIndex = index
      break
    }
    const end = closingIndex(text, start)
    const span = end === -1 ? null : parsed(text.slice(start, end))
    if (span?.ok === true) {
      found.push(span.value)
      kept.push([start, end])
      skipTo = end
    } else {
      failed += 1
    }
  }
  if (reachedEnd) return { found, tail: [], complete: true, untried: false }
  const tail: unknown[] = []
  skipTo = 0
  for (const start of starts.slice(-MAX_FAILED_STARTS)) {
    if (start < skipTo || kept.some(([from, to]) => start >= from && start < to)) continue
    const end = closingIndex(text, start)
    if (end === -1) continue
    const span = parsed(text.slice(start, end))
    if (span.ok) {
      tail.push(span.value)
      skipTo = end
    }
  }
  return { found, tail, complete: false, untried: starts.length - MAX_FAILED_STARTS > breakIndex }
}

/** The value with object keys sorted, recursively, as JSON text: the same answer with keys in another order is the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * The JSON value in an answer. The whole text is tried first, then the whole text as one Markdown code fence; both
 * are returned as they are. Otherwise every candidate is collected, each closed fenced block and each balanced
 * top-level `{...}` span (string-aware; see `objectSpans` for the scan budget), and kept when it parses and `accepts` it (any
 * value when no `accepts` is given). Three things fail closed as not JSON: (1) a scan cut short with any `{` start
 * tried by neither pass (or with no accepted value from the from-the-end pass), never `ambiguous`, because a value
 * found while part of the text went unread may be an example; (2) text nested deeper than `MAX_JSON_DEPTH` (64),
 * which is never a candidate on any path (the `RangeError` catch below is only a last guard); and (3) two or more
 * distinct accepted answers (`ambiguous`, below). Identical values count once, whatever the order of their keys. Exactly one distinct value is the answer; none is a
 * failure; two or more different ones are a failure too (`ambiguous`), because a model that quotes an example or an
 * empty answer after its real one must not have the quoted one win.
 */
export function readJson(text: string, accepts: Accepts = () => true): Read {
  const trimmed = text.trim()
  const whole = parsed(trimmed)
  if (whole.ok) return whole
  const fenced = /^```[a-zA-Z]*\n([\s\S]*)\n```$/.exec(trimmed)
  if (fenced?.[1] !== undefined) {
    const inside = parsed(fenced[1])
    if (inside.ok) return inside
  }
  const distinct = new Map<string, unknown>()
  let tailAccepted = false
  const consider = (value: unknown, fromTail: boolean): void => {
    if (!accepts(value)) return
    distinct.set(canonical(value), value)
    if (fromTail) tailAccepted = true
  }
  let complete: boolean
  let untried: boolean
  try {
    for (const block of fenceContents(trimmed)) {
      const inside = parsed(block.trim())
      if (inside.ok) consider(inside.value, false)
    }
    const spans = objectSpans(trimmed)
    complete = spans.complete
    untried = spans.untried
    for (const value of spans.found) consider(value, false)
    for (const value of spans.tail) consider(value, true)
  } catch (error) {
    if (error instanceof RangeError) return { ok: false }
    throw error
  }
  if (!complete && (!tailAccepted || untried)) return { ok: false }
  if (distinct.size === 0) return { ok: false }
  if (distinct.size > 1) return { ok: false, ambiguous: true }
  return { ok: true, value: [...distinct.values()][0] }
}

const hasList =
  (key: string): Accepts =>
  (value) =>
    isRecord(value) && Array.isArray(value[key])

export function parseFindings(
  text: string,
  diff: ParsedDiff,
  source: FindingSource,
): Result<ValidatedFindings> {
  const json = readJson(text, hasList('findings'))
  if (!json.ok) {
    return fail(
      'bad-findings',
      json.ambiguous ? ambiguousDetail('reviewer') : 'the reviewer answer is not JSON',
    )
  }
  const checked = validateFindings(json.value, diff, source)
  if (!checked.ok) {
    return fail('bad-findings', `${checked.rejection.reason}: ${checked.rejection.detail}`)
  }
  return { ok: true, value: checked.value }
}

/** The longest verdict reason kept, before and after cleaning; a longer one rejects the answer. */
export const REASON_LIMIT = 2000

const VERDICTS: readonly string[] = ['confirmed', 'refuted', 'unsure']

/** The verdicts, and what was removed from the reasons the model gave. */
export type ParsedVerdicts = { verdicts: FindingVerdict[]; signals: TextSignals }

export function parseVerdicts(text: string, findings: readonly Finding[]): Result<ParsedVerdicts> {
  const json = readJson(text, hasList('verdicts'))
  if (!json.ok) {
    return fail(
      'bad-verdicts',
      json.ambiguous ? ambiguousDetail('disprove') : 'the disprove answer is not JSON',
    )
  }
  if (!isRecord(json.value) || !Array.isArray(json.value.verdicts)) {
    return fail('bad-verdicts', 'the disprove answer has no "verdicts" list')
  }
  const byId = new Map<string, { verdict: Verdict; reason: string }>()
  let signals = NO_SIGNALS
  // A rejection names a position, never what the model wrote: its words could carry a link or a secret.
  for (const [index, item] of (json.value.verdicts as unknown[]).entries()) {
    const position = `verdict ${index + 1}`
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.verdict !== 'string') {
      return fail('bad-verdicts', `${position} has no id or no verdict word`)
    }
    if (!VERDICTS.includes(item.verdict)) {
      return fail('bad-verdicts', `${position}: "verdict" is not confirmed, refuted or unsure`)
    }
    if (byId.has(item.id)) return fail('bad-verdicts', `${position}: its finding has two verdicts`)
    const rawReason = typeof item.reason === 'string' ? item.reason : ''
    if (rawReason.length > REASON_LIMIT) {
      return fail('bad-verdicts', `${position}: its reason is over ${REASON_LIMIT} characters`)
    }
    const reason = scrubText(rawReason, 'prose')
    if (reason === null) return fail('bad-verdicts', `${position}: its reason would not settle`)
    if (reason.text.length > REASON_LIMIT) {
      return fail(
        'bad-verdicts',
        `${position}: its reason is over ${REASON_LIMIT} characters once cleaned`,
      )
    }
    signals = addSignals(signals, reason.signals)
    byId.set(item.id, { verdict: item.verdict as Verdict, reason: reason.text })
  }
  return {
    ok: true,
    value: {
      signals,
      verdicts: findings.map((finding): FindingVerdict => {
        const found = byId.get(finding.id)
        return found === undefined
          ? { finding, verdict: 'unsure', reason: '' }
          : { finding, ...found }
      }),
    },
  }
}

/** Only an explicit "confirmed" keeps a finding. */
export function isKept(verdict: Verdict): boolean {
  return verdict === 'confirmed'
}
