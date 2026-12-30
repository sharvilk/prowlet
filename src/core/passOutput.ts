// Reads the model's answer text for each pass. The reviewer pass answers with a JSON object holding
// a list of findings, checked by the findings validator; the disprove pass with a JSON object holding
// one verdict per finding. A missing verdict is read as "unsure"; an answer that is
// not the expected shape is a failure.

import type { ParsedDiff } from './diffParse.js'
import { fail } from './engineTypes.js'
import type { FindingVerdict, Result, Verdict } from './engineTypes.js'
import { MUST_FIX_LIMIT } from './prompts.js'
import {
  NO_SIGNALS,
  SEVERITIES,
  addSignals,
  scrubText,
  validateFindings,
  validateFindingsKeeping,
} from './findings.js'
import type { LeftOut, RejectionReason } from './findings.js'
import type {
  Finding,
  FindingSource,
  Severity,
  TextSignals,
  ValidatedFindings,
  MustFix,
} from './findings.js'
import { isRecord } from './jsonShape.js'

/** The most failed `{` starts tried while looking for the answer, and the number of latest starts tried when that runs out. */
const MAX_FAILED_STARTS = 100

/**
 * The deepest JSON nesting (objects and arrays inside each other) a candidate may have; a real answer nests about 5
 * deep. Text nested deeper is never a candidate, on any path (the whole text, a fence, a span), so the answer does not
 * depend on how deep this Node version's stack is. It is measured with a loop, never by recursion.
 */
export const MAX_JSON_DEPTH = 64

/** Where a JSON object seems to start: a brace, optional whitespace, a double quote. */
const OBJECT_START = /\{\s*"/g

/** A read that found no JSON answer, or more than one different one. */
export type Read = { ok: true; value: unknown } | { ok: false; ambiguous?: true }

/** What a caller accepts as its answer: the shape it can go on to check. */
export type Accepts = (value: unknown) => boolean

/** The fixed failure words for an answer that held more than one JSON answer; `who` is the caller's name for the answer. */
export function ambiguousDetail(who: string): string {
  return `the ${who} answer holds more than one JSON answer`
}

/** What an answer that could not be read looked like. Fixed words only: nothing of the answer is repeated. */
function shapeOf(text: string, read: { ambiguous?: true }): string {
  if (read.ambiguous === true) return 'several different JSON objects'
  const trimmed = text.trim()
  if (trimmed.search(OBJECT_START) === -1) return 'no JSON object'
  const spans = objectSpans(trimmed)
  if (spans.complete && spans.found.length === 0 && spans.tail.length === 0 && !tooDeep(trimmed)) {
    return 'a JSON object that does not parse'
  }
  return 'JSON, but no one object that is plainly the answer'
}

/** The failure sentence for an answer that could not be read: how long it was and its shape, never its text. */
export function unreadableDetail(who: string, text: string, read: { ambiguous?: true }): string {
  const length = `${text.length} ${text.length === 1 ? 'character' : 'characters'}`
  return `the ${who} answer could not be read (${length}: ${shapeOf(text, read)})`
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

/** A parsed value and where its text sits in the original answer (`from` inclusive, `to` exclusive). */
type Located = { value: unknown; from: number; to: number }

/** The content of every closed fenced block (three backticks on a line of their own, with an optional language word), and the range of the whole block in the text. */
function fenceContents(text: string): Array<{ content: string; from: number; to: number }> {
  const found: Array<{ content: string; from: number; to: number }> = []
  let open: string[] | null = null
  let blockFrom = 0
  let position = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (open === null) {
      if (/^```[a-zA-Z]*$/.test(trimmed)) {
        open = []
        blockFrom = position
      }
    } else if (trimmed === '```') {
      found.push({ content: open.join('\n'), from: blockFrom, to: position + line.length })
      open = null
    } else {
      open.push(line)
    }
    position += line.length + 1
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
  found: Located[]
  tail: Located[]
  complete: boolean
  untried: boolean
} {
  const starts: number[] = []
  for (let i = 0; i < text.length; i += 1) if (text.charAt(i) === '{') starts.push(i)
  const found: Located[] = []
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
      found.push({ value: span.value, from: start, to: end })
      kept.push([start, end])
      skipTo = end
    } else {
      failed += 1
    }
  }
  if (reachedEnd) return { found, tail: [], complete: true, untried: false }
  const tail: Located[] = []
  skipTo = 0
  for (const start of starts.slice(-MAX_FAILED_STARTS)) {
    if (start < skipTo || kept.some(([from, to]) => start >= from && start < to)) continue
    const end = closingIndex(text, start)
    if (end === -1) continue
    const span = parsed(text.slice(start, end))
    if (span.ok) {
      tail.push({ value: span.value, from: start, to: end })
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
 * value when no `accepts` is given). Four things fail closed as not JSON: (1) a scan cut short with any `{` start
 * tried by neither pass (or with no accepted value from the from-the-end pass), never `ambiguous`, because a value
 * found while part of the text went unread may be an example; (2) text nested deeper than `MAX_JSON_DEPTH` (64),
 * which is never a candidate on any path (the `RangeError` catch below is only a last guard); (3) two or more
 * distinct accepted answers (`ambiguous`, below); and (4) on the tolerant path, any place where a JSON object seems
 * to start (`{`, optional whitespace, `"`) outside the text of an accepted copy of the chosen answer. So an answer
 * surrounded by prose is read only when it is the only JSON object in the text; anything else fails rather than guess.
 * Prose braces such as `{ y }` or `{name}` do not count. Identical values count once, whatever the order of their keys. Exactly one distinct value is the answer; none is a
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
  const ranges: Array<{ key: string; from: number; to: number }> = []
  let tailAccepted = false
  const consider = (candidate: Located, fromTail: boolean): void => {
    if (!accepts(candidate.value)) return
    const key = canonical(candidate.value)
    distinct.set(key, candidate.value)
    ranges.push({ key, from: candidate.from, to: candidate.to })
    if (fromTail) tailAccepted = true
  }
  let complete: boolean
  let untried: boolean
  try {
    for (const block of fenceContents(trimmed)) {
      const inside = parsed(block.content.trim())
      if (inside.ok) consider({ value: inside.value, from: block.from, to: block.to }, false)
    }
    const spans = objectSpans(trimmed)
    complete = spans.complete
    untried = spans.untried
    for (const candidate of spans.found) consider(candidate, false)
    for (const candidate of spans.tail) consider(candidate, true)
  } catch (error) {
    if (error instanceof RangeError) return { ok: false }
    throw error
  }
  if (!complete && (!tailAccepted || untried)) return { ok: false }
  if (distinct.size === 0) return { ok: false }
  if (distinct.size > 1) return { ok: false, ambiguous: true }
  const [chosenKey] = [...distinct.keys()]
  for (const match of trimmed.matchAll(OBJECT_START)) {
    const at = match.index
    if (!ranges.some((range) => range.key === chosenKey && at >= range.from && at < range.to)) {
      return { ok: false }
    }
  }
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
  inCommit?: ReadonlySet<string>,
): Result<ValidatedFindings> {
  const json = readJson(text, hasList('findings'))
  if (!json.ok) {
    return fail('bad-findings', unreadableDetail("reviewer's", text, json))
  }
  const checked = validateFindings(json.value, diff, source, inCommit)
  if (!checked.ok) {
    return fail('bad-findings', `${checked.rejection.reason}: ${checked.rejection.detail}`)
  }
  return { ok: true, value: checked.value }
}

/** Why an answer could not be used at all. */
export type Unusable = RejectionReason | 'not-json'

export type KeptFindings =
  { ok: true; value: ValidatedFindings; leftOut?: LeftOut } | { ok: false; unusable: Unusable }

/** `parseFindings` for a pass the review can go on without (see `validateFindingsKeeping`). */
export function parseFindingsKeeping(
  text: string,
  diff: ParsedDiff,
  source: FindingSource,
  inCommit?: ReadonlySet<string>,
): KeptFindings {
  const json = readJson(text, hasList('findings'))
  if (!json.ok) return { ok: false, unusable: 'not-json' }
  const checked = validateFindingsKeeping(json.value, diff, source, inCommit)
  return checked.ok ? checked : { ok: false, unusable: checked.rejection.reason }
}

/** The longest verdict reason kept, before and after cleaning; a longer one rejects the answer. */
export const REASON_LIMIT = 2000

/** The refuter's `confirmed_with_corrections` is a confirmation that also names the corrected severity. */
export const CORRECTED = 'confirmed_with_corrections'
const VERDICTS: readonly string[] = ['confirmed', CORRECTED, 'refuted', 'unsure']

/** What a confirmation that rests on something outside the checkout is read as, and how its reason starts. */
export const OUTSIDE_REASON = 'Rests on something the checkout does not show.'
export const OUTSIDE_REASON_PREFIX = 'Rests on something the checkout does not show: '

/** The verdicts, and what was removed from the reasons the model gave. */
export type ParsedVerdicts = { verdicts: FindingVerdict[]; signals: TextSignals }

export function parseVerdicts(text: string, findings: readonly Finding[]): Result<ParsedVerdicts> {
  const json = readJson(text, hasList('verdicts'))
  if (!json.ok) {
    return fail('bad-verdicts', unreadableDetail("disprove pass's", text, json))
  }
  if (!isRecord(json.value) || !Array.isArray(json.value.verdicts)) {
    return fail('bad-verdicts', 'the disprove answer has no "verdicts" list')
  }
  const byId = new Map<
    string,
    {
      verdict: Verdict
      reason: string
      severity?: Severity
      outside?: true
      mustFix?: MustFix
      acceptedQuote?: string
    }
  >()
  let signals = NO_SIGNALS
  // A rejection names a position, never what the model wrote: its words could carry a link or a secret.
  for (const [index, item] of (json.value.verdicts as unknown[]).entries()) {
    const position = `verdict ${index + 1}`
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.verdict !== 'string') {
      return fail('bad-verdicts', `${position} has no id or no verdict word`)
    }
    if (!VERDICTS.includes(item.verdict)) {
      return fail(
        'bad-verdicts',
        `${position}: "verdict" is not confirmed, ${CORRECTED}, refuted or unsure`,
      )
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
    const asked = item.verdict === 'refuted' ? undefined : readMustFix(item)
    if (asked !== undefined) signals = addSignals(signals, asked.signals)
    const mustFix = {
      ...(asked === undefined ? {} : { mustFix: asked.answer }),
      ...(item.verdict === 'refuted' ? {} : readAcceptedQuote(item)),
    }
    const corrected = item.verdict === CORRECTED
    if (
      corrected &&
      item.severity !== undefined &&
      !(
        typeof item.severity === 'string' &&
        (SEVERITIES as readonly string[]).includes(item.severity)
      )
    ) {
      return fail('bad-verdicts', `${position}: "severity" is not one of ${SEVERITIES.join(', ')}`)
    }
    // Code decides, not the model: a confirmation is kept only when the model said the checkout alone proves it.
    // A missing or odd `rests_on` reads as outside, and the finding becomes a question.
    const confirms = item.verdict === 'confirmed' || corrected
    if (confirms && item.rests_on !== 'code') {
      // A correction upward is kept (when it has a reason): the question never asks less than main's confirmation did.
      byId.set(item.id, {
        verdict: 'unsure',
        reason: reason.text === '' ? OUTSIDE_REASON : OUTSIDE_REASON_PREFIX + reason.text,
        outside: true,
        ...mustFix,
        ...(corrected && reason.text.trim() !== '' && typeof item.severity === 'string'
          ? { severity: item.severity as Severity }
          : {}),
      })
      continue
    }
    byId.set(item.id, {
      verdict: corrected ? 'confirmed' : (item.verdict as Verdict),
      reason: reason.text,
      ...mustFix,
      ...(corrected && typeof item.severity === 'string'
        ? { severity: item.severity as Severity }
        : {}),
    })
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

/** The kinds of harm `must_fix_kind` names. A "no" beside one of them contradicts itself. */
const HARMS: ReadonlySet<string> = new Set(['data', 'people', 'exposure', 'purpose', 'breakage'])

/** The "accepted_in_text" of one answer, as written; anything but a text of a size worth comparing is left out. */
function readAcceptedQuote(item: Record<string, unknown>): { acceptedQuote?: string } {
  const quote = item.accepted_in_text
  return typeof quote === 'string' && quote.length <= REASON_LIMIT ? { acceptedQuote: quote } : {}
}

/**
 * The "must_fix" of one answer: undefined unless it is a boolean that agrees with its kind, so nothing else ever reads as "it can follow". An odd
 * sentence (not text, too long, one that would not settle) is dropped, never the answer.
 */
function readMustFix(
  item: Record<string, unknown>,
): { answer: MustFix; signals: TextSignals } | undefined {
  if (typeof item.must_fix !== 'boolean') return undefined
  const kind = item.must_fix_kind
  if (!item.must_fix && typeof kind === 'string' && HARMS.has(kind.trim().toLowerCase())) {
    return undefined
  }
  const raw = typeof item.must_fix_why === 'string' ? item.must_fix_why : ''
  const flat = raw.length > REASON_LIMIT ? '' : raw.replace(/\s+/g, ' ').trim()
  const done = flat.length > MUST_FIX_LIMIT ? null : scrubText(flat, 'line')
  const why = done === null || done.text.length > MUST_FIX_LIMIT ? '' : done.text
  return { answer: { must: item.must_fix, why }, signals: done?.signals ?? NO_SIGNALS }
}

/** What the tie-break settled one unit as. */
export type TiebreakAnswer = { severity: Severity; reason: string }

/** The tie-break's answers by unit id, and what was removed from the reasons it gave. */
export type ParsedTiebreak = { byId: Map<string, TiebreakAnswer>; signals: TextSignals }

/**
 * The tie-break's answer: one severity and reason per unit it was given. An id it was not given, a word that is not a
 * severity, two answers for one unit or a reason over the limit make the whole answer unusable; a unit left out is
 * not an error, it just stays unsettled.
 */
export function parseTiebreak(text: string, unitIds: readonly string[]): Result<ParsedTiebreak> {
  const json = readJson(text, hasList('units'))
  if (!json.ok) {
    return fail('bad-verdicts', unreadableDetail("tie-break's", text, json))
  }
  if (!isRecord(json.value) || !Array.isArray(json.value.units)) {
    return fail('bad-verdicts', 'the tie-break answer has no "units" list')
  }
  const byId = new Map<string, TiebreakAnswer>()
  let signals = NO_SIGNALS
  for (const [index, item] of (json.value.units as unknown[]).entries()) {
    const position = `unit ${index + 1}`
    if (!isRecord(item) || typeof item.id !== 'string') {
      return fail('bad-verdicts', `${position} has no id`)
    }
    if (!unitIds.includes(item.id))
      return fail('bad-verdicts', `${position} is not a unit it was given`)
    if (byId.has(item.id)) return fail('bad-verdicts', `${position}: its unit has two answers`)
    if (
      typeof item.severity !== 'string' ||
      !(SEVERITIES as readonly string[]).includes(item.severity)
    ) {
      return fail('bad-verdicts', `${position}: "severity" is not one of ${SEVERITIES.join(', ')}`)
    }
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
    byId.set(item.id, { severity: item.severity as Severity, reason: reason.text })
  }
  return { ok: true, value: { byId, signals } }
}

const FOLLOWUP_ANSWERS = ['fixed', 'still', 'unsure'] as const

/** What the follow-up check answered for one earlier finding. */
export type FollowupAnswer = {
  answer: (typeof FOLLOWUP_ANSWERS)[number]
  cited: string
  /**
   * The citation as the pass wrote it, to look for paths in: cleaning escapes underscores and backticks. It is never
   * kept, logged, posted or put in a prompt; `cited` is.
   */
  citedAsWritten?: string
  /** Its "must_fix", for a finding it says is still there or is unsure about. */
  mustFix?: MustFix
  /** Its "accepted_in_text" as written: only ever compared with the title and description, never kept or posted. */
  acceptedQuote?: string
  /** The new finding it says is the same problem; never set beside `fixed`. */
  sameAs?: string
  /** It said both fixed and `same_as` a new finding, which counts as still there. */
  contradicted?: true
}

/** The follow-up answers by finding id, and what was removed from the citations. */
export type ParsedFollowup = { byId: Map<string, FollowupAnswer>; signals: TextSignals }

/**
 * The follow-up check's answer. A word that is not fixed, still or unsure or a citation over the limit make the whole
 * answer unusable. An answer for an id it was not given is ignored. A finding left out is not an error, it is read as
 * still there, and so is one given two different answers. A `same_as` that is not the id of a new finding the pass was shown (`found`) is ignored; one that is,
 * beside `fixed`, makes the answer "still".
 */
export function parseFollowup(
  text: string,
  ids: readonly string[],
  found: readonly string[] = [],
): Result<ParsedFollowup> {
  const json = readJson(text, hasList('answers'))
  if (!json.ok) {
    return fail('bad-verdicts', unreadableDetail("follow-up check's", text, json))
  }
  if (!isRecord(json.value) || !Array.isArray(json.value.answers)) {
    return fail('bad-verdicts', 'the follow-up answer has no "answers" list')
  }
  const byId = new Map<string, FollowupAnswer>()
  const conflicted = new Set<string>()
  let signals = NO_SIGNALS
  for (const [index, item] of (json.value.answers as unknown[]).entries()) {
    const position = `answer ${index + 1}`
    if (!isRecord(item) || typeof item.id !== 'string') {
      return fail('bad-verdicts', `${position} has no id`)
    }
    if (!ids.includes(item.id)) continue
    if (
      typeof item.answer !== 'string' ||
      !(FOLLOWUP_ANSWERS as readonly string[]).includes(item.answer)
    ) {
      return fail('bad-verdicts', `${position}: "answer" is not fixed, still or unsure`)
    }
    const rawCited = typeof item.cited === 'string' ? item.cited : ''
    if (rawCited.length > REASON_LIMIT) {
      return fail('bad-verdicts', `${position}: its citation is over ${REASON_LIMIT} characters`)
    }
    const cited = scrubText(rawCited, 'line')
    if (cited === null) return fail('bad-verdicts', `${position}: its citation would not settle`)
    signals = addSignals(signals, cited.signals)
    const answer = item.answer as FollowupAnswer['answer']
    const same = typeof item.same_as === 'string' && found.includes(item.same_as)
    const contradicted = answer === 'fixed' && same
    const asked = answer === 'fixed' ? undefined : readMustFix(item)
    if (asked !== undefined) signals = addSignals(signals, asked.signals)
    const given: FollowupAnswer = {
      answer: contradicted ? 'still' : answer,
      ...(asked === undefined ? {} : { mustFix: asked.answer }),
      ...(answer === 'fixed' ? {} : readAcceptedQuote(item)),
      cited: cited.text,
      citedAsWritten: rawCited,
      ...(same ? { sameAs: item.same_as as string } : {}),
      ...(contradicted ? { contradicted: true as const } : {}),
    }
    const before = byId.get(item.id)
    if (before !== undefined && JSON.stringify(before) !== JSON.stringify(given)) {
      conflicted.add(item.id)
    }
    byId.set(item.id, given)
  }
  for (const id of conflicted) byId.delete(id)
  return { ok: true, value: { byId, signals } }
}

/** Only an explicit "confirmed" keeps a finding. */
export function isKept(verdict: Verdict): boolean {
  return verdict === 'confirmed'
}
