// The owner's notes are private: a finding that repeats one word for word would put it on the pull request. Text of a
// finding that holds a note (compared without regard to case or the amount of white space) has that part replaced
// before the finding goes any further.

import type { Finding } from './findings.js'

/** What replaces a quoted note. */
export const NOTE_REMOVED = '[removed]'

const escape = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A note shorter than this many words is not stripped: its words are too common to take out of a finding. */
export const MIN_STRIPPED_WORDS = 5

/** One expression per note, matching its words with any white space between them, in any case. */
function patterns(facts: readonly string[]): RegExp[] {
  return facts
    .map((fact) =>
      fact
        .trim()
        .split(/\s+/)
        .filter((w) => w !== ''),
    )
    .filter((words) => words.length >= MIN_STRIPPED_WORDS)
    .map((words) => new RegExp(words.map(escape).join('\\s+'), 'giu'))
}

const FIELDS = ['title', 'body', 'evidence', 'suggestion', 'diagram'] as const

/** The findings with every quoted note taken out of their text, and how many findings had one. */
export function withoutQuotedNotes(
  findings: readonly Finding[],
  facts: readonly string[],
): { findings: Finding[]; changed: number } {
  const found = patterns(facts)
  if (found.length === 0) return { findings: [...findings], changed: 0 }
  let changed = 0
  const out = findings.map((finding) => {
    let next = finding
    for (const field of FIELDS) {
      const text = finding[field]
      if (typeof text !== 'string') continue
      let cleaned = text
      for (const pattern of found) cleaned = cleaned.replace(pattern, NOTE_REMOVED)
      if (cleaned !== text) next = { ...next, [field]: cleaned }
    }
    if (next !== finding) changed += 1
    return next
  })
  return { findings: out, changed }
}
