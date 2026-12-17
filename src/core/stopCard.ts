// What the pull request page's "why it needs you" card says about a review that ran and still left the pull request to
// its owner, as four labelled rows, a row left out when nothing true can be said in it:
//
//   Stopped by   the scan's hits, with where (or the reason's own sentence), and that a new review stops the same way
//   The author   what the author has seen of this commit, and the findings that stand (the page's own counts)
//   Approval     only when a standing blocker or major would have stopped an approval in every mode
//   What to do   by what stopped it
//
//   record.coverage.scan ─► readScan (untrusted) ─► stopLines ─┐
//   record's standing counts, posted kind, dismissals ─► authorSentence ─┼─► StopCard
//   record's blocking findings ─► approvalSentence ───────────┤
//   queued job on the same commit ─► again ───────────────────┘
//
// Words only, from what the review record kept, which is read as untrusted: a path is a code piece, never markup, a
// hidden character in it is shown as its mark, and no text that matched the scan is ever kept or shown. A record from
// before the scan's places were kept has none: `stopped` is empty and the page shows the notice's own sentence.

import type { ScanStop, ScanStops, SignalSource } from './pretrust.js'
import {
  MAX_SCAN_STOPS,
  PRETRUST_CODES,
  codePointLabel,
  hiddenCodeOf,
  markHidden,
} from './pretrust.js'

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

/**
 * The scan places a record kept, each read again as untrusted: an unknown source or code, or a number that is not one,
 * is dropped; at most five are kept; a hidden character in a path shows as its mark; and a code point stays only for
 * a character the scan's own table counts under the same code.
 */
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
        ? { path: markHidden(s['path'].slice(0, MAX_PATH)).replace(/[\r\n\t]+/g, ' ') }
        : {}),
      ...(naturalNumber(s['line']) && s['line'] > 0 ? { line: s['line'] } : {}),
      ...(naturalNumber(s['cp']) && hiddenCodeOf(s['cp']) === s['code'] ? { cp: s['cp'] } : {}),
    })
  }
  const listed = places.slice(0, MAX_SCAN_STOPS)
  // places the scan found but the record did not keep are counted as found; a kept place that is not valid is not
  const unkept = Math.max(0, total - signals.length)
  return listed.length === 0 ? null : { signals: listed, total: places.length + unkept }
}

/** A piece of a sentence: plain text, or a path or code that the page draws as code. */
export type Piece = string | { code: string }

export type StopCard = {
  /** "Stopped by": one line per signal that stopped the review (at most five), then how many more the scan found; empty when the record kept no places. */
  stopped: Piece[][]
  /** "The author": what the author has seen of this commit and the findings that stand; null when a Comment was posted. */
  author: string | null
  /** "Approval": the standing blockers and majors that stop an approval in every mode; null when none stands. */
  approval: string | null
  /** "What to do": null when the page's usual step stands. */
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

/** What one signal says, by what kind of code it is; every sentence has a verb. */
function lineOf(s: ScanStop): Piece[] {
  const kind = kindOf(s.code)
  const where = whereOf(s)
  if (kind === 'invisible' || kind === 'bidi') {
    const what = kind === 'bidi' ? 'A text-direction control character' : 'An invisible character'
    return [
      s.cp === undefined ? `${what} is ` : `${what} (${characterLabel(s.cp)}) is `,
      ...where,
      '.',
    ]
  }
  if (kind === 'steering') return ['A phrase aimed at an AI reviewer is ', ...where, '.']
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
  return more > 0
    ? [...lines, [`The scan found ${more} more ${more === 1 ? 'place' : 'places'}.`]]
    : lines
}

/** The text of a sentence with its code pieces as they are, for a terminal. */
export const plainOf = (pieces: readonly Piece[]): string =>
  pieces.map((p) => (typeof p === 'string' ? p : p.code)).join('')

/**
 * What to do, from what stopped the review: an escape only for a hidden character in a source line (the only place one
 * can be written as an escape); null for a scan that stopped on its size or on an error.
 */
export function todoOf(scan: ScanStops): Piece[] | null {
  const first = scan.signals.find((s) => ['invisible', 'bidi'].includes(kindOf(s.code)))
  if (first?.cp !== undefined && first.source === 'added-line') {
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

const COUNT_WORDS: readonly [string, string, string][] = [
  ['blocker', 'blocker', 'blockers'],
  ['major', 'major', 'majors'],
  ['minor', 'minor', 'minors'],
  ['question', 'question', 'questions'],
  ['nit', 'nit', 'nits'],
]

/** "1 major, 11 minors, 1 nit": the findings that stand, by severity, worst first. */
export function countsPhrase(counts: Readonly<Record<string, number>>): string {
  return COUNT_WORDS.flatMap(([key, one, many]) => {
    const n = counts[key] ?? 0
    return n === 0 ? [] : [`${n} ${n === 1 ? one : many}`]
  }).join(', ')
}

const shortSha = (sha: string): string => sha.slice(0, 7)

/** What PRowlet did earlier on the pull request, for the author's row. */
export type EarlierWork = {
  /** A review PRowlet posted on this same commit before this one. */
  sameCommit: boolean
  /** The newest review or approval PRowlet posted on another commit before this review. */
  other: { commit: string; kind: 'posted' | 'approved'; withdrawn: boolean } | null
}

export const NO_EARLIER: EarlierWork = { sameCommit: false, other: null }

/** "Its earlier review, on commit abc1234, was posted." or "Its earlier approval, on commit abc1234, was withdrawn." */
function otherSentence(other: NonNullable<EarlierWork['other']>, draft: boolean): string {
  const owner = draft ? 'PRowlet\u2019s' : 'Its'
  const what = other.kind === 'approved' ? 'approval' : 'review'
  const did = other.withdrawn ? 'withdrawn' : other.kind === 'approved' ? 'given' : 'posted'
  return `${owner} earlier ${what}, on commit ${shortSha(other.commit)}, was ${did}.`
}

/**
 * What a newer review that posted nothing says when a review was posted on its commit before it. PRowlet keeps one
 * review record for a commit, so what the posted review held is not known: the author's view of this one is not either.
 */
const SAME_COMMIT =
  'PRowlet posted a review on this commit earlier; this newer one posted nothing. The author has not seen this newer review.'

/**
 * What the author has seen of this commit, and the findings that stand: `counts` are the page's own (what the header
 * strip shows). Null after a posted Comment or approval. `earlier` is what PRowlet posted before this review.
 */
export function authorSentence(
  postedKind: string,
  counts: Readonly<Record<string, number>>,
  dismissed: number,
  earlier: EarlierWork = NO_EARLIER,
): string | null {
  if (postedKind !== 'nothing' && postedKind !== 'draft') return null
  const all = Object.values(counts).reduce((a, b) => a + b, 0)
  const inside = [countsPhrase(counts), dismissed > 0 ? `${dismissed} dismissed since` : '']
    .filter((x) => x !== '')
    .join('; ')
  const draft = postedKind === 'draft'
  const first = draft
    ? all === 0
      ? dismissed > 0
        ? `The findings were all dismissed since; the author has not seen the private draft.`
        : 'The private draft holds no findings; the author has seen nothing.'
      : `The findings (${inside}) are in your private draft; the author has not seen it.`
    : all === 0
      ? dismissed > 0
        ? 'PRowlet posted nothing on this commit, and its findings were all dismissed since.'
        : 'PRowlet posted nothing on this commit, and the review found nothing to flag.'
      : earlier.sameCommit
        ? SAME_COMMIT
        : `PRowlet posted nothing on this commit. Its findings (${inside}) are only here.`
  const same =
    earlier.sameCommit && draft ? 'PRowlet also posted a review on this commit earlier.' : null
  return [first, same, earlier.other === null ? null : otherSentence(earlier.other, draft)]
    .filter((x) => x !== null)
    .join(' ')
}

/** "The 1 major would have stopped an approval too.": only the findings that stop an approval in every mode; null when none stands. */
export function approvalSentence(blocking: { blocker: number; major: number }): string | null {
  const parts = [
    blocking.blocker > 0
      ? `${blocking.blocker} ${blocking.blocker === 1 ? 'blocker' : 'blockers'}`
      : null,
    blocking.major > 0 ? `${blocking.major} ${blocking.major === 1 ? 'major' : 'majors'}` : null,
  ].filter((x) => x !== null)
  return parts.length === 0
    ? null
    : `The ${parts.join(' and ')} would have stopped an approval too.`
}
