// The owner's notes are private: a finding that repeats one word for word would put it on the pull request. Text of a
// finding that holds a note (compared without regard to case or the amount of white space) has that part replaced
// before the finding goes any further.

import { scrubText } from './findings.js'
import type { Finding } from './findings.js'

/** What replaces a quoted note. */
export const NOTE_REMOVED = '[removed]'

const escape = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A note shorter than this many words is not stripped: its words are too common to take out of a finding. */
export const MIN_STRIPPED_WORDS = 5

/**
 * One expression per note, as written and as a finding's cleaned text holds it (underscores and backticks are
 * escaped there), matching its words with any white space between them, in any case. */
function patterns(facts: readonly string[]): RegExp[] {
  return facts
    .flatMap((fact) => [fact, scrubText(fact, 'prose')?.text ?? fact])
    .map((fact) =>
      fact
        .trim()
        .split(/\s+/)
        .filter((w) => w !== ''),
    )
    .filter((words) => words.length >= MIN_STRIPPED_WORDS)
    .map((words) => new RegExp(words.map(escape).join('\\s+'), 'giu'))
}

/**
 * The shape of a note's id anywhere in a text, as a whole id: not the tail of a longer word (`item-deadbeef`) and not
 * the start of one (`m-3f9a1c20x`). An id is only ever written in a finding's `note` field.
 */
const NOTE_ID_IN_TEXT = /(?<![\p{L}\p{N}_-])m-[0-9a-f]{8}(?![\p{L}\p{N}_])/giu

const FIELDS = ['title', 'body', 'evidence', 'suggestion', 'fix', 'diagram'] as const

/**
 * The findings with every quoted note, and every note id, taken out of their text, and how many findings quoted a
 * note. When there are notes, a finding's `note` field is the only place an id may be; nothing is changed when there
 * are none.
 */
export function withoutQuotedNotes(
  findings: readonly Finding[],
  facts: readonly string[],
): { findings: Finding[]; changed: number } {
  if (facts.length === 0) return { findings: [...findings], changed: 0 }
  const found = patterns(facts)
  let changed = 0
  const out = findings.map((finding) => {
    let next = finding
    let quoted = false
    for (const field of FIELDS) {
      const text = finding[field]
      if (typeof text !== 'string') continue
      let cleaned = text
      for (const pattern of found) cleaned = cleaned.replace(pattern, NOTE_REMOVED)
      if (cleaned !== text) quoted = true
      cleaned = cleaned.replace(NOTE_ID_IN_TEXT, NOTE_REMOVED)
      if (cleaned !== text) next = { ...next, [field]: cleaned }
    }
    if (quoted) changed += 1
    return next
  })
  return { findings: out, changed }
}
