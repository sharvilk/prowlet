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

/** The most `{` or `[` starts tried while looking for the answer, so a long text never costs more than a bounded number of scans. */
const MAX_JSON_STARTS = 100

type Read = { ok: true; value: unknown } | { ok: false }

function parsed(text: string): Read {
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

/** The content of the last closed fenced block (three backticks on a line of their own, with an optional language word). */
function lastFenceContent(text: string): string | null {
  let last: string | null = null
  let open: string[] | null = null
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (open === null) {
      if (/^```[a-zA-Z]*$/.test(trimmed)) open = []
    } else if (trimmed === '```') {
      last = open.join('\n')
      open = null
    } else {
      open.push(line)
    }
  }
  return last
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
    } else if (char === '[') {
      closers.push(']')
    } else if (char === '}' || char === ']') {
      if (closers.pop() !== char) return -1
      if (closers.length === 0) return i + 1
    }
  }
  return -1
}

/** The last balanced top-level JSON object in the text that parses, else the last such array. */
function lastJsonSpan(text: string): Read {
  let object: Read = { ok: false }
  let array: Read = { ok: false }
  let starts = 0
  let i = 0
  while (i < text.length && starts < MAX_JSON_STARTS) {
    const char = text.charAt(i)
    if (char === '{' || char === '[') {
      starts += 1
      const end = closingIndex(text, i)
      const span = end === -1 ? ({ ok: false } as const) : parsed(text.slice(i, end))
      if (span.ok) {
        if (char === '{') object = span
        else array = span
        i = end
        continue
      }
    }
    i += 1
  }
  return object.ok ? object : array
}

/**
 * The JSON value in an answer. The whole text is tried first, then the whole text as one Markdown code fence, then
 * the last fenced block anywhere in it, and last the balanced `{...}` spans (and `[...]` spans, only when no object
 * is found) of the text: the last one that parses wins, and a brace in prose that does not start valid JSON is
 * skipped. This lets a model that writes a sentence before or after its answer still be read.
 *
 * Taking the last value is no weaker than before: every caller still checks the shape of what it gets, and a model
 * that is talked into printing a fake object could already have printed only that object, which the callers read
 * just the same.
 */
export function readJson(text: string): Read {
  const trimmed = text.trim()
  const whole = parsed(trimmed)
  if (whole.ok) return whole
  const fenced = /^```[a-zA-Z]*\n([\s\S]*)\n```$/.exec(trimmed)
  if (fenced?.[1] !== undefined) {
    const inside = parsed(fenced[1])
    if (inside.ok) return inside
  }
  const block = lastFenceContent(trimmed)
  if (block !== null) {
    const inside = parsed(block.trim())
    if (inside.ok) return inside
  }
  return lastJsonSpan(trimmed)
}

export function parseFindings(
  text: string,
  diff: ParsedDiff,
  source: FindingSource,
): Result<ValidatedFindings> {
  const json = readJson(text)
  if (!json.ok) return fail('bad-findings', 'the reviewer answer is not JSON')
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
  const json = readJson(text)
  if (!json.ok) return fail('bad-verdicts', 'the disprove answer is not JSON')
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
