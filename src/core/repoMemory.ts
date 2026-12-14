// The repository's own instruction files as context for the finders: `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING` and
// readme at the root, and `.github/CONTRIBUTING.md`, read at the tip of the default branch. This module is the
// pure half: which names count, what a file's raw text may become, how the files share one size budget, and the
// record of what happened to each. The git reads are in `ports/repoMemoryRead.ts`.
//
//   default branch tip ──ls-tree (root, .github/)──► pickFiles: one file per kind, by name and extension
//        │
//        ▼  in fill order (AGENTS, CLAUDE, CONTRIBUTING, .github/CONTRIBUTING, readme), each file:
//   symlink / submodule ─► no text          binary / invalid UTF-8 / empty ─► no text     past the scan's size ─► too long
//        │
//        ▼  scanPreTrust({ repoMemory })  hit ─► file skipped (its rule code is kept, never its text)
//   text ──► the budget (`prompt_repo_memory_chars`, all files together)
//        │      fits ─► used        crosses ─► cut there, marked          budget already spent ─► left out, named
//        ▼
//   RepoMemory { files: the text the finders see, record: what happened to every file }
//
// Repository text never sets a finding aside: the set-aside function takes owner notes only, and a `RepoMemory` is a
// different type with no id a finder could cite.

import { scanPreTrust } from './pretrust.js'

/** The kinds of file, in the order they fill the budget: the readme is last, being usually the largest. */
export const REPO_MEMORY_KINDS = [
  'agents',
  'claude',
  'contributing',
  'github-contributing',
  'readme',
] as const
export type RepoMemoryKind = (typeof REPO_MEMORY_KINDS)[number]

/** How a file ended up: used whole or cut, or why it gave no text. */
export type RepoMemoryStatus =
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

/** What the record keeps of one file: its status, never its text. */
export type RepoMemoryFileRecord = {
  kind: RepoMemoryKind
  /** The path as the tip names it; absent for a kind the tip has no file of. */
  path?: string
  status: RepoMemoryStatus
  /** The scan's rule code for a file skipped by it. */
  rule?: string
  /** Characters of the file that reached the prompt (used and cut). */
  chars?: number
  /** Characters of the file that did not (cut). */
  leftOut?: number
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

/** One entry of `git ls-tree`. */
export type TreeEntry = { mode: string; type: string; id: string; name: string }

/** The entries of `git ls-tree -z` output (one level, names relative to the listing). */
export function parseTree(lsTree: string): TreeEntry[] {
  const out: TreeEntry[] = []
  for (const raw of lsTree.split('\0')) {
    if (raw === '') continue
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(raw)
    if (match !== null) {
      out.push({
        mode: match[1] as string,
        type: match[2] as string,
        id: match[3] as string,
        name: match[4] as string,
      })
    }
  }
  return out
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

/**
 * One entry per kind from the tip's root listing and its `.github/` listing: a file or a link or a submodule, never a
 * folder. Several names of one kind (a `.md` and a `.rst` readme) give the first by extension order, then by name.
 */
export function pickFiles(root: readonly TreeEntry[], github: readonly TreeEntry[]): PickedFile[] {
  const best = new Map<RepoMemoryKind, { file: PickedFile; rank: number }>()
  for (const entry of root) {
    if (entry.type === 'tree') continue
    const found = rootKind(entry.name)
    if (found === null) continue
    const held = best.get(found.kind)
    if (
      held === undefined ||
      found.rank < held.rank ||
      (found.rank === held.rank && entry.name < held.file.path)
    ) {
      best.set(found.kind, {
        file: { kind: found.kind, path: entry.name, entry },
        rank: found.rank,
      })
    }
  }
  for (const entry of github) {
    if (entry.type === 'tree' || entry.name.toLowerCase() !== 'contributing.md') continue
    const held = best.get('github-contributing')
    if (held === undefined || entry.name < held.file.path.slice('.github/'.length)) {
      best.set('github-contributing', {
        file: { kind: 'github-contributing', path: `.github/${entry.name}`, entry },
        rank: 0,
      })
    }
  }
  return REPO_MEMORY_KINDS.flatMap((kind) => {
    const found = best.get(kind)
    return found === undefined ? [] : [found.file]
  })
}

/** The statuses a tree entry settles by itself, before any text is read; null for a regular file. */
export function statusOfEntry(entry: TreeEntry): 'symlink' | 'submodule' | null {
  if (entry.mode === '120000') return 'symlink'
  if (entry.mode === '160000' || entry.type === 'commit') return 'submodule'
  return null
}

/** Whether git's `ls-tree` mode is a regular file whose text may be read. */
export function isRegular(entry: TreeEntry): boolean {
  return entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')
}

const BOM = String.fromCharCode(0xfeff)
const REPLACEMENT = String.fromCharCode(0xfffd)
const NUL_WINDOW = 8_000

/** What a file's raw text is: its text, or the reason it gives none. */
export type FileText =
  | { ok: true; text: string }
  | { ok: false; status: 'binary' | 'invalid-utf8' | 'empty' | 'too-long' }

/**
 * The text of one file from what git handed over (already decoded). A byte order mark at the start is dropped. A file
 * with a NUL in its first 8,000 characters is binary, one with a replacement character is not valid UTF-8, one of
 * white space only is empty, and one git ended before its end (or longer than the scan's size) is too long: the scan
 * must read all of a file or none of it.
 */
export function fileTextFrom(rawText: string, cutByGit: boolean, scanChars: number): FileText {
  const text = rawText.startsWith(BOM) ? rawText.slice(1) : rawText
  if (text.slice(0, NUL_WINDOW).includes('\0')) return { ok: false, status: 'binary' }
  if (text.includes(REPLACEMENT)) return { ok: false, status: 'invalid-utf8' }
  if (cutByGit || text.length > scanChars) return { ok: false, status: 'too-long' }
  if (text.trim() === '') return { ok: false, status: 'empty' }
  return { ok: true, text }
}

/** The first rule code the scan reports for one file's text, or null when the file is clean. */
export function scanRule(text: string): string | null {
  const result = scanPreTrust({
    title: '',
    body: '',
    commitMessages: [],
    diff: '',
    repoMemory: text,
  })
  return result.hit ? (result.signals[0]?.code ?? 'scan-error') : null
}

function headOf(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

/** Gives the file's raw text on demand, so a file the budget has no room for is never read. */
export type ReadFile = (file: PickedFile) => Promise<{ text: string; cutByGit: boolean } | 'failed'>

/**
 * Reads the picked files in fill order and shares `limit` characters between them (null for no limit). A file that
 * gives no text, or is skipped by the scan, takes nothing from the budget. The file that crosses the limit is cut at
 * it and the files after it are left out. Returns null when a read failed, so the caller can refuse as it does for a
 * failed read of `REVIEW.md`.
 */
export async function fillRepoMemory(
  tip: string,
  picked: readonly PickedFile[],
  read: ReadFile,
  limit: number | null,
  scanChars: number,
): Promise<RepoMemory | null> {
  const files: RepoMemoryText[] = []
  const records: RepoMemoryFileRecord[] = []
  let left = limit ?? Number.POSITIVE_INFINITY
  for (const kind of REPO_MEMORY_KINDS) {
    const file = picked.find((p) => p.kind === kind)
    if (file === undefined) {
      records.push({ kind, status: 'missing' })
      continue
    }
    const base = { kind, path: file.path }
    const settled = statusOfEntry(file.entry)
    if (settled !== null) {
      records.push({ ...base, status: settled })
      continue
    }
    if (!isRegular(file.entry)) {
      records.push({ ...base, status: 'missing' })
      continue
    }
    if (left <= 0) {
      records.push({ ...base, status: 'left-out' })
      continue
    }
    const raw = await read(file)
    if (raw === 'failed') return null
    const parsed = fileTextFrom(raw.text, raw.cutByGit, scanChars)
    if (!parsed.ok) {
      records.push({ ...base, status: parsed.status })
      continue
    }
    const rule = scanRule(parsed.text)
    if (rule !== null) {
      records.push({ ...base, status: 'skipped-by-scan', rule })
      continue
    }
    const { text } = parsed
    if (text.length <= left) {
      files.push({ path: file.path, text })
      records.push({ ...base, status: 'used', chars: text.length })
      left -= text.length
    } else {
      const kept = headOf(text, left)
      files.push({ path: file.path, text: kept, leftOut: text.length - kept.length })
      records.push({
        ...base,
        status: 'cut',
        chars: kept.length,
        leftOut: text.length - kept.length,
      })
      left = 0
    }
  }
  return { files, record: { tip, files: records } }
}

/** What the owner is told about files that were left out: names and rule codes only, never a file's text. */
export function repoMemorySentence(record: RepoMemoryRecord | undefined): string {
  if (record === undefined) return ''
  const skipped = record.files.filter((f) => f.status === 'skipped-by-scan')
  const leftOut = record.files.filter((f) => f.status === 'left-out')
  const parts: string[] = []
  if (skipped.length > 0) {
    parts.push(
      `repository file${skipped.length === 1 ? '' : 's'} left out by the scan: ` +
        skipped.map((f) => `${f.path} (${f.rule ?? 'scan'})`).join(', '),
    )
  }
  if (leftOut.length > 0) {
    parts.push(`repository files over the size limit: ${leftOut.map((f) => f.path).join(', ')}`)
  }
  return parts.join('; ')
}
