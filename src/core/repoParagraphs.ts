// What the safety scan does with a repository's own instruction file: a steering hit leaves out the paragraph it is in,
// not the whole file. Anything the scan cannot place, and every hidden-character or limit hit, still refuses the file.
//
//   text ──► scan ──clean──► kept whole
//             │ steering hit at line N
//             ▼
//      cut the text into paragraphs (blank-line blocks, fenced blocks, list items with their continuation lines,
//      table rows, headings, HTML comments); find the one holding line N
//             │   that paragraph alone still hits ─► leave it out
//             │   only with the next paragraph    ─► leave both out
//             │   neither                         ─► refuse the file
//             ▼
//      each paragraph left out becomes one fixed marker line; the text as it will be shown is scanned again
//      (so text that only steers once a paragraph is gone is caught), up to `MAX_ROUNDS` times, and once more with
//      the marker lines taken out (so two halves of an order that the marker only separates are caught)
//
//   Refused instead: a hidden character or a limit hit (never placed), more than `MAX_PARAGRAPHS` paragraphs, more than
//   a quarter of the file, a hit with no line, or one that sits in the marker itself.
//
// The result names rule codes and a count, never any text of the paragraphs.

import { scanPreTrust } from './pretrust.js'

/** The line shown where a paragraph was left out. It says where, never what. */
export const LEFT_OUT_MARKER = '[PRowlet left a paragraph out here: its safety scan flagged it]'

/** Most paragraphs that may be left out of one file before the whole file is. */
export const MAX_PARAGRAPHS = 5
/** The share of a file's characters that may be left out before the whole file is. */
export const MAX_SHARE = 0.25
/** Scans of the text as it will be shown. */
const MAX_ROUNDS = MAX_PARAGRAPHS + 1

export type RepoFileScan =
  | { kind: 'clean'; text: string }
  /** `text` is what is shown, a marker line where each of `paragraphs` was; `codes` are the rules that fired. */
  | { kind: 'cut'; text: string; paragraphs: number; codes: string[] }
  | { kind: 'refused'; code: string }

type Unit = { start: number; end: number }

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/
const TABLE_ROW = /^\s*\|/
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
const COMMENT_OPEN = /^\s*<!--/

function isBlank(line: string): boolean {
  return line.trim() === ''
}

/** Lines that start a unit of their own, so a paragraph before them ends. */
function startsUnit(line: string): boolean {
  return (
    FENCE_OPEN.test(line) ||
    HEADING.test(line) ||
    TABLE_ROW.test(line) ||
    LIST_ITEM.test(line) ||
    (COMMENT_OPEN.test(line) && !line.includes('-->'))
  )
}

/** The units of a text: line ranges (0-based, inclusive), blank lines belonging to none. */
export function unitsOf(lines: readonly string[]): Unit[] {
  const units: Unit[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (isBlank(line)) {
      i++
      continue
    }
    const fence = FENCE_OPEN.exec(line)
    if (fence !== null) {
      const mark = fence[1]![0]!
      const closing = new RegExp(`^ {0,3}\\${mark}{${fence[1]!.length},}\\s*$`)
      let j = i + 1
      while (j < lines.length && !closing.test(lines[j]!)) j++
      const end = Math.min(j, lines.length - 1)
      units.push({ start: i, end })
      i = end + 1
      continue
    }
    if (COMMENT_OPEN.test(line) && !line.includes('-->')) {
      let j = i + 1
      while (j < lines.length && !lines[j]!.includes('-->')) j++
      const end = Math.min(j, lines.length - 1)
      units.push({ start: i, end })
      i = end + 1
      continue
    }
    if (HEADING.test(line) || TABLE_ROW.test(line)) {
      units.push({ start: i, end: i })
      i++
      continue
    }
    // A list item or a plain paragraph: its own line, then every following line up to a blank one or the next unit.
    let j = i + 1
    while (j < lines.length && !isBlank(lines[j]!) && !startsUnit(lines[j]!)) j++
    units.push({ start: i, end: j - 1 })
    i = j
  }
  return units
}

/** The text as the model would read it if the marker lines were not there: the pieces on both sides run together. */
function withoutMarkers(text: string): string {
  return text
    .split('\n')
    .filter((line) => line !== LEFT_OUT_MARKER)
    .join('\n')
}

type Scan = { hit: boolean; signals: { kind: string; code: string; line?: number }[] }

function scanOne(text: string): Scan {
  return scanPreTrust({ title: '', body: '', commitMessages: [], diff: '', repoMemory: text })
}

/**
 * Scans a repository file's text and leaves out the paragraphs that steer. `scan` is injectable so a test can count
 * calls; it defaults to the real scan of a repository file.
 */
export function scanRepoFile(text: string, scan: (text: string) => Scan = scanOne): RepoFileScan {
  let shown = text
  let paragraphs = 0
  let removed = 0
  const codes: string[] = []
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const result = scan(shown)
    if (!result.hit) {
      if (paragraphs === 0) return { kind: 'clean', text: shown }
      const joined = withoutMarkers(shown)
      const closed = scan(joined)
      return closed.hit
        ? { kind: 'refused', code: closed.signals[0]?.code ?? 'scan-error' }
        : { kind: 'cut', text: shown, paragraphs, codes }
    }
    const first = result.signals[0]?.code ?? 'scan-error'
    // A hidden character, a limit or a failed scan is never a paragraph: the file is refused.
    if (result.signals.some((s) => s.kind !== 'steering' || s.line === undefined)) {
      return {
        kind: 'refused',
        code: result.signals.find((s) => s.kind !== 'steering')?.code ?? first,
      }
    }
    const lines = shown.split('\n')
    const units = unitsOf(lines)
    const flagged = new Map<number, string[]>()
    for (const s of result.signals) {
      const at = units.findIndex((u) => u.start <= s.line! - 1 && s.line! - 1 <= u.end)
      if (at < 0) return { kind: 'refused', code: first }
      flagged.set(at, [...(flagged.get(at) ?? []), s.code])
    }
    if (paragraphs + flagged.size > MAX_PARAGRAPHS) return { kind: 'refused', code: first }
    const out = new Set<number>()
    for (const [at, found] of flagged) {
      const unit = units[at]!
      const slice = (a: Unit, b: Unit): string => lines.slice(a.start, b.end + 1).join('\n')
      if (scan(slice(unit, unit)).hit) {
        out.add(at)
      } else if (at + 1 < units.length && scan(slice(unit, units[at + 1]!)).hit) {
        out.add(at)
        out.add(at + 1)
      } else {
        return { kind: 'refused', code: first }
      }
      for (const code of found) if (!codes.includes(code)) codes.push(code)
    }
    if (paragraphs + out.size > MAX_PARAGRAPHS) return { kind: 'refused', code: first }
    for (const at of out) {
      const unit = units[at]!
      const unitText = lines.slice(unit.start, unit.end + 1).join('\n')
      // The one marker check: a flagged marker, or a marker taken along with its neighbour, is never cut.
      if (unitText === LEFT_OUT_MARKER) return { kind: 'refused', code: first }
      removed += unitText.length
    }
    if (removed > text.length * MAX_SHARE) return { kind: 'refused', code: first }
    paragraphs += out.size
    const startsAt = new Map<number, number>()
    for (const at of out) startsAt.set(units[at]!.start, units[at]!.end)
    const next: string[] = []
    for (let i = 0; i < lines.length; i++) {
      const end = startsAt.get(i)
      if (end !== undefined) {
        next.push(LEFT_OUT_MARKER)
        i = end
      } else {
        next.push(lines[i]!)
      }
    }
    shown = next.join('\n')
  }
  // Still flagged after the last round: not placed.
  const last = scan(shown)
  if (last.hit) return { kind: 'refused', code: last.signals[0]?.code ?? 'scan-error' }
  const closed = scan(withoutMarkers(shown))
  return closed.hit
    ? { kind: 'refused', code: closed.signals[0]?.code ?? 'scan-error' }
    : { kind: 'cut', text: shown, paragraphs, codes }
}
