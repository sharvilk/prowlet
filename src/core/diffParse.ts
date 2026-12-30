// Reads a unified diff (the git format a pull request's diff arrives in) into, per file, the new-side
// line numbers the diff shows. A review comment can only be placed inline on such a line.
//
//   diff --git a/old b/new          one entry per file, keyed by its new path
//   rename from old / rename to new   renamed: the old path is remembered, the file has no new-side
//   Binary files a/x and b/x differ   lines unless it also has hunks
//   --- a/old  +++ b/new
//   @@ -10,3 +12,4 @@               a hunk: new-side lines 12..15 (added and context lines)
//
// A file named in two sections of one diff is one entry with both sections' hunks. Paths are compared
// in Unicode normal form C and without a leading "./" (see comparablePath).
//
// Hunk lengths from the header say where a hunk ends, so a removed line that reads "-- x" (shown as
// "--- x") is never mistaken for a file header. A diff cut short, or with odd lines, never throws: what
// was read is what the diff is taken to show.

export type DiffHunk = { start: number; end: number }

export type DiffStatus = 'added' | 'modified' | 'deleted' | 'renamed'

export type DiffFile = {
  /** The path on the new side; for a deleted file, the path it had. */
  path: string
  /** The path before a rename, otherwise null. */
  oldPath: string | null
  status: DiffStatus
  binary: boolean
  /** The new side's git mode (100644, 100755, 120000 a link, 160000 a submodule); null when no line gave it. */
  mode: string | null
  /** The mode or the type changed: an old mode and a new mode line, or a deletion and an addition of one path. */
  modeChanged: boolean
  /**
   * The git mode of every side of the change the diff shows: the old side of a deletion, the new side of an addition, both
   * of a modification or rename, and both sections of a type change. A side whose mode no line gave is null.
   */
  modes: (string | null)[]
  /** New-side line ranges, in order, one per hunk. Empty for deleted and binary files. */
  hunks: DiffHunk[]
}

export type ParsedDiff = {
  files: DiffFile[]
  /** A hunk ended before the line counts in its header were met: the diff was cut short. */
  incomplete: boolean
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

const SIMPLE_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
}

/** A path as git writes it: bare, or in double quotes with C escapes and octal bytes. */
function unquotePath(text: string): string {
  if (!(text.length >= 2 && text.startsWith('"') && text.endsWith('"'))) return text
  const inner = text.slice(1, -1)
  const bytes: number[] = []
  const encoder = new TextEncoder()
  for (let i = 0; i < inner.length; i++) {
    const ch = inner.charAt(i)
    if (ch !== '\\') {
      bytes.push(...encoder.encode(String.fromCodePoint(inner.codePointAt(i) ?? 0)))
      if ((inner.codePointAt(i) ?? 0) > 0xffff) i++
      continue
    }
    const next = inner.charAt(i + 1)
    const octal = /^[0-7]{1,3}/.exec(inner.slice(i + 1))
    if (octal !== null) {
      bytes.push(parseInt(octal[0], 8) & 0xff)
      i += octal[0].length
    } else if (next in SIMPLE_ESCAPES) {
      bytes.push(SIMPLE_ESCAPES[next] ?? 0)
      i += 1
    } else {
      bytes.push(92)
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/**
 * A diff header row with every double-quoted path in it as the real name: git writes a name with a non-ASCII byte in
 * quotes and octal escapes (`"b/a\342\200\213.ts"`), and the model is given the real name.
 */
export function unquoteRow(text: string): string {
  return text.includes('"') ? text.replace(/"(?:[^"\\]|\\.)*"/g, (m) => unquotePath(m)) : text
}

/** A path from a "---" or "+++" line: the quotes undone and any trailing tab and timestamp dropped. */
function headerPath(rest: string): string | null {
  const text = rest.split('\t')[0] ?? rest
  if (text === '/dev/null') return null
  return unquotePath(text)
}

function stripSide(path: string, side: 'a' | 'b'): string {
  return path.startsWith(`${side}/`) ? path.slice(2) : path
}

/** The new-side path a `+++` row names (what follows `+++ `), or null for a file that is deleted or has no name. */
export function newSidePath(rest: string): string | null {
  const path = headerPath(rest)
  return path === null || path === '' ? null : stripSide(path, 'b')
}

/** The two paths of a "diff --git" line when no other line names them. */
function gitHeaderPaths(rest: string): { oldPath: string; newPath: string } | null {
  if (rest.startsWith('"')) {
    const match = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*"|\S.*)$/.exec(rest)
    if (match === null) return null
    return {
      oldPath: stripSide(unquotePath(match[1] ?? ''), 'a'),
      newPath: stripSide(unquotePath(match[2] ?? ''), 'b'),
    }
  }
  // Unquoted: "a/X b/Y". When both sides are the same path the split is the middle; with spaces in a
  // rename the rename lines give the paths, so this guess is only used when they are absent.
  const same = (rest.length - 5) / 2
  if (Number.isInteger(same) && same > 0) {
    const left = rest.slice(2, 2 + same)
    if (rest === `a/${left} b/${left}`) return { oldPath: left, newPath: left }
  }
  const match = /^a\/(.+) b\/(.+)$/.exec(rest)
  return match === null ? null : { oldPath: match[1] ?? '', newPath: match[2] ?? '' }
}

type Draft = {
  oldPath: string | null
  newPath: string | null
  renameFrom: string | null
  renameTo: string | null
  created: boolean
  removed: boolean
  binary: boolean
  oldMode: string | null
  newMode: string | null
  hunks: DiffHunk[]
  headers: boolean
}

function emptyDraft(): Draft {
  return {
    oldPath: null,
    newPath: null,
    renameFrom: null,
    renameTo: null,
    created: false,
    removed: false,
    binary: false,
    oldMode: null,
    newMode: null,
    hunks: [],
    headers: false,
  }
}

function finish(draft: Draft): DiffFile | null {
  const renamed = draft.renameFrom !== null && draft.renameTo !== null
  const removed = draft.removed
  const path = removed
    ? (draft.oldPath ?? draft.newPath)
    : renamed
      ? draft.renameTo
      : (draft.newPath ?? draft.oldPath)
  if (path === null || path === '') return null
  const oldPath = renamed ? draft.renameFrom : null
  const status: DiffStatus = removed
    ? 'deleted'
    : draft.created
      ? 'added'
      : renamed && oldPath !== path
        ? 'renamed'
        : 'modified'
  return {
    path,
    oldPath,
    status,
    binary: draft.binary,
    mode: removed ? null : draft.newMode,
    modeChanged:
      draft.oldMode !== null && draft.newMode !== null && draft.oldMode !== draft.newMode,
    modes: removed
      ? [draft.oldMode]
      : draft.created
        ? [draft.newMode]
        : [draft.oldMode, draft.newMode],
    hunks: removed ? [] : draft.hunks,
  }
}

/** A file named twice in one diff is one file: its hunks are merged, so a line in either is inline. */
function addFile(files: DiffFile[], byPath: Map<string, DiffFile>, file: DiffFile): void {
  const same = byPath.get(file.path)
  if (same === undefined) {
    byPath.set(file.path, file)
    files.push(file)
    return
  }
  same.hunks = [...same.hunks, ...file.hunks].sort((a, b) => a.start - b.start)
  same.modes = [...same.modes, ...file.modes]
  if (same.status === 'deleted') {
    // A type change (a file replaced by a link, a link by a file): the later section is what is there now.
    same.status = file.status
    same.binary = file.binary
    same.mode = file.mode
    same.modeChanged = true
  } else same.binary = same.binary || file.binary
}

export function parseDiff(diff: string): ParsedDiff {
  const lines = diff.replace(/\r\n/g, '\n').split('\n')
  const files: DiffFile[] = []
  const byPath = new Map<string, DiffFile>()
  let incomplete = false
  let draft: Draft | null = null
  const close = () => {
    if (draft === null) return
    const file = finish(draft)
    if (file !== null) addFile(files, byPath, file)
    draft = null
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    i++
    if (line.startsWith('diff --git ')) {
      close()
      draft = emptyDraft()
      const paths = gitHeaderPaths(line.slice('diff --git '.length))
      if (paths !== null) {
        draft.oldPath = paths.oldPath
        draft.newPath = paths.newPath
      }
      continue
    }
    if (line.startsWith('--- ')) {
      // A plain unified diff has no "diff --git" line: a "--- " then "+++ " pair opens a file.
      const next = lines[i] ?? ''
      if (next.startsWith('+++ ')) {
        if (draft === null || draft.hunks.length > 0 || draft.headers) {
          close()
          draft = emptyDraft()
        }
        const from = headerPath(line.slice(4))
        const to = headerPath(next.slice(4))
        i++
        draft.headers = true
        if (from === null) draft.created = true
        if (to === null) draft.removed = true
        if (from !== null) draft.oldPath = stripSide(from, 'a')
        if (to !== null) draft.newPath = stripSide(to, 'b')
        if (to === null && from !== null) draft.newPath = null
        continue
      }
    }
    if (draft === null) continue
    if (line.startsWith('new file mode ')) {
      draft.created = true
      draft.newMode = line.slice(14).trim()
    } else if (line.startsWith('deleted file mode ')) {
      draft.removed = true
      draft.oldMode = line.slice(18).trim()
    } else if (line.startsWith('old mode ')) draft.oldMode = line.slice(9).trim()
    else if (line.startsWith('new mode ')) draft.newMode = line.slice(9).trim()
    else if (/^index [0-9a-f]+\.\.[0-9a-f]+ [0-7]+$/.test(line)) {
      const mode = line.slice(line.lastIndexOf(' ') + 1)
      draft.oldMode ??= mode
      draft.newMode ??= mode
    } else if (line.startsWith('rename from ')) draft.renameFrom = unquotePath(line.slice(12))
    else if (line.startsWith('rename to ')) draft.renameTo = unquotePath(line.slice(10))
    else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))
      draft.binary = true
    else {
      const hunk = HUNK.exec(line)
      if (hunk === null) continue
      let oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2])
      let newLeft = hunk[4] === undefined ? 1 : Number(hunk[4])
      const newStart = Number(hunk[3])
      const newCount = newLeft
      while ((oldLeft > 0 || newLeft > 0) && i < lines.length) {
        const body = lines[i] ?? ''
        if (body.startsWith('\\')) {
          i++
          continue
        }
        const tag = body.charAt(0)
        if (tag === '+') newLeft--
        else if (tag === '-') oldLeft--
        else if (tag === ' ' || body === '') {
          oldLeft--
          newLeft--
        } else break
        i++
      }
      while ((lines[i] ?? '').startsWith('\\')) i++
      if (oldLeft > 0 || newLeft > 0) incomplete = true
      const shown = newCount - Math.max(newLeft, 0)
      if (shown > 0) draft.hunks.push({ start: newStart, end: newStart + shown - 1 })
    }
  }
  close()
  return { files, incomplete }
}

/**
 * A path as it is compared: in Unicode normal form C (a file name that reaches the model as "e" plus a
 * combining accent is the same file as the one with a single "é") and without a leading "./". Case, a
 * trailing slash and an "a/" or "b/" prefix are all still significant.
 */
export function comparablePath(path: string): string {
  return path.normalize('NFC').replace(/^(?:\.\/)+/, '')
}

/** The file a path names on the new side (for a deleted file, the path it had). */
export function findDiffFile(parsed: ParsedDiff, path: string): DiffFile | undefined {
  const wanted = comparablePath(path)
  return parsed.files.find((file) => comparablePath(file.path) === wanted)
}

/** The file whose old path is `path`: it is in the diff, but no longer on that name. */
export function findRenamedAway(parsed: ParsedDiff, path: string): DiffFile | undefined {
  const wanted = comparablePath(path)
  return parsed.files.find(
    (file) =>
      file.oldPath !== null &&
      comparablePath(file.oldPath) === wanted &&
      comparablePath(file.path) !== wanted,
  )
}

/** True when the old path of a renamed file is `path`: the file is in the diff, but not on that name. */
export function isRenamedAway(parsed: ParsedDiff, path: string): boolean {
  return findRenamedAway(parsed, path) !== undefined
}

/** True when every line from `start` to `end` is a new-side line of one hunk of the file. */
export function rangeInDiff(file: DiffFile, start: number, end: number = start): boolean {
  return file.hunks.some((hunk) => start >= hunk.start && end <= hunk.end)
}
