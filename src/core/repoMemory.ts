// The repository's own instruction files as context for the finders: `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING` and
// readme at the root, and `.github/CONTRIBUTING.md`, read at the tip of the default branch. This module is the
// pure half: which names count, what a file's raw text may become, how the files share one size budget, and the
// record of what happened to each. The git reads are in `ports/repoMemoryRead.ts`.
//
//   default branch tip ──ls-tree (root, .github/)──► pickFiles: one file per kind, by name and extension
//        │   a listing git could not give ─► its kinds are `unreadable`, the review goes on
//        ▼  in fill order (AGENTS, CLAUDE, CONTRIBUTING, .github/CONTRIBUTING, readme), each file:
//   symlink / submodule / other mode ─► no text     binary / invalid UTF-8 / empty ─► no text     past the scan's size ─► too long
//        │   a read git failed ─► `unreadable`, the review goes on
//        ▼  scanRepoFile: a steering hit leaves out that paragraph only (the count and the rule codes are kept, never the
//        │  text); a hidden character, a limit, or too much flagged ─► file skipped (its rule code is kept)
//   text ──► the budget (`prompt_repo_memory_chars`, all files together)
//        │      fits ─► used        crosses ─► cut there, marked          budget already spent ─► left out, named
//        ▼
//   RepoMemory { files: the text the finders see, record: what happened to every file }
//   (nothing at all when none of the five kinds is in the tip)
//
// Repository text never sets a finding aside: the set-aside function takes owner notes only, and a `RepoMemory` is a
// different type with no id a finder could cite.

import { headOf, inspectBlob, isRegular } from './gitText.js'
import type { TreeEntry } from './gitText.js'
import { PRETRUST_CODES } from './pretrust.js'
import { scanRepoFile } from './repoParagraphs.js'
import { formatCount } from './usage.js'

/** The kinds of file, in the order they fill the budget: the readme is last, being usually the largest. */
const REPO_MEMORY_KINDS = [
  'agents',
  'claude',
  'contributing',
  'github-contributing',
  'readme',
] as const
export type RepoMemoryKind = (typeof REPO_MEMORY_KINDS)[number]

/** How a file ended up: used whole or cut, or why it gave no text. */
type RepoMemoryStatus =
  | 'used'
  | 'cut'
  | 'skipped-by-scan'
  | 'symlink'
  | 'submodule'
  | 'binary'
  | 'invalid-utf8'
  | 'empty'
  | 'too-long'
  | 'missing'
  | 'left-out'
  | 'not-a-file'
  | 'unreadable'

/** What the record keeps of one file: its status, never its text. */
type RepoMemoryFileRecord = {
  kind: RepoMemoryKind
  /** The path as the tip names it; absent for a kind the tip has no file of, or whose listing could not be read. */
  path?: string
  status: RepoMemoryStatus
  /** The scan's rule code for a file skipped by it. */
  rule?: string
  /** Characters of the file that reached the prompt (used and cut). */
  chars?: number
  /** Characters of the file that did not (cut). */
  leftOut?: number
  /** Paragraphs the scan left out of a used or cut file; absent when none, and in records kept before this existed. */
  paragraphs?: number
  /** The scan's rule codes for those paragraphs. */
  rules?: string[]
}

export type RepoMemoryRecord = {
  /** The default branch's tip the files were read at. */
  tip: string
  files: RepoMemoryFileRecord[]
}

/** The text of one file as the finders are given it. */
export type RepoMemoryText = {
  path: string
  text: string
  /** Characters the budget left out of this file; absent when it is whole. */
  leftOut?: number
}

/** What a review gets from the repository's files: the text for the finders and the record of every file. */
export type RepoMemory = {
  files: RepoMemoryText[]
  record: RepoMemoryRecord
}

const EXTENSIONS = ['.md', '.markdown', '.rst', '.txt', '.adoc'] as const
const ROOT_STEMS: Record<string, RepoMemoryKind | undefined> = {
  agents: 'agents',
  claude: 'claude',
  contributing: 'contributing',
  readme: 'readme',
}

/** Which kind a root name is (any case, any of the usual extensions or none), with the rank of its extension. */
function rootKind(name: string): { kind: RepoMemoryKind; rank: number } | null {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  const whole = ROOT_STEMS[lower]
  if (whole !== undefined) return { kind: whole, rank: EXTENSIONS.length }
  if (dot <= 0) return null
  const kind = ROOT_STEMS[lower.slice(0, dot)]
  const rank = (EXTENSIONS as readonly string[]).indexOf(lower.slice(dot))
  return kind === undefined || rank < 0 ? null : { kind, rank }
}

/** A file the tip lists, as `pickFiles` chose it. */
export type PickedFile = { kind: RepoMemoryKind; path: string; entry: TreeEntry }

/** The statuses a tree entry settles by itself, before any text is read; null for a regular file. */
function statusOfEntry(entry: TreeEntry): 'symlink' | 'submodule' | 'not-a-file' | null {
  if (entry.mode === '120000') return 'symlink'
  if (entry.mode === '160000' || entry.type === 'commit') return 'submodule'
  return isRegular(entry) ? null : 'not-a-file'
}

/** A regular file is preferred to a link, a link to a submodule, and either to an entry of any other mode. */
function entryWeight(entry: TreeEntry): number {
  const status = statusOfEntry(entry)
  return status === null ? 0 : status === 'symlink' ? 1 : status === 'submodule' ? 2 : 3
}

/**
 * One entry per kind from the tip's root listing and its `.github/` listing: a file or a link or a submodule, never a
 * folder. Several names of one kind give the best: a regular file before a link (a link named like the readme does not
 * hide a regular readme of another extension), then the earlier extension, then the earlier name.
 */
export function pickFiles(root: readonly TreeEntry[], github: readonly TreeEntry[]): PickedFile[] {
  type Held = { file: PickedFile; weight: number; rank: number }
  const best = new Map<RepoMemoryKind, Held>()
  const consider = (kind: RepoMemoryKind, entry: TreeEntry, path: string, rank: number): void => {
    const weight = entryWeight(entry)
    const held = best.get(kind)
    const better =
      held === undefined ||
      weight < held.weight ||
      (weight === held.weight &&
        (rank < held.rank || (rank === held.rank && entry.name < held.file.entry.name)))
    if (better) best.set(kind, { file: { kind, path, entry }, weight, rank })
  }
  for (const entry of root) {
    if (entry.type === 'tree') continue
    const found = rootKind(entry.name)
    if (found !== null) consider(found.kind, entry, entry.name, found.rank)
  }
  for (const entry of github) {
    if (entry.type === 'tree' || entry.name.toLowerCase() !== 'contributing.md') continue
    consider('github-contributing', entry, `.github/${entry.name}`, 0)
  }
  return REPO_MEMORY_KINDS.flatMap((kind) => {
    const found = best.get(kind)
    return found === undefined ? [] : [found.file]
  })
}

/** What a file's raw text is: its text, or the reason it gives none. */
type FileText =
  | { ok: true; text: string }
  | { ok: false; status: 'binary' | 'invalid-utf8' | 'empty' | 'too-long' }

/**
 * The text of one file from what git handed over (already decoded). A byte order mark at the start is dropped. A file
 * with a NUL in its first 8,000 characters is binary. One git ended before its end, or longer than the scan's size, is
 * too long: the scan must read all of a file or none of it (checked before the characters, since a cut in the middle
 * of a character leaves a replacement character). One with a replacement character is not valid UTF-8, and one of
 * white space only is empty.
 */
export function fileTextFrom(rawText: string, cutByGit: boolean, scanChars: number): FileText {
  const blob = inspectBlob(rawText)
  if (blob.binary) return { ok: false, status: 'binary' }
  if (cutByGit || blob.text.length > scanChars) return { ok: false, status: 'too-long' }
  if (blob.hasReplacement) return { ok: false, status: 'invalid-utf8' }
  if (blob.text.trim() === '') return { ok: false, status: 'empty' }
  return { ok: true, text: blob.text }
}

/**
 * Gives the file's raw text on demand, so a file the budget has no room for is never read: the text (and whether git
 * ended it at its output cap), `failed` when git could not read it, `aborted` when the review was stopped.
 */
type ReadFile = (
  file: PickedFile,
) => Promise<{ text: string; cutByGit: boolean } | 'failed' | 'aborted'>

/**
 * Reads the picked files in fill order and shares `limit` characters between them (null for no limit). A file that
 * gives no text, or is skipped by the scan, takes nothing from the budget. The file that crosses the limit is cut at
 * it and the files after it are left out; a cut that would keep nothing (the limit falls before a whole character)
 * leaves the file out. A file git could not read is recorded as unreadable and the review goes on, as it does for the
 * kinds in `unlisted`, whose directory listing could not be read. Returns `aborted` when the review was stopped, and
 * null when none of the five kinds is in the tip, so there is nothing to record.
 */
export async function fillRepoMemory(
  tip: string,
  picked: readonly PickedFile[],
  read: ReadFile,
  limit: number | null,
  scanChars: number,
  unlisted: readonly RepoMemoryKind[] = [],
): Promise<RepoMemory | 'aborted' | null> {
  const files: RepoMemoryText[] = []
  const records: RepoMemoryFileRecord[] = []
  let left = limit ?? Number.POSITIVE_INFINITY
  for (const kind of REPO_MEMORY_KINDS) {
    const file = picked.find((p) => p.kind === kind)
    if (file === undefined) {
      records.push({ kind, status: unlisted.includes(kind) ? 'unreadable' : 'missing' })
      continue
    }
    const base = { kind, path: file.path }
    const settled = statusOfEntry(file.entry)
    if (settled !== null) {
      records.push({ ...base, status: settled })
      continue
    }
    if (left <= 0) {
      records.push({ ...base, status: 'left-out' })
      continue
    }
    const raw = await read(file)
    if (raw === 'aborted') return 'aborted'
    if (raw === 'failed') {
      records.push({ ...base, status: 'unreadable' })
      continue
    }
    const parsed = fileTextFrom(raw.text, raw.cutByGit, scanChars)
    if (!parsed.ok) {
      records.push({ ...base, status: parsed.status })
      continue
    }
    const scanned = scanRepoFile(parsed.text)
    if (scanned.kind === 'refused') {
      records.push({ ...base, status: 'skipped-by-scan', rule: scanned.code })
      continue
    }
    const { text } = scanned
    const outOf =
      scanned.kind === 'cut' ? { paragraphs: scanned.paragraphs, rules: scanned.codes } : {}
    if (text.length <= left) {
      files.push({ path: file.path, text })
      records.push({ ...base, status: 'used', chars: text.length, ...outOf })
      left -= text.length
      continue
    }
    const kept = headOf(text, left)
    left = 0
    if (kept === '') {
      records.push({ ...base, status: 'left-out' })
      continue
    }
    files.push({ path: file.path, text: kept, leftOut: text.length - kept.length })
    records.push({
      ...base,
      status: 'cut',
      chars: kept.length,
      leftOut: text.length - kept.length,
      ...outOf,
    })
  }
  if (records.every((r) => r.status === 'missing')) return null
  return { files, record: { tip, files: records } }
}

export const KIND_NAMES: Record<RepoMemoryKind, string> = {
  agents: 'AGENTS',
  claude: 'CLAUDE',
  contributing: 'CONTRIBUTING',
  'github-contributing': '.github/CONTRIBUTING.md',
  readme: 'the readme',
}

/** A rule of the safety scan in words: what the text it matched does or holds. An unknown code is kept as it is. */
const ruleWords = (code: string): string => PRETRUST_CODES[code]?.meaning ?? code

/** "AGENTS.md: 1 paragraph left out by the safety scan (tells the reviewer to approve)": never the text. */
export function paragraphsWords(name: string, count: number, rules: readonly string[]): string {
  const why = rules.length === 0 ? '' : ` (${rules.map(ruleWords).join(', ')})`
  return `${name}: ${count} ${count === 1 ? 'paragraph' : 'paragraphs'} left out by the safety scan${why}`
}

/**
 * What the owner is told about files that were left out, cut or unreadable: names, rule codes and counts only, never a
 * file's text.
 */
export function repoMemorySentence(record: RepoMemoryRecord | undefined): string {
  if (record === undefined) return ''
  const named = (f: RepoMemoryFileRecord): string => f.path ?? KIND_NAMES[f.kind]
  const skipped = record.files.filter((f) => f.status === 'skipped-by-scan')
  const leftOut = record.files.filter((f) => f.status === 'left-out')
  const cut = record.files.filter((f) => f.status === 'cut')
  const trimmed = record.files.filter((f) => (f.paragraphs ?? 0) > 0)
  const unreadable = record.files.filter((f) => f.status === 'unreadable')
  const parts: string[] = []
  if (skipped.length > 0) {
    parts.push(
      `repository file${skipped.length === 1 ? '' : 's'} left out by the safety scan: ` +
        skipped
          .map((f) => (f.rule === undefined ? named(f) : `${named(f)} (${ruleWords(f.rule)})`))
          .join(', '),
    )
  }
  if (trimmed.length > 0) {
    parts.push(
      trimmed.map((f) => paragraphsWords(named(f), f.paragraphs ?? 0, f.rules ?? [])).join(', '),
    )
  }
  if (cut.length > 0) {
    parts.push(
      `repository files cut at the size limit: ` +
        cut
          .map((f) => `${named(f)} (${formatCount(f.leftOut ?? 0)} characters left out)`)
          .join(', '),
    )
  }
  if (leftOut.length > 0) {
    parts.push(`repository files over the size limit: ${leftOut.map(named).join(', ')}`)
  }
  if (unreadable.length > 0) {
    parts.push(`repository files git could not read: ${unreadable.map(named).join(', ')}`)
  }
  return parts.join('; ')
}
