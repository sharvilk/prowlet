// The owner's notes are private: a finding that repeats one would put it on the pull request. Before a finding goes any
// further, a quote is taken out of its text: six words of one note in a row (or the whole of a note of five), whatever
// the case, the punctuation, the Markdown and the line breaks between them. A word is what stands between two spaces or
// long dashes, so a path or a command is one word. What the pull request says itself is not private and stays.
//
// A note put in other words is not recognised, nor is a name out of it. No rule about words tells the first from a
// finding that applies the note, which is what a note is for, and none tells a host or an amount from code.

import { scrubText } from './findings.js'
import type { Finding } from './findings.js'

/** What replaces a quote. No square brackets: cleaned text escapes those, and a finding with bare ones cannot be posted. */
export const NOTE_REMOVED = '(removed)'

/** So many words of a note in a row are a quote. */
export const QUOTE_WORDS = 6

/** A note shorter than this many words is not stripped: its words are too common to take out of a finding. */
export const MIN_STRIPPED_WORDS = 5

type Word = { word: string; start: number; end: number }

/**
 * The words of a text with the signs around and inside them left out, and where each one's letters start and end. A sign
 * that cleaned text writes as `&lt;` is still a sign.
 */
function wordsOf(text: string): Word[] {
  const words: Word[] = []
  const signs = text.replace(/&(?:lt|gt|amp|quot|#39);/g, (sign) => '&'.repeat(sign.length))
  for (const piece of signs.matchAll(/[^\s\u2013\u2014]+/gu)) {
    const letters = [...piece[0].matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)]
    const last = letters.at(-1)
    if (letters[0] === undefined || last === undefined) continue
    words.push({
      word: letters
        .map((m) => m[0])
        .join('')
        .normalize('NFC')
        .toLowerCase(),
      start: piece.index + letters[0].index,
      end: piece.index + last.index + last[0].length,
    })
  }
  return words
}

const runAt = (words: readonly Word[], from: number, size: number): string =>
  words
    .slice(from, from + size)
    .map((w) => w.word)
    .join(' ')

/** Every run of `size` words in a row. */
const runsOf = (words: readonly Word[], size: number): string[] =>
  words.slice(size - 1).map((_, i) => runAt(words, i, size))

/**
 * The shape of a note's id anywhere in a text, as a whole id: not the tail of a longer word (`item-deadbeef`) and not
 * the start of one (`m-3f9a1c20x`). An id is only ever written in a finding's `note` field.
 */
const NOTE_ID_IN_TEXT = /(?<![\p{L}\p{N}_-])m-[0-9a-f]{8}(?![\p{L}\p{N}_])/giu

const FIELDS = ['title', 'body', 'evidence', 'suggestion', 'fix', 'diagram'] as const

/** Takes the quotes out of findings, and says how many findings held one. */
export type NoteGuard = (findings: readonly Finding[]) => { findings: Finding[]; changed: number }

/**
 * The check for one review's notes, made once. What the pull request says itself (`pullTexts`) may be said, and the
 * title of a finding made before (`isKnown`) stays, because that is how it is known again: a dismissed one would come
 * back. Every note id goes too: when there are notes, a finding's `note` field is the only place an id may be. Nothing is
 * changed when there are none.
 */
export function createNoteGuard(
  facts: readonly string[],
  pullTexts: readonly string[],
  isKnown: (finding: Finding) => boolean = () => false,
): NoteGuard {
  if (facts.length === 0) return (findings) => ({ findings: [...findings], changed: 0 })
  const quotes = new Map<number, Set<string>>()
  // as written, and as a finding's cleaned text holds it: without its links and home paths
  for (const fact of facts.flatMap((one) => [one, scrubText(one, 'prose')?.text ?? one])) {
    const words = wordsOf(fact)
    const size = Math.min(QUOTE_WORDS, words.length)
    if (size < MIN_STRIPPED_WORDS) continue
    quotes.set(size, new Set([...(quotes.get(size) ?? []), ...runsOf(words, size)]))
  }
  // a pull request's text can be long, so it is read only once a finding holds a quote
  let allowed: Set<string> | null = null
  const mayBeSaid = (run: string): boolean => {
    if (allowed === null) {
      allowed = new Set()
      for (const words of pullTexts.map(wordsOf)) {
        for (const [size, runs] of quotes) {
          for (let i = 0; i + size <= words.length; i++) {
            const said = runAt(words, i, size)
            if (runs.has(said)) allowed.add(said)
          }
        }
      }
    }
    return allowed.has(run)
  }

  const redact = (text: string): string => {
    const words = wordsOf(text)
    const cuts: [number, number][] = []
    for (const [size, runs] of quotes) {
      for (let i = 0; i + size <= words.length; i++) {
        const run = runAt(words, i, size)
        if (runs.has(run) && !mayBeSaid(run)) cuts.push([words[i]!.start, words[i + size - 1]!.end])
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
        const kept = field === 'title' && isKnown(finding) ? text : redact(text)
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
