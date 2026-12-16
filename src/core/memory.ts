// The owner's notes about a repository, as plain text: the file format, the checks every note passes and the
// fixed sentences for what can be refused. Pure: reading and writing the files is `memoryStore.ts` through the
// profile port.
//
//   profile/repos/acme__api.md                  repo: acme/api
//                                               <blank>
//                                               ## m-3f9a1c20
//                                               fact: SQL migrations are applied by hand before the code deploys.
//                                               from: remember
//                                               added: 2026-12-11T18:02:11Z
//
// A note may also carry `categories: correctness, reliability` and `paths: src/models/**, *.sql`: the finding
// categories and file globs it may set a finding aside for (see noteAside.ts). Neither is written by a command; the
// owner types them. A note whose categories name security is not used.
//
// A file the owner edits by hand never crashes a command: a note that does not parse, or has no `from` line, is
// set aside as "ignored" and its text kept (it moves after the notes); a file without its `repo:` first line is "unreadable" and
// never rewritten.

import { REPO_NAME } from './config.js'
import { CATEGORIES } from './findings.js'
import type { Category } from './findings.js'

/** A note holds up to this many characters. */
export const NOTE_MAX_CHARS = 500
/** A repository holds up to this many notes. */
export const REPO_NOTES_MAX = 50
/** A profile file is read only up to this size; a larger one is "unreadable". */
export const NOTES_FILE_MAX_CHARS = 1_000_000
/** How long a `from` line may be. */
export const FROM_MAX_CHARS = 200

export type OwnerNote = {
  /** `m-` and eight hex digits. */
  id: string
  /** The owner's own words, one line, as given. */
  fact: string
  /** The owner action it came from, such as `remember`. */
  from: string
  /** When it was written, as `2026-12-11T18:02:11Z`. */
  added: string
  /** The finding categories the note may set aside; absent means any category but security. Never holds `security`. */
  categories?: readonly Category[]
  /** The file globs (`*` within a folder, `**` across folders) the note may set aside findings in; absent means any file. */
  paths?: readonly string[]
}

/** An entry in the file the program does not use and writes back as it found it. */
export type IgnoredEntry = {
  /** The line of the file its `## ` heading is on, from 1. */
  line: number
  why: 'no provenance' | 'not a valid note' | 'names security'
  /** The entry's own text, kept so a rewrite loses nothing. */
  raw: string
}

export type RepoNotes = { repo: string; notes: OwnerNote[]; ignored: IgnoredEntry[] }

export type ParsedNotes =
  | { kind: 'ok'; file: RepoNotes }
  /** No `repo:` first line, text before the first note, or a file too large; `why` says which, for the owner. */
  | { kind: 'unreadable'; why: string }
  /** The file names another repository than the one it was looked up for. */
  | { kind: 'other-repo'; repo: string }

const NOTE_ID = /^m-[0-9a-f]{8}$/
const FIELD = /^(fact|from|added|categories|paths):[ \t]*(.*)$/
const ADDED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
// What a note and a `from` line cannot hold, because it is invisible or looks like something else: control characters
// (line breaks included), format characters (zero-width and bidirectional marks), line and paragraph separators, any
// space but the plain one, variation selectors, the combining grapheme joiner and the blank Hangul and braille fillers.
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u180B-\u180D\u034F\u115F\u1160\u3164\uFFA0\u2800]|(?!\u0020)\p{Zs}/u
/** How many categories and path globs a note may name, and how long a glob may be. */
export const SCOPE_MAX_ITEMS = 10
export const GLOB_MAX_CHARS = 200

/** The categories a scope line names, or why it is not usable: it holds one that is unknown, or `security`. */
function readCategories(
  text: string,
): { ok: true; list: Category[] } | { ok: false; why: IgnoredEntry['why'] } {
  const words = text
    .split(',')
    .map((word) => word.trim())
    .filter((word) => word !== '')
  if (words.length === 0 || words.length > SCOPE_MAX_ITEMS)
    return { ok: false, why: 'not a valid note' }
  if (words.includes('security')) return { ok: false, why: 'names security' }
  const list: Category[] = []
  for (const word of words) {
    const category = CATEGORIES.find((candidate) => candidate === word)
    if (category === undefined) return { ok: false, why: 'not a valid note' }
    if (!list.includes(category)) list.push(category)
  }
  return { ok: true, list }
}

/** The globs a paths line names, or null when it is empty, too long or holds a character a note cannot. */
function readPaths(text: string): string[] | null {
  const globs = text
    .split(',')
    .map((glob) => glob.trim())
    .filter((glob) => glob !== '')
  if (globs.length === 0 || globs.length > SCOPE_MAX_ITEMS) return null
  for (const glob of globs) {
    if (glob.length > GLOB_MAX_CHARS || HIDDEN.test(glob) || glob.startsWith('/')) return null
  }
  return [...new Set(globs)]
}

/** Where a note may come from: the first word of its `from` line. */
export const KNOWN_ORIGINS: readonly string[] = ['remember', 'dismiss-finding']

export const NOTE_ID_PATTERN = NOTE_ID

/** `acme/api` as a lower-case key, or null when it is not a plain `owner/name`. */
export function repoKey(text: string): string | null {
  if (!REPO_NAME.test(text)) return null
  if (text.split('/').some((part) => part === '.' || part === '..')) return null
  return text.toLowerCase()
}

/**
 * The file a repository's notes live in: `acme__api.md`. An owner name cannot hold an underscore, so the first
 * double underscore always ends it and no two repositories share a file (`a-b/c` is `a-b__c.md`, `a/b-c` is
 * `a__b-c.md`).
 */
export function repoFileName(repo: string): string {
  const [owner = '', name = ''] = repo.split('/')
  return `${owner}__${name}.md`
}

/** The repository a file name stands for, or null when it is not a name `repoFileName` makes. */
export function repoOfFileName(name: string): string | null {
  const m = /^([^_]+)__(.+)\.md$/.exec(name)
  if (m === null) return null
  return repoKey(`${m[1]}/${m[2]}`)
}

const NO_HEADER = 'its first line must be "repo: owner/name"'
const TEXT_BEFORE_NOTES = 'there is text before the first note'
const TOO_LARGE = `it is over ${NOTES_FILE_MAX_CHARS.toLocaleString('en-US')} characters`

export const SENTENCES = {
  empty: 'a note cannot be empty',
  tooLong: `a note holds up to ${NOTE_MAX_CHARS} characters`,
  hidden: 'a note cannot hold control or hidden characters (a line break included)',
  hiddenAt: (codePoint: number, position: number): string =>
    `a note cannot hold the control or hidden character U+${codePoint
      .toString(16)
      .toUpperCase()
      .padStart(4, '0')} at character ${position} (a line break included)`,
  noProvenance: 'a note needs to say where it came from',
  noFreeId: 'a free note id could not be made; try again',
  notWatched: (repo: string): string =>
    `${repo} is not on the allow-list; add it under [repos] in config.toml first`,
  tooMany: (repo: string): string =>
    `${repo} already has ${REPO_NOTES_MAX} notes; remove one first with prowlet memory remove <id>`,
  unreadable: (name: string, why: string = NO_HEADER): string =>
    `profile/repos/${name} could not be read as notes (${why}); fix or remove it by hand`,
  ambiguousId: (id: string, names: readonly string[]): string =>
    `${id} is in more than one file (${names.join(', ')}); remove one of them by hand`,
  noSuchNote: (id: string, unusable: readonly string[]): string =>
    `no note ${id}; see prowlet memory <owner/repo>` +
    (unusable.length === 0 ? '' : ` (could not be read: ${unusable.join(', ')})`),
  otherRepo: (name: string): string =>
    `profile/repos/${name} belongs to another repository, so it is not used`,
} as const

const PICTOGRAPH = /\p{Extended_Pictographic}/u
const LETTER_OR_MARK = /[\p{L}\p{M}]/u
const LATIN = /\p{Script=Latin}/u
/** Spaces that come from pasted text, formatted times and Japanese input; they become a plain space. */
const LOOK_ALIKE_SPACES = /[\u00A0\u202F\u3000]/g

/**
 * The position (counting characters, from 1) and code point of the first character a note cannot hold, or null. A
 * character that would be refused is let through when it does what it is for: one variation selector straight after a
 * pictograph, a zero-width joiner between two pictographs (a selector may sit before it), and a zero-width non-joiner
 * between two letters of a script other than Latin (Persian spelling, for one).
 */
function firstHidden(text: string): { codePoint: number; position: number } | null {
  const characters = Array.from(text)
  for (let i = 0; i < characters.length; i += 1) {
    const c = characters[i] as string
    if (!HIDDEN.test(c)) continue
    const before = characters[i - 1] ?? ''
    const after = characters[i + 1] ?? ''
    const code = c.codePointAt(0) as number
    const allowed =
      ((code === 0xfe0f || code === 0xfe0e) && PICTOGRAPH.test(before)) ||
      (code === 0x200d &&
        (PICTOGRAPH.test(before) || before === '\uFE0F') &&
        PICTOGRAPH.test(after)) ||
      (code === 0x200c &&
        LETTER_OR_MARK.test(before) &&
        /\p{L}/u.test(after) &&
        !LATIN.test(before) &&
        !LATIN.test(after))
    if (!allowed) return { codePoint: code, position: i + 1 }
  }
  return null
}

/**
 * The note's text as it will be stored (trimmed; no-break, narrow no-break and ideographic spaces made plain), or the
 * sentence that says why not. The 500-character limit counts Unicode code points.
 */
export function checkFact(
  text: string,
): { ok: true; fact: string } | { ok: false; sentence: string } {
  const fact = text.replace(LOOK_ALIKE_SPACES, ' ').trim()
  if (fact === '') return { ok: false, sentence: SENTENCES.empty }
  const hidden = firstHidden(fact)
  if (hidden !== null) {
    return { ok: false, sentence: SENTENCES.hiddenAt(hidden.codePoint, hidden.position) }
  }
  if (Array.from(fact).length > NOTE_MAX_CHARS) return { ok: false, sentence: SENTENCES.tooLong }
  return { ok: true, fact }
}

/** Whether a `from` line starts with an origin the program writes. */
export function isKnownOrigin(from: string): boolean {
  return KNOWN_ORIGINS.includes(from.split(' ')[0] ?? '')
}

/** What a `from` line must look like to be read: one clean line. Whether the program writes it is `isKnownOrigin`. */
export function checkProvenance(
  text: string,
): { ok: true; from: string } | { ok: false; sentence: string } {
  const from = text.trim()
  if (from === '' || from.length > FROM_MAX_CHARS || HIDDEN.test(from)) {
    return { ok: false, sentence: SENTENCES.noProvenance }
  }
  return { ok: true, from }
}

/** The origin a new note is written with, or the sentence that says why not: a clean line that starts with an origin the program writes. */
export function checkNewProvenance(
  text: string,
): { ok: true; from: string } | { ok: false; sentence: string } {
  const read = checkProvenance(text)
  return read.ok && isKnownOrigin(read.from)
    ? read
    : { ok: false, sentence: SENTENCES.noProvenance }
}

/**
 * The notes a review is given out of everything a repository holds: all of them up to `REPO_NOTES_MAX`, else the
 * newest by `added` (a later line wins a tie), kept in file order; `capped` says some were left out.
 */
export function reviewedNotes(all: readonly OwnerNote[]): { notes: OwnerNote[]; capped: boolean } {
  if (all.length <= REPO_NOTES_MAX) return { notes: [...all], capped: false }
  const notes = all
    .map((note, index) => ({ note, index }))
    .sort((a, b) =>
      a.note.added === b.note.added ? b.index - a.index : a.note.added < b.note.added ? 1 : -1,
    )
    .slice(0, REPO_NOTES_MAX)
    .sort((a, b) => a.index - b.index)
    .map((x) => x.note)
  return { notes, capped: true }
}

/** `2026-12-11T18:02:11Z` for a time in milliseconds. */
export function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** A new id from the injected random source that is not in `taken`; null after twenty draws. */
export function mintId(rng: { next(): number }, taken: ReadonlySet<string>): string | null {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let hex = ''
    for (let i = 0; i < 8; i += 1) hex += Math.floor(rng.next() * 16).toString(16)
    const id = `m-${hex}`
    if (NOTE_ID.test(id) && !taken.has(id)) return id
  }
  return null
}

type Block = { line: number; lines: string[] }

/** One entry as a note, or why it is not one. */
function readEntry(
  block: Block,
  seen: ReadonlySet<string>,
): { note: OwnerNote } | { why: IgnoredEntry['why'] } {
  const id = (block.lines[0] ?? '').replace(/^##[ \t]*/, '').trim()
  if (!NOTE_ID.test(id) || seen.has(id)) return { why: 'not a valid note' }
  const fields = new Map<string, string>()
  for (const line of block.lines.slice(1)) {
    if (line.trim() === '') continue
    const m = FIELD.exec(line)
    if (m === null || fields.has(m[1] as string)) return { why: 'not a valid note' }
    fields.set(m[1] as string, (m[2] as string).trim())
  }
  const from = fields.get('from')
  if (from === undefined || !checkProvenance(from).ok) return { why: 'no provenance' }
  const fact = checkFact(fields.get('fact') ?? '')
  const added = fields.get('added') ?? ''
  if (!fact.ok || fact.fact !== fields.get('fact') || !ADDED.test(added)) {
    return { why: 'not a valid note' }
  }
  const note: OwnerNote = { id, fact: fact.fact, from, added }
  const categories = fields.get('categories')
  if (categories !== undefined) {
    const read = readCategories(categories)
    if (!read.ok) return { why: read.why }
    note.categories = read.list
  }
  const paths = fields.get('paths')
  if (paths !== undefined) {
    const read = readPaths(paths)
    if (read === null) return { why: 'not a valid note' }
    note.paths = read
  }
  return { note }
}

/**
 * Reads a notes file. `expected` is the repository the file was looked up for (null when it is read by its own
 * header); a file that names another repository is not read. Never throws.
 */
export function parseRepoNotes(text: string, expected: string | null): ParsedNotes {
  if (text.length > NOTES_FILE_MAX_CHARS) return { kind: 'unreadable', why: TOO_LARGE }
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  let at = 0
  while (at < lines.length && (lines[at] as string).trim() === '') at += 1
  const header = /^repo:[ \t]*(\S+)[ \t]*$/.exec(lines[at] ?? '')
  const repo = header === null ? null : repoKey(header[1] as string)
  if (repo === null) return { kind: 'unreadable', why: NO_HEADER }
  if (expected !== null && repo !== expected) return { kind: 'other-repo', repo }

  const blocks: Block[] = []
  for (let i = at + 1; i < lines.length; i += 1) {
    const line = lines[i] as string
    if (line.startsWith('##')) blocks.push({ line: i + 1, lines: [line] })
    else if (blocks.length > 0) (blocks[blocks.length - 1] as Block).lines.push(line)
    else if (line.trim() !== '') return { kind: 'unreadable', why: TEXT_BEFORE_NOTES }
  }

  const notes: OwnerNote[] = []
  const ignored: IgnoredEntry[] = []
  const seen = new Set<string>()
  for (const block of blocks) {
    const read = readEntry(block, seen)
    if ('note' in read) {
      notes.push(read.note)
      seen.add(read.note.id)
    } else {
      const raw = block.lines.join('\n').replace(/\s+$/, '')
      ignored.push({ line: block.line, why: read.why, raw })
    }
  }
  return { kind: 'ok', file: { repo, notes, ignored } }
}

/** The file's text: the notes in order, then the ignored entries exactly as they were. */
export function serializeRepoNotes(file: RepoNotes): string {
  const parts = [`repo: ${file.repo}`]
  for (const note of file.notes) {
    const scope = [
      ...(note.categories === undefined ? [] : [`categories: ${note.categories.join(', ')}`]),
      ...(note.paths === undefined ? [] : [`paths: ${note.paths.join(', ')}`]),
    ]
    parts.push(
      [
        `## ${note.id}`,
        `fact: ${note.fact}`,
        `from: ${note.from}`,
        `added: ${note.added}`,
        ...scope,
      ].join('\n'),
    )
  }
  for (const entry of file.ignored) parts.push(entry.raw)
  return `${parts.join('\n\n')}\n`
}
