// The owner's notes as figures, for `prowlet memory` and the window's Memory screen. One set of functions makes every
// figure (when a note was last given to a review, how many reviews, how many findings it set aside, what it may set
// aside, whether a review reads it), so the terminal and the window cannot say different things about a note.
//
//   notes file ──► RepoNotes ─┐
//                             ├─► noteRows ──► prowlet memory  (text lines)
//   memory_use rows ─► Used ──┘             └─► GET /api/memory/<owner>/<repo>  (JSON)
//
//   record of the last review ──► repoFilesDocument  (which of the repository's own files it used; names and
//                                                     reasons only, never a file's text)
//
// Pure: nothing here reads a file or the database. Reading is `memoryStore.ts` and the store.

import { REPO_NOTES_MAX, isKnownOrigin, isoSeconds, reviewedNotes } from './memory.js'
import type { IgnoredEntry, OwnerNote, RepoNotes } from './memory.js'
import { KIND_NAMES } from './repoMemory.js'
import type { RepoMemoryRecord } from './repoMemory.js'
import { cleanText } from './views.js'
import type { NoteUse } from './watch-ports.js'

/** When each note was last given to a review, by note id; null when the state database could not be read. */
export type Used = ReadonlyMap<string, NoteUse> | null

export const USE_UNKNOWN = 'unknown (the state database could not be read)'
/** What a note says when only the newest `REPO_NOTES_MAX` of a hand-edited file's notes reach a review. */
export const NOT_GIVEN = `not given to reviews (only the newest ${REPO_NOTES_MAX} notes are)`
/** What the window says of a notes file that cannot be read as notes; the terminal's sentence names the file, this one never does. */
export const NOTES_UNREADABLE =
  'The notes for this repository could not be read as notes. Fix the file or remove it by hand; running prowlet memory <owner/repo> in a terminal says why.'
/** What the window says when the folder of notes cannot be listed. */
export const NOTES_FOLDER_UNREADABLE = 'The notes folder could not be read just now.'

export function usedMap(rows: readonly NoteUse[]): Used {
  return new Map(rows.map((row) => [row.noteId, row]))
}

/** One note as it is shown: its own fields and the figures about its use. */
export type NoteRow = {
  id: string
  fact: string
  from: string
  /** The `from` line starts with an origin this version writes. */
  knownOrigin: boolean
  written: string
  /** The words for when it was last given to a review: `never`, a time with its review count, or `USE_UNKNOWN`. */
  lastUsed: string
  /** The time it was last given to a review, when there is one. */
  lastUsedAt: string | null
  /** How many reviews were given it; null when the state database could not be read. */
  reviews: number | null
  /** How many findings it set aside; null when the state database could not be read. */
  setAside: number | null
  categories: string[] | null
  paths: string[] | null
  /** Neither categories nor paths: it may set aside a finding of any category but security, anywhere. */
  broad: boolean
  /** A review reads it: false for a note past the newest `REPO_NOTES_MAX` of a hand-edited file. */
  reachesReview: boolean
}

export function lastUsedWords(used: Used, id: string): string {
  if (used === null) return USE_UNKNOWN
  const row = used.get(id)
  return row === undefined
    ? 'never'
    : `${isoSeconds(row.lastUsedAt)} (${row.timesShown} ${row.timesShown === 1 ? 'review' : 'reviews'})`
}

/** The findings these notes have set aside between them; null when the state database could not be read. */
export function setAsideTotal(ids: readonly string[], used: Used): number | null {
  return used === null ? null : ids.reduce((sum, id) => sum + (used.get(id)?.timesSetAside ?? 0), 0)
}

/** How many findings a note has set aside, as the line that follows a note says it; empty when none or unknown. */
export function setAsideWords(count: number | null): string {
  return count === null || count === 0
    ? ''
    : ` · set aside ${count} ${count === 1 ? 'finding' : 'findings'}`
}

function rowOf(note: OwnerNote, used: Used, reaches: boolean): NoteRow {
  const row = used?.get(note.id)
  return {
    id: note.id,
    fact: note.fact,
    from: note.from,
    knownOrigin: isKnownOrigin(note.from),
    written: note.added,
    lastUsed: lastUsedWords(used, note.id),
    lastUsedAt: row === undefined ? null : isoSeconds(row.lastUsedAt),
    reviews: used === null ? null : (row?.timesShown ?? 0),
    setAside: used === null ? null : (row?.timesSetAside ?? 0),
    categories: note.categories === undefined ? null : [...note.categories],
    paths: note.paths === undefined ? null : [...note.paths],
    broad: note.categories === undefined && note.paths === undefined,
    reachesReview: reaches,
  }
}

/** The scope a note carries, as words (`categories a, b`, `paths x`); empty for a broad note. */
export function scopeWords(row: Pick<NoteRow, 'categories' | 'paths'>): string[] {
  return [
    ...(row.categories === null ? [] : [`categories ${row.categories.join(', ')}`]),
    ...(row.paths === null ? [] : [`paths ${row.paths.join(', ')}`]),
  ]
}

/** Every note of a repository in file order with its figures, and the entries the program does not use. */
export function noteRows(
  file: RepoNotes,
  used: Used,
): { rows: NoteRow[]; ignored: readonly Pick<IgnoredEntry, 'line' | 'why'>[]; capped: boolean } {
  const given = reviewedNotes(file.notes)
  const ids = new Set(given.notes.map((note) => note.id))
  return {
    rows: file.notes.map((note) => rowOf(note, used, ids.has(note.id))),
    ignored: file.ignored.map(({ line, why }) => ({ line, why })),
    capped: given.capped,
  }
}

/** The most notes one answer carries; a hand-edited file may hold thousands, and the answer must stay small. */
export const MEMORY_ROWS_MAX = 200

/** One repository's notes as `GET /api/memory/<owner>/<repo>` answers them. `files` is what the last review read of the repository's own files. */
export function memoryDocument(
  repository: string,
  file: RepoNotes,
  used: Used,
  files: RepoFilesDocument | null,
): MemoryDocument {
  const { rows, ignored, capped } = noteRows(file, used)
  // Newest first (the file's order breaks a tie, a later line first), so the notes a review is not given end up last.
  const newest = rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) =>
      a.row.written === b.row.written ? b.index - a.index : a.row.written < b.row.written ? 1 : -1,
    )
    .map(({ row }) => row)
  return {
    repository,
    notes: newest.slice(0, MEMORY_ROWS_MAX),
    omitted: Math.max(0, newest.length - MEMORY_ROWS_MAX),
    ignored: [...ignored],
    unreadable: null,
    reviewLimit: REPO_NOTES_MAX,
    capped,
    usageKnown: used !== null,
    files,
  }
}

/** The answer for a repository whose notes file cannot be read as notes. */
export function unreadableMemoryDocument(repository: string): MemoryDocument {
  return {
    repository,
    notes: [],
    omitted: 0,
    ignored: [],
    unreadable: NOTES_UNREADABLE,
    reviewLimit: REPO_NOTES_MAX,
    capped: false,
    usageKnown: true,
    files: null,
  }
}

export type MemoryDocument = {
  repository: string
  notes: NoteRow[]
  /** How many more notes the file holds than `notes` carries (the oldest ones). */
  omitted: number
  ignored: { line: number; why: IgnoredEntry['why'] }[]
  /** A sentence when the notes file cannot be read as notes; then `notes` is empty. */
  unreadable: string | null
  /** How many notes a review is given at most. */
  reviewLimit: number
  /** The file holds more notes than a review is given. */
  capped: boolean
  /** The use figures came from the state database; false when it could not be read. */
  usageKnown: boolean
  files: RepoFilesDocument | null
}

export type RepoListDocument = {
  /** A repository with a notes file; `notes` is null for one that cannot be read as notes. `setAside` is what its present notes have set aside, null when that is not known. */
  repositories: { repository: string; notes: number | null; setAside: number | null }[]
  /** A sentence when the folder could not be listed. */
  problem: string | null
}

const FILE_WORDS: Record<string, string> = {
  used: 'Used whole',
  cut: 'Used, cut at the size limit',
  'skipped-by-scan': 'Left out: the safety scan flagged it',
  'left-out': 'Left out: the size limit was already spent',
  symlink: 'Left out: not a plain file',
  submodule: 'Left out: not a plain file',
  'not-a-file': 'Left out: not a plain file',
  binary: 'Left out: not text',
  'invalid-utf8': 'Left out: not text',
  empty: 'Left out: empty',
  'too-long': 'Left out: too long to read',
  unreadable: 'Left out: git could not read it',
}
const FILE_NAME_MAX = 120

/** What the repository's own files gave one review: which were used, left out or cut, and why. Never a file's text. */
export type RepoFilesDocument = {
  /** The pull request the review was of. */
  number: number
  /** When the review's record was kept. */
  at: string
  files: { name: string; words: string; chars: number | null; leftOut: number | null }[]
}

/**
 * The files the newest review of a repository read, from its kept record; null when that review read none of them (no
 * record, or a record kept before this was recorded, or none of the five kinds in the repository).
 */
export function repoFilesDocument(
  newest: { number: number; createdAt: number; repoMemory: RepoMemoryRecord | undefined } | null,
): RepoFilesDocument | null {
  const record = newest?.repoMemory
  if (newest === null || record === undefined || !Array.isArray(record.files)) return null
  const files = record.files
    .filter((f) => f.status !== 'missing')
    .map((f) => ({
      name: cleanText(f.path ?? KIND_NAMES[f.kind] ?? 'a file', FILE_NAME_MAX),
      words:
        (f.status === 'used' && typeof f.paragraphs === 'number' && f.paragraphs > 0
          ? 'Used'
          : (FILE_WORDS[f.status] ?? 'Not used')) +
        (typeof f.paragraphs === 'number' && f.paragraphs > 0
          ? `, ${f.paragraphs} ${f.paragraphs === 1 ? 'paragraph' : 'paragraphs'} left out by the scan` +
            (Array.isArray(f.rules) && f.rules.length > 0
              ? ` (${f.rules.map((r) => cleanText(String(r), 40)).join(', ')})`
              : '')
          : '') +
        (f.status === 'skipped-by-scan' && typeof f.rule === 'string'
          ? ` (${cleanText(f.rule, 40)})`
          : ''),
      chars: typeof f.chars === 'number' ? f.chars : null,
      leftOut: typeof f.leftOut === 'number' ? f.leftOut : null,
    }))
  return { number: newest.number, at: new Date(newest.createdAt).toISOString(), files }
}
