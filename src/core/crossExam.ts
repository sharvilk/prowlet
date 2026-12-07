// Reads the cross-examiner's answer: one assessment per finding it was shown.
//
//   {"assessments":[{"id":"F1","stance":"dispute","severity":"minor","reason":"...","same_as":"F2"}]}
//
// Every finding must be assessed exactly once, with a stance of agree or dispute and a severity of
// its own; a dispute needs a reason. An id it was not shown, a duplicate, a missing finding or a bad
// field fails the pass. Anything else in the answer (a list of new findings, say) is not read: the
// examiner cannot add a finding. A reason is cleaned like any model text, and a rejection names a
// position, never what the model wrote.

import { fail } from './engineTypes.js'
import type { Result } from './engineTypes.js'
import { NO_SIGNALS, SEVERITIES, addSignals, scrubText } from './findings.js'
import type { Severity, TextSignals } from './findings.js'
import { isRecord } from './jsonShape.js'
import { REASON_LIMIT, ambiguousDetail, readJson } from './passOutput.js'

export type Assessment = {
  stance: 'agree' | 'dispute'
  severity: Severity
  reason: string
  sameAs: string | null
}

export type ParsedCross = { byId: Map<string, Assessment>; signals: TextSignals }

export function parseCrossExam(text: string, ids: readonly string[]): Result<ParsedCross> {
  const json = readJson(text, (value) => isRecord(value) && Array.isArray(value.assessments))
  if (!json.ok) {
    return fail(
      'bad-cross',
      json.ambiguous
        ? ambiguousDetail('cross-examination')
        : 'the cross-examination answer is not JSON',
    )
  }
  if (!isRecord(json.value) || !Array.isArray(json.value.assessments)) {
    return fail('bad-cross', 'the cross-examination answer has no "assessments" list')
  }
  const known = new Set(ids)
  const byId = new Map<string, Assessment>()
  let signals = NO_SIGNALS
  for (const [index, item] of (json.value.assessments as unknown[]).entries()) {
    const position = `assessment ${index + 1}`
    if (!isRecord(item) || typeof item.id !== 'string') {
      return fail('bad-cross', `${position} has no id`)
    }
    if (!known.has(item.id))
      return fail('bad-cross', `${position} names a finding that was not shown`)
    if (byId.has(item.id)) return fail('bad-cross', `${position}: its finding is assessed twice`)
    if (item.stance !== 'agree' && item.stance !== 'dispute') {
      return fail('bad-cross', `${position}: "stance" is not agree or dispute`)
    }
    const severity = SEVERITIES.find((candidate) => candidate === item.severity)
    if (severity === undefined)
      return fail('bad-cross', `${position}: "severity" is not a severity`)
    const rawReason = item.reason === undefined || item.reason === null ? '' : item.reason
    if (typeof rawReason !== 'string') return fail('bad-cross', `${position}: "reason" is not text`)
    if (rawReason.length > REASON_LIMIT) {
      return fail('bad-cross', `${position}: its reason is over ${REASON_LIMIT} characters`)
    }
    const reason = scrubText(rawReason, 'prose')
    if (reason === null) return fail('bad-cross', `${position}: its reason would not settle`)
    if (reason.text.length > REASON_LIMIT) {
      return fail(
        'bad-cross',
        `${position}: its reason is over ${REASON_LIMIT} characters once cleaned`,
      )
    }
    if (item.stance === 'dispute' && reason.text.trim() === '') {
      return fail('bad-cross', `${position}: a dispute needs a reason`)
    }
    let sameAs: string | null = null
    if (item.same_as !== undefined && item.same_as !== null) {
      if (
        typeof item.same_as !== 'string' ||
        !known.has(item.same_as) ||
        item.same_as === item.id
      ) {
        return fail('bad-cross', `${position}: "same_as" is not another finding that was shown`)
      }
      sameAs = item.same_as
    }
    signals = addSignals(signals, reason.signals)
    byId.set(item.id, { stance: item.stance, severity, reason: reason.text, sameAs })
  }
  for (const id of ids) {
    if (!byId.has(id)) return fail('bad-cross', 'a finding that was shown has no assessment')
  }
  return { ok: true, value: { byId, signals } }
}
