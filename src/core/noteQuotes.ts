// The owner's notes are private: a finding that repeats one would put it on the pull request. Before a finding goes any
// further, two things are taken out of its text, and nothing else:
//
//   a quote  six words of one note in a row (or the whole of a note of five), whatever the case, the punctuation, the
//            Markdown and the line breaks between them
//   a name   a host, an e-mail address, an IP address or an amount of money that the note has
//
// What the pull request says itself is not private and stays. A note put in other words is not recognised: no rule about
// words tells that from a finding that applies the note, which is what a note is for.

import type { Finding } from './findings.js'

/** What replaces a quote or a name. */
export const NOTE_REMOVED = '[removed]'

/** So many words of a note in a row are a quote. */
export const QUOTE_WORDS = 6

/** A note shorter than this many words is not stripped: its words are too common to take out of a finding. */
export const MIN_STRIPPED_WORDS = 5

const wordsOf = (text: string): { word: string; start: number; end: number }[] =>
  [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((m) => ({
    word: m[0].normalize('NFC').toLowerCase(),
    start: m.index,
    end: m.index + m[0].length,
  }))

/** Every run of `size` words in a row. */
const runsOf = (words: readonly { word: string }[], size: number): string[] =>
  words.slice(size - 1).map((_, i) => wordsAt(words, i, size))
const wordsAt = (words: readonly { word: string }[], from: number, size: number): string =>
  words
    .slice(from, from + size)
    .map((w) => w.word)
    .join(' ')

// A dotted name is also what code calls (`config.get`), so it is a host only where an address says so or where it ends
// like one. These patterns read the notes alone, which are short.
const HOST = String.raw`(?:[a-z\d-]+\.)+[a-z][a-z\d-]+`
const NAMES: readonly RegExp[] = [
  new RegExp(String.raw`[\w.%+-]+@${HOST}`, 'gi'),
  new RegExp(String.raw`(?<=://(?:[^\s/@]+@)?|@)${HOST}`, 'gi'),
  new RegExp(String.raw`(?<![\w.-])(?:[a-z\d-]+\.){2,}[a-z][a-z\d-]+(?=:\d{4,5}(?!\d))`, 'gi'),
  /(?<![\w.-])(?:[a-z\d-]+\.)+(?:com|net|org)(?![\w(-]|\.\w)/g,
  /(?<![\w.-])(?:[a-z\d-]+\.){2,}(?:io|dev|app|cloud|ai|co|eu|uk|de|fr|internal|local|lan|corp|example|test)(?![\w(-]|\.\w)/g,
  /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w]|\.\d)/g,
]
/** Hosts everybody names: a module path or a link to the documentation. */
const KNOWN_HOST = /(?:^|[.@])(?:github|gitlab|npmjs|python|golang|mozilla)\.(?:com|org)$/i

const NUMBER = String.raw`(\d[\d,.]*\d|\d)\s?(k|m|bn|thousand|million|billion)?`
const CURRENCY = String.raw`(?:[$€£]|\b(?:usd|eur|gbp)\s?)`
const MONEY = new RegExp(
  String.raw`${CURRENCY}\s?${NUMBER}\b|(?<![\w.,])${NUMBER}\s?(?:dollars|euros|pounds|usd|eur|gbp)\b`,
  'gi',
)

/** A name as a finding may write it: in any case, with a backslash before a sign in cleaned Markdown. */
const written = (name: string): string =>
  [...name]
    .map((c) =>
      /[\p{L}\p{N}]/u.test(c) ? c : String.raw`\\?` + c.replace(/[$()*+.?[\\\]^{|}]/, '\\$&'),
    )
    .join('')

/** An amount with or without its sign and its commas; a small bare number is only an amount with its currency. */
function writtenAmount(digits: string, unit: string | undefined): string {
  const plain = digits.replaceAll(',', '')
  const loose = [...plain].map((c) => (c === '.' ? String.raw`\.` : c)).join(',?')
  const distinct = unit !== undefined || plain.replace(/\..*/, '').length >= 4
  const sign = String.raw`(?:\\?[$€£]\s?|\b(?:usd|eur|gbp)\s)`
  const after = unit === undefined ? '' : String.raw`\s?${unit}`
  if (distinct) return `${sign}?${loose}${after}`
  return String.raw`${sign}${loose}|${loose}\s?(?:dollars|euros|pounds|usd|eur|gbp)`
}

function namesOf(fact: string): string[] {
  const plain = NAMES.flatMap((shape) => fact.match(shape) ?? [])
    .filter((name) => !KNOWN_HOST.test(name))
    .map(written)
  const amounts = [...fact.matchAll(MONEY)].map((m) => writtenAmount((m[1] ?? m[3])!, m[2] ?? m[4]))
  return [...plain, ...amounts].map(
    (body) =>
      String.raw`(?<![\p{L}\p{N}_-]|\p{N}[.,])(?:${body})(?![\p{L}\p{N}_-]|[.,]\p{N}|\.\p{L})`,
  )
}

/**
 * The shape of a note's id anywhere in a text, as a whole id: not the tail of a longer word (`item-deadbeef`) and not
 * the start of one (`m-3f9a1c20x`). An id is only ever written in a finding's `note` field.
 */
const NOTE_ID_IN_TEXT = /(?<![\p{L}\p{N}_-])m-[0-9a-f]{8}(?![\p{L}\p{N}_])/giu

const FIELDS = ['title', 'body', 'evidence', 'suggestion', 'fix', 'diagram'] as const

/** Takes the notes out of findings, and says how many findings held a part of one. */
export type NoteGuard = (findings: readonly Finding[]) => { findings: Finding[]; changed: number }

/**
 * The check for one review's notes, made once: `pullTexts` is what the pull request says itself (its diff, title,
 * description and commit messages). Every note id goes too: when there are notes, a finding's `note` field is the only
 * place an id may be. Nothing is changed when there are none.
 */
export function createNoteGuard(facts: readonly string[], pullTexts: readonly string[]): NoteGuard {
  if (facts.length === 0) return (findings) => ({ findings: [...findings], changed: 0 })
  const quotes = new Map<number, Set<string>>()
  for (const fact of facts) {
    const words = wordsOf(fact)
    const size = Math.min(QUOTE_WORDS, words.length)
    if (size < MIN_STRIPPED_WORDS) continue
    const known = quotes.get(size) ?? new Set()
    for (const run of runsOf(words, size)) known.add(run)
    quotes.set(size, known)
  }
  const open = pullTexts.join('\n')
  if (quotes.size > 0) {
    const said = wordsOf(open)
    for (const [size, known] of quotes) for (const run of runsOf(said, size)) known.delete(run)
  }
  const secret = [...new Set(facts.flatMap(namesOf))].filter(
    (one) => !new RegExp(one, 'iu').test(open),
  )
  const names = secret.length === 0 ? null : new RegExp(secret.join('|'), 'giu')

  const redact = (text: string): string => {
    const cuts: [number, number][] = names
      ? [...text.matchAll(names)].map((m) => [m.index, m.index + m[0].length])
      : []
    const words = quotes.size === 0 ? [] : wordsOf(text)
    for (const [size, known] of quotes) {
      for (let i = 0; i + size <= words.length; i++) {
        if (known.has(wordsAt(words, i, size)))
          cuts.push([words[i]!.start, words[i + size - 1]!.end])
      }
    }
    let out = ''
    let end = -1
    for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
      if (from > end) out += text.slice(Math.max(end, 0), from) + NOTE_REMOVED
      end = Math.max(end, to)
    }
    return end < 0 ? text : out + text.slice(end)
  }

  return (findings) => {
    let changed = 0
    const out = findings.map((finding) => {
      let next = finding
      let quoted = false
      for (const field of FIELDS) {
        const text = finding[field]
        if (typeof text !== 'string') continue
        const kept = redact(text)
        if (kept !== text) quoted = true
        // code and drawings go whole: an author could apply a suggestion with a hole in it
        const whole = kept !== text && (field === 'suggestion' || field === 'diagram')
        const cleaned = whole ? null : kept.replace(NOTE_ID_IN_TEXT, NOTE_REMOVED)
        if (cleaned !== text) next = { ...next, [field]: cleaned }
      }
      if (quoted) changed += 1
      return next
    })
    return { findings: out, changed }
  }
}
