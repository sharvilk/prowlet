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

/** The JSON value in an answer, allowing one Markdown code fence around it. */
export function readJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim()
  const fenced = /^```[a-zA-Z]*\n([\s\S]*)\n```$/.exec(trimmed)
  try {
    return { ok: true, value: JSON.parse(fenced?.[1] ?? trimmed) as unknown }
  } catch {
    return { ok: false }
  }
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
