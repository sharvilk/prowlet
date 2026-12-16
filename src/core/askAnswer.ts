// The answer to a chat question: its shape, the checks on it and the links PRowlet builds from it.
//
//   claude's text ──readAnswerShape──► { answer, sources[], cannot_tell }      (anything else: rejected whole)
//        answer ──cleanAnswerText──► cleaned text + what was removed          (same cleaners as a finding)
//        sources ──checkSources──► kept (with a link built here) + dropped     (each one checked, none trusted)
//
// The model never writes a link: a source is a path and a line, an id PRowlet gave, or a bare kind, and the address
// shown is built here from those fields and the recorded commit. A source that cannot be checked is dropped and
// counted, and the answer says so.

import { ambiguousDetail, readJson } from './passOutput.js'
import { scrubTextWhy } from './findings.js'
import type { TextSignals } from './findings.js'
import { isRecord, wholeNumber } from './jsonShape.js'
import { decodeProse, removeAddresses, stripHidden } from './markup.js'
import { redactHomePaths, redactSecrets } from './redact.js'

/** The longest answer kept; a longer one is cut at a paragraph. */
export const ANSWER_MAX_CHARS = 20_000
/** The most sources an answer may name; more is a malformed answer. */
export const SOURCES_MAX = 20
const ID = /^[A-Za-z0-9._-]{1,64}$/

/** What the model may name as a source. `review` is PRowlet's own record of its review, `check` the check runs. */
export type AskSource =
  | { kind: 'file'; path: string; line: number }
  | { kind: 'finding'; id: string }
  | { kind: 'comment'; id: string }
  | { kind: 'review' }
  | { kind: 'check' }

export type RawAnswer = { answer: string; sources: AskSource[]; cannotTell: boolean }

/** A finding of the review record as a source names it: which finding it is, so an answer read later still says what it cited. */
export type CitedFinding = {
  /** The finding's title and file as the record has them (the title still carries GitHub's escaping). */
  title: string
  file: string
  /** The number is the one `prowlet findings` showed (`F2`); false for a finding it does not list (`U1`). */
  numbered: boolean
}

/**
 * A source that held up, with the address PRowlet built for it; `url` is null when there is nothing to open. A finding
 * source also carries the finding's title and file and whether its id is a number `prowlet findings` shows: the number
 * can change when a newer review arrives or a finding is dismissed, so the answer keeps what it cited beside it.
 */
export type CheckedSource =
  | (Exclude<AskSource, { kind: 'finding' }> & { url: string | null })
  | ({ kind: 'finding'; id: string; url: null } & CitedFinding)

export type SourceFacts = {
  repo: string
  number: number
  headSha: string
  /** The changed paths the checkout holds; null when there is no checkout, so no file source can hold. */
  changedPaths: ReadonlySet<string> | null
  /** The findings of the review record by the name the question gave them (`F2`, `U1`), each with what it is. */
  findings: ReadonlyMap<string, CitedFinding>
  /** The ids PRowlet gave the conversation entries (`c-1`, `r-1`, ...) and the address of each. */
  entries: ReadonlyMap<string, string>
  /** The posted review's address, when the record's review was posted. */
  reviewUrl: string | null
  /** The check runs were read, so a `check` source has something behind it. */
  hasChecks: boolean
}

/** Reads a file's line count in the checkout; null when it is not a plain text file there. */
export type FileLines = { lineCount(root: string, path: string): Promise<number | null> }

const KEYS = ['answer', 'sources', 'cannot_tell']

function readSource(value: unknown): AskSource | null {
  if (!isRecord(value) || typeof value['kind'] !== 'string') return null
  const keys = Object.keys(value)
  const only = (...allowed: string[]): boolean =>
    keys.length === allowed.length && allowed.every((k) => keys.includes(k))
  switch (value['kind']) {
    case 'file': {
      const { path } = value
      const line = wholeNumber(value['line'], 1)
      if (!only('kind', 'path', 'line') || typeof path !== 'string' || path === '' || line === null)
        return null
      return { kind: 'file', path, line }
    }
    case 'finding':
    case 'comment': {
      const { id } = value
      if (!only('kind', 'id') || typeof id !== 'string' || !ID.test(id)) return null
      return { kind: value['kind'], id }
    }
    case 'review':
    case 'check':
      return only('kind') ? { kind: value['kind'] } : null
    default:
      return null
  }
}

const looksLikeAnswer = (value: unknown): boolean =>
  isRecord(value) && typeof value['answer'] === 'string'

/**
 * The one JSON object the model was asked for: `answer` (text), `sources` (at most 20, each of a known shape) and
 * `cannot_tell` (true or false), and no other key. Anything else is not an answer. `reason` is a fixed sentence.
 */
export function readAnswerShape(
  text: string,
): { ok: true; value: RawAnswer } | { ok: false; reason: string } {
  const read = readJson(text, looksLikeAnswer)
  if (!read.ok) {
    return {
      ok: false,
      reason: read.ambiguous === true ? ambiguousDetail('chat') : 'no JSON answer was found',
    }
  }
  const value = read.value
  if (!isRecord(value)) return { ok: false, reason: 'the answer is not a JSON object' }
  const keys = Object.keys(value)
  if (keys.length !== KEYS.length || !KEYS.every((k) => keys.includes(k))) {
    return { ok: false, reason: 'the answer does not have exactly the three fields asked for' }
  }
  const { answer, sources, cannot_tell: cannotTell } = value
  if (typeof answer !== 'string' || answer.trim() === '') {
    return { ok: false, reason: 'the answer text is missing or empty' }
  }
  if (typeof cannotTell !== 'boolean') {
    return { ok: false, reason: 'cannot_tell is not true or false' }
  }
  if (!Array.isArray(sources)) return { ok: false, reason: 'sources is not a list' }
  if (sources.length > SOURCES_MAX) {
    return { ok: false, reason: `the answer names more than ${SOURCES_MAX} sources` }
  }
  const kept: AskSource[] = []
  for (const entry of sources) {
    const source = readSource(entry)
    if (source === null) return { ok: false, reason: 'a source is not of a known shape' }
    kept.push(source)
  }
  return { ok: true, value: { answer, sources: kept, cannotTell } }
}

const HTML_ELEMENTS =
  'a|abbr|address|article|aside|audio|b|base|blockquote|body|br|button|canvas|center|code|col|dd|del|details|dfn|div|dl|dt|em|embed|fieldset|figure|font|footer|form|frame|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|li|link|main|mark|meta|nav|noscript|object|ol|option|p|param|pre|q|s|samp|script|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|title|tr|track|u|ul|var|video|wbr'
const HTML_TAG = new RegExp(
  `<!--[\\s\\S]*?(?:-->|$)|<[?!][^>\\n]*>|</?(?:${HTML_ELEMENTS})(?:[\\s/][^>\\n]*)?>`,
  'gi',
)

/** HTML comments and the tags of real HTML elements removed, until none is left; `Map<string, number>` is not a tag. */
function stripHtmlTags(text: string): string {
  let out = text
  for (let round = 0; round < 8; round++) {
    const next = out.replace(HTML_TAG, '')
    if (next === out) break
    out = next
  }
  return out
}

/**
 * Line ends as `\n` and nothing else: a carriage return that is not part of `\r\n` is dropped. On a terminal a bare one
 * moves the cursor to the start of the line, so what follows it would be written over what came before.
 */
export function withoutCarriageReturns(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '')
}

/**
 * The answer text as plain text for a reader that shows it as text (never renders Markdown): cleaned as a finding's
 * prose is (hidden characters, secrets, home paths, addresses, Markdown and HTML made literal, bot commands), then the
 * escaping the cleaner added is decoded once so code reads as written (`status >= 400 && a_b_c`), then the tags of
 * real HTML elements are removed again. Addresses and images are already gone by then. Null when the text still would
 * not be safe once cleaned, which makes the answer unusable.
 */
export function cleanAnswerText(answer: string): { text: string; signals: TextSignals } | null {
  const done = scrubTextWhy(answer, 'prose')
  if (!done.ok) return null
  return {
    text: withoutCarriageReturns(stripHtmlTags(decodeProse(done.value.text))),
    signals: done.value.signals,
  }
}

/** How many things the cleaners removed from the text, for the stored count. */
export function redactionCount(signals: TextSignals): number {
  return signals.secrets + signals.homePaths + signals.linksRemoved + signals.hiddenChars
}

/** `text` cut to at most `ANSWER_MAX_CHARS`, at the last paragraph break when there is one, never inside a character. */
export function cutAnswer(text: string): { text: string; cut: boolean } {
  if (text.length <= ANSWER_MAX_CHARS) return { text, cut: false }
  const head = text.slice(0, ANSWER_MAX_CHARS)
  const paragraph = head.lastIndexOf('\n\n')
  if (paragraph > 0) return { text: head.slice(0, paragraph).trimEnd(), cut: true }
  const end = /[\uD800-\uDBFF]/.test(head.charAt(head.length - 1)) ? head.length - 1 : head.length
  return { text: head.slice(0, end), cut: true }
}

/** The address of a line of a file at a commit, every path segment encoded. */
export function fileLink(repo: string, commit: string, path: string, line: number): string {
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  return `https://github.com/${repo}/blob/${commit}/${encoded}#L${line}`
}

const MARKUP_IN_PATH = /[<>`]|\]\(/

const hasControl = (text: string): boolean =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)

/**
 * Whether a changed path is plain text a page can show as it is. A pull request chooses its file names, so a name
 * that holds a hidden or direction-changing character, HTML, a Markdown link, a code span, an address, a secret or a
 * home path is not repeated back; ordinary punctuation (underscores, brackets, `#`, `@`) is fine.
 */
export function isPlainPath(path: string): boolean {
  return (
    stripHidden(path).text === path &&
    !MARKUP_IN_PATH.test(path) &&
    !hasControl(path) &&
    redactSecrets(path).count === 0 &&
    redactHomePaths(path).count === 0 &&
    removeAddresses(path).count === 0
  )
}

/**
 * Checks every source against what PRowlet holds. A file source must be one of the changed paths, as a string (never
 * joined onto a folder), and its line must exist in that file in the checkout; a finding must be in the record; a
 * comment must be an id PRowlet gave. Anything that fails is dropped and counted; the same source named twice is kept
 * once. `lineCount` reads the checkout, so this runs before the checkout is removed.
 */
export async function checkSources(
  sources: readonly AskSource[],
  facts: SourceFacts,
  lineCount: (path: string) => Promise<number | null>,
): Promise<{ kept: CheckedSource[]; dropped: number }> {
  const kept: CheckedSource[] = []
  const seen = new Set<string>()
  // A file is counted once per answer, however many sources name it.
  const counts = new Map<string, Promise<number | null>>()
  const countOnce = (path: string): Promise<number | null> => {
    let count = counts.get(path)
    if (count === undefined) {
      count = (async () => lineCount(path))().catch(() => null)
      counts.set(path, count)
    }
    return count
  }
  let dropped = 0
  for (const source of sources) {
    const key = JSON.stringify(source)
    if (seen.has(key)) continue
    seen.add(key)
    const checked = await checkOne(source, facts, countOnce)
    if (checked === null) dropped += 1
    else kept.push(checked)
  }
  return { kept, dropped }
}

async function checkOne(
  source: AskSource,
  facts: SourceFacts,
  lineCount: (path: string) => Promise<number | null>,
): Promise<CheckedSource | null> {
  switch (source.kind) {
    case 'file': {
      if (facts.changedPaths === null || !facts.changedPaths.has(source.path)) return null
      if (!isPlainPath(source.path)) return null
      // A file that cannot be read is an unknown line count (the counter above turns an error into null).
      const lines = await lineCount(source.path)
      if (lines === null || source.line > lines) return null
      return { ...source, url: fileLink(facts.repo, facts.headSha, source.path, source.line) }
    }
    case 'finding': {
      const cited = facts.findings.get(source.id)
      return cited === undefined ? null : { ...source, url: null, ...cited }
    }
    case 'comment': {
      const url = facts.entries.get(source.id)
      return url === undefined ? null : { ...source, url }
    }
    case 'review':
      return { ...source, url: facts.reviewUrl }
    case 'check':
      return facts.hasChecks
        ? { ...source, url: `https://github.com/${facts.repo}/pull/${facts.number}/checks` }
        : null
  }
}

/** The sentence about sources that could not be checked; null when none were dropped. */
export function droppedNote(dropped: number): string | null {
  if (dropped === 0) return null
  return dropped === 1
    ? '1 source could not be checked and is not shown.'
    : `${dropped} sources could not be checked and are not shown.`
}
