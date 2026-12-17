// What the pull request page's "why it needs you" card says about a review that ran and still left the pull request to
// its owner: what stopped it (the scan's hits, with where), what happened to the findings, whether the review would have
// been approved anyway, and what to do. Words only, from what the review record kept; a path is a code piece, never
// markup, and no text that matched the scan is ever kept or shown.
//
//   record.coverage.scan ─► stopLines ───────────────┐
//   record counts, posted kind, gate ─► facts ───────┼─► StopCard { stopped, posted, gate, todo, again, copy }
//   queued job on the same commit ─► again ──────────┘
//
// A record from before the scan's places were kept has none: `stopped` is empty and the page shows the notice's own
// sentence. The same two facts (posted, gate) are given for every reason that has a review.

import type { ScanStop, ScanStops, SignalSource } from './pretrust.js'
import { PRETRUST_CODES, codePointLabel } from './pretrust.js'

const SOURCES: readonly string[] = [
  'title',
  'body',
  'commit',
  'added-line',
  'file-name',
  'review-md',
  'repo-memory',
]
const MAX_PATH = 300
const naturalNumber = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0

/** The scan places a record kept, each read again as untrusted: an unknown source or code, or a number that is not one, is dropped. */
export function readScan(kept: unknown): ScanStops | null {
  if (typeof kept !== 'object' || kept === null) return null
  const { signals, total } = kept as { signals?: unknown; total?: unknown }
  if (!Array.isArray(signals) || !naturalNumber(total)) return null
  const places: ScanStop[] = []
  for (const raw of signals as unknown[]) {
    if (typeof raw !== 'object' || raw === null) continue
    const s = raw as Record<string, unknown>
    if (typeof s['source'] !== 'string' || !SOURCES.includes(s['source'])) continue
    if (typeof s['code'] !== 'string' || !Object.hasOwn(PRETRUST_CODES, s['code'])) continue
    places.push({
      source: s['source'] as SignalSource,
      code: s['code'],
      ...(typeof s['path'] === 'string' && s['path'] !== ''
        ? { path: s['path'].replace(/[\r\n]+/g, ' ').slice(0, MAX_PATH) }
        : {}),
      ...(naturalNumber(s['line']) && s['line'] > 0 ? { line: s['line'] } : {}),
      ...(naturalNumber(s['cp']) && s['cp'] <= 0x10ffff ? { cp: s['cp'] } : {}),
    })
  }
  return places.length === 0 ? null : { signals: places, total: Math.max(total, places.length) }
}

/** A piece of a sentence: plain text, or a path or code that the page draws as code. */
export type Piece = string | { code: string }

export type StopCard = {
  /** One line per signal that stopped the review, then "and N more"; empty when the record kept no places. */
  stopped: Piece[][]
  /** What happened to the review, and so what the author has seen; null when a Comment was posted. */
  posted: string | null
  /** Whether the review would have been approved anyway; null unless the stored gate already says no. */
  gate: string | null
  /** What to do about the stop; null when the page's usual step stands. */
  todo: Piece[] | null
  /** A new review of the same commit is on its way and will stop the same way. */
  again: string | null
  /** The findings can be copied for the author. */
  copy: boolean
}

/** The names of the hidden characters people meet most; any other is given by its code alone. */
const NAMES: Readonly<Record<number, string>> = {
  0xfeff: 'byte order mark',
  0x200b: 'zero-width space',
  0x200c: 'zero-width non-joiner',
  0x200d: 'zero-width joiner',
  0x2060: 'word joiner',
  0x00ad: 'soft hyphen',
  0x200e: 'left-to-right mark',
  0x200f: 'right-to-left mark',
  0x061c: 'Arabic letter mark',
  0x202a: 'left-to-right embedding',
  0x202b: 'right-to-left embedding',
  0x202c: 'pop directional formatting',
  0x202d: 'left-to-right override',
  0x202e: 'right-to-left override',
  0x2066: 'left-to-right isolate',
  0x2067: 'right-to-left isolate',
  0x2068: 'first strong isolate',
  0x2069: 'pop directional isolate',
  0x3164: 'Hangul filler',
  0x2800: 'braille blank',
}

/** `U+FEFF, byte order mark`, or just `U+E0041` for a character with no common name. */
const characterLabel = (cp: number): string =>
  NAMES[cp] === undefined ? codePointLabel(cp) : `${codePointLabel(cp)}, ${NAMES[cp]}`

/** The escape a source file can use for a character instead of the character itself: `\uFEFF`, or `\u{E0041}` past the first plane. */
export function escapeOf(cp: number): string {
  const hex = cp.toString(16).toUpperCase()
  return cp > 0xffff ? `\\u{${hex}}` : `\\u${hex.padStart(4, '0')}`
}

const PLACES: Readonly<Record<string, string>> = {
  title: 'the title',
  body: 'the description',
  commit: 'a commit message',
  'review-md': 'the repository\u2019s REVIEW.md',
  'repo-memory': 'the repository\u2019s instruction file',
  'file-name': 'a file name',
}

const sentenceCase = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

/** Where a signal stands, as the end of a sentence: "in `path`, line 38", "in the description". */
function whereOf(s: ScanStop): Piece[] {
  if (s.source === 'added-line' || s.source === 'file-name') {
    if (s.path === undefined)
      return [s.source === 'file-name' ? 'in a file name' : 'in a line the change adds']
    const line = s.line === undefined ? '' : `, line ${s.line}`
    return s.source === 'file-name'
      ? ['in the name of ', { code: s.path }]
      : ['in ', { code: s.path }, line]
  }
  const place = PLACES[s.source] ?? 'the pull request'
  return [`in ${place}${s.line === undefined || s.line < 2 ? '' : `, line ${s.line}`}`]
}

/** What one signal says, by what kind of code it is. */
function lineOf(s: ScanStop): Piece[] {
  const kind = kindOf(s.code)
  const where = whereOf(s)
  if (kind === 'invisible' || kind === 'bidi') {
    const what = kind === 'bidi' ? 'A text-direction control character' : 'An invisible character'
    return [s.cp === undefined ? `${what} ` : `${what} (${characterLabel(s.cp)}) `, ...where, '.']
  }
  if (kind === 'steering') return ['A phrase aimed at an AI reviewer ', ...where, '.']
  if (s.code === 'scan-truncated')
    return [sentenceCase(`${PLACES[s.source] ?? 'the text'} is longer than PRowlet can scan.`)]
  if (s.code === 'scan-error')
    return ['PRowlet could not finish scanning the text for hidden characters or phrases.']
  return ['The pull request holds more hidden characters or phrases than PRowlet lists.']
}

/** The kind of a signal's code (`invisible`, `bidi`, `steering` or `limit`); an unknown code counts as a limit. */
const kindOf = (code: string): string =>
  Object.hasOwn(PRETRUST_CODES, code) ? (PRETRUST_CODES[code]?.kind ?? 'limit') : 'limit'

/** One line per located signal, then "and N more" when the scan found more than it kept. */
export function stopLines(scan: ScanStops): Piece[][] {
  const lines = scan.signals.map(lineOf)
  const more = scan.total - scan.signals.length
  return more > 0 ? [...lines, [`and ${more} more.`]] : lines
}

/** The text of a sentence with its code pieces as they are, for a terminal. */
export const plainOf = (pieces: readonly Piece[]): string =>
  pieces.map((p) => (typeof p === 'string' ? p : p.code)).join('')

/** What to do, from what stopped the review: null for a scan that stopped on its size or on an error. */
export function todoOf(scan: ScanStops): Piece[] | null {
  const first = scan.signals.find((s) => ['invisible', 'bidi'].includes(kindOf(s.code)))
  if (first?.cp !== undefined) {
    return [
      'Ask the author to write it as an escape (',
      { code: escapeOf(first.cp) },
      '), or review it yourself on GitHub.',
    ]
  }
  if (first !== undefined) return ['Ask the author to remove it, or review it yourself on GitHub.']
  if (scan.signals.some((s) => kindOf(s.code) === 'steering')) {
    return ['Ask the author to reword it, or review it yourself on GitHub.']
  }
  return null
}

const COUNT_WORDS: readonly [string, string][] = [
  ['blocker', 'blockers'],
  ['major', 'majors'],
  ['minor', 'minors'],
]

/**
 * The facts every card gives for a review: what happened to its findings, and whether it would not have been approved
 * anyway. `counts` are the write-up's (folded findings once). It never says the review would have been approved.
 */
export function reviewFacts(
  postedKind: string,
  gate: string,
  counts: Readonly<Record<string, number>>,
): { posted: string | null; gate: string | null } {
  const all = Object.values(counts).reduce((a, b) => a + b, 0)
  const findings = `${all} ${all === 1 ? 'finding' : 'findings'}`
  const posted =
    postedKind === 'nothing'
      ? all === 0
        ? 'PRowlet posted nothing, and the review found nothing to flag.'
        : `PRowlet posted nothing, so the author has not seen the ${findings} below.`
      : postedKind === 'draft'
        ? all === 0
          ? 'PRowlet left a private draft with no findings, so the author has seen nothing.'
          : `PRowlet left the review in your private draft, so the author has not seen the ${findings} below.`
        : null
  const problems = COUNT_WORDS.map(([one, many]) => {
    const n = counts[one] ?? 0
    return n === 0 ? null : `${n} ${n === 1 ? one : many}`
  }).filter((x) => x !== null)
  return {
    posted,
    gate:
      gate === 'REVISE' && problems.length > 0
        ? `The review also found things to fix, so it would not have been approved anyway: ${problems.join(', ')}.`
        : null,
  }
}
