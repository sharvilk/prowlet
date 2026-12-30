// Which changed files and hunks a review actually opened, worked out from what the stream recorded.
//
//   changed paths (git) ─┐
//   parseDiff hunks ─────┼─► computeCoverage ─► files covered / partly read / not read, hunks covered, noRead
//   Read calls + root ───┘
//
// The only inputs are the changed-file list, the parsed diff and the recorded tool calls. Nothing the
// model wrote has a way in: an answer that calls files "not reviewable" or exempt changes nothing
// here, because the answer is not an input. Default deny: every changed file is required, and one
// successful Read covers a file with no hunks (a rename, a mode change, an empty file). Only two kinds
// are left out: a file deleted in every section of the diff (nothing is left to open), and a changed
// media or font file (an image, a font, audio or video) that git printed as binary with no hunk, no mode
// or type change and the mode 100644 (or none printed), whose path (and old path, for a rename) has a
// known extension, and that is not a risk file. A risk file (`classifyPath`: a lockfile, a manifest, a
// CI file, a migration and so on), by its path or, for a rename, its old path, is never left out as a
// media file; only its deletion is. Three kinds are required and never covered, whatever was read, so
// they always stop the review for the owner: a link or a submodule on the new side (a Read cannot open
// it), a changed path that is not a regular file in the checkout (when the caller lists the regular
// files), and every binary except a media or font file at a non-executable mode. A binary is found two
// ways: git printed "Binary files differ" (the content changed), or, for a file with no content diff (a
// rename or a mode change alone, which git prints no such line for), the caller read its first 8,000
// bytes and found a NUL byte (`binaryByContent`). A media or font file that is executable (git's mode
// 100755, or the checkout's execute bit in `executable`, which also covers an image already executable
// in the base and renamed unchanged) is a binary too.
//
// A Read call covers the lines of its window. A field the call left out gets its default (line 1,
// DEFAULT_READ_LINES lines, and no window is credited with more than that); a field it gave that is
// not a usable number makes the Read cover nothing. A Read that Claude Code answered with less than it was asked for
// (`shown`, read where the stream is read) covers only those lines, and nothing when they cannot be told. One whose
// answer was not the file's lines (`noLines`), and any Read of a notebook or a PDF, opens the file and covers no line. A Read is counted once, under its first reason:
// outside the checkout, then an unusable window. `noRead` is true unless a successful Read opened a changed file. A path ending in a slash names a folder and covers nothing. Reads of one file are merged, so two calls that together span a hunk cover it. A Read that
// failed, or that has no result in the stream, or that names a file outside the checkout, covers
// nothing. Grep and Glob are counted for the record and never count as reading a file.

import { comparablePath, findDiffFile } from './diffParse.js'
import { classifyPath } from './fileKinds.js'
import type { DiffFile, DiffHunk, ParsedDiff } from './diffParse.js'
import type { ToolCall } from './streamRun.js'

/**
 * How many lines a Read with no `limit` returns. UNVERIFIED: 2000 is the documented default of
 * Claude Code's Read tool, not measured on the installed version; a live run should read a file of
 * more than 2000 lines and check what the tool result reports.
 */
export const DEFAULT_READ_LINES = 2000

/**
 * Whether no Read can show the lines of this file, told by its name before any Read: Claude Code answers a Read of a
 * notebook with its cells, ignoring `offset` and `limit` and leaving out large outputs and all metadata, and one of a
 * PDF with its pages. So a changed line of one is never counted as read, and it is not asked for. A change with no
 * line (a rename) needs only that the file was opened.
 */
export const noReadCanCover = (file: { path: string; hunks: readonly unknown[] }): boolean =>
  file.hunks.length > 0 && /\.(ipynb|pdf)$/i.test(file.path)

export type HunkCoverage = DiffHunk & { covered: boolean }

export type FileCoverage = {
  path: string
  hunks: HunkCoverage[]
  /** Some successful Read of the file happened; always false for an `unreadable` file, which no Read counts for. */
  read: boolean
  /** Every hunk lies inside the lines read. */
  covered: boolean
  /**
   * Never covered, whatever was read: a link or a submodule on the new side, a path that is not a regular
   * file in the checkout (`not-a-file`), or a binary other than a non-executable media or font file. The
   * owner decides these.
   */
  unreadable?: 'symlink' | 'submodule' | 'not-a-file' | 'binary'
}

export type NotOpened = { path: string; reason: 'deleted' | 'binary' }

export type Coverage = {
  /**
   * No Read of a changed file worked: a Read that failed, that left the checkout, that had an unusable
   * window or path, or that opened a file the pull request did not change does not count. A review that
   * opened nothing it was asked to review proved nothing.
   */
  noRead: boolean
  /** Changed media and font files exempt from being read; every other binary, and every risk file, is required. */
  binaryFiles: string[]
  /** Every changed file the review was expected to open, with its hunks. */
  required: FileCoverage[]
  /** Required files whose every hunk was read. */
  filesCovered: string[]
  /** Required files that were read but not in full. */
  filesPartial: string[]
  /** Required files no counting Read opened; an `unreadable` file is always here, whether or not a Read opened it. */
  filesNotRead: string[]
  hunksCovered: number
  hunksTotal: number
  notOpened: NotOpened[]
  /** In the changed-file list but not in the diff: the diff is cut or odd, so nothing is known about them. */
  unparsed: string[]
  /** In the diff but not in the changed-file list. */
  unlisted: string[]
  /** Every Read call, whatever it was for or whether it worked. */
  readCalls: number
  grepCalls: number
  globCalls: number
  /** Reads of a path outside the checkout; they cover nothing. */
  readsOutsideRoot: number
  /** Reads whose offset or limit was present but not a usable number; they cover nothing. */
  readsInvalidWindow: number
}

export type CoverageInput = {
  /** Paths git lists as changed (the new path of a rename). */
  changedPaths: readonly string[]
  diff: ParsedDiff
  /** The calls of every pass whose reading counts. */
  toolCalls: readonly ToolCall[]
  /** The checkout the passes ran in: its path, or every spelling of it (the linked path and the real one). */
  root: string | readonly string[]
  /**
   * The regular files of the checkout, as comparable paths. When given, a required changed path missing
   * from it (a link the sanitizer removed, an instruction file it renamed, a submodule's empty folder) is
   * `unreadable: 'not-a-file'`, even when git printed it as a rename with no mode line.
   */
  regularFiles?: ReadonlySet<string>
  /**
   * Comparable paths of changed files with no content diff (no hunks, no Binary line) whose first 8,000
   * bytes hold a NUL byte: binary by git's own test, though git printed no Binary line for them.
   */
  binaryByContent?: ReadonlySet<string>
  /**
   * Comparable paths of changed files with no content diff (no hunks, no Binary line) that the checkout
   * holds with an execute bit set; a file git printed content for takes its mode from git.
   */
  executable?: ReadonlySet<string>
}

/** Where a path ends up relative to the checkout: outside, the checkout folder itself, or a file or folder in it (`rel`). */
export type Placement = { at: 'outside' } | { at: 'root' } | { at: 'inside'; rel: string }

/** A path without the slashes at its end; a loop, since a pattern for it takes the square of a long run's length. */
function withoutEndSlashes(path: string): string {
  let end = path.length
  while (end > 0 && path[end - 1] === '/') end--
  return path.slice(0, end)
}

/**
 * Resolves `file` (absolute, or relative to the checkout) against `root`, taking `.` and `..` apart
 * the way a file system would for a path with no links in it. The checkout has none: the sanitizer
 * removes every link, and the model's tools cannot make one. The checkout's own folder may be reached
 * through a link (macOS temp folders are), and Claude Code reports paths by the real one, so `root` may
 * list both spellings; a path inside either is inside.
 */
export function placeInRoot(file: string, root: string | readonly string[]): Placement {
  if (typeof root !== 'string') {
    if (!file.startsWith('/'))
      return root.length === 0 ? { at: 'outside' } : placeInRoot(file, root[0] ?? '')
    let placed: Placement = { at: 'outside' }
    for (const spelling of root) {
      placed = placeInRoot(file, spelling)
      if (placed.at !== 'outside') break
    }
    return placed
  }
  const base = withoutEndSlashes(root)
  let relative = file
  if (file.startsWith('/')) {
    if (withoutEndSlashes(file) === base) return { at: 'root' }
    if (!file.startsWith(`${base}/`)) return { at: 'outside' }
    relative = file.slice(base.length + 1)
  }
  const parts: string[] = []
  for (const part of relative.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.pop() === undefined) return { at: 'outside' }
      continue
    }
    parts.push(part)
  }
  return parts.length === 0 ? { at: 'root' } : { at: 'inside', rel: parts.join('/') }
}

/** The path of `file` inside `root` with `.` and `..` resolved, or null when it leaves the root. */
function insideRoot(file: string, root: string | readonly string[]): string | null {
  const placed = placeInRoot(file, root)
  return placed.at === 'inside' ? placed.rel : null
}

type Span = { start: number; end: number }

/**
 * The lines a Read covers: from `offset` (1-based; 0 is taken as 1) for `limit` lines, 2000 when it
 * gave none. A larger `limit` is cut to 2000 too: the tool's real per-call cap is not measured, so
 * no call is credited with more than the default window.
 */
function windowOf(call: ToolCall): Span {
  const start = Math.max(1, call.offset ?? 1)
  const length = Math.min(
    call.limit ?? DEFAULT_READ_LINES,
    call.shown ?? DEFAULT_READ_LINES,
    DEFAULT_READ_LINES,
  )
  return { start, end: start + length - 1 }
}

function merge(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start)
  const out: Span[] = []
  for (const span of sorted) {
    const last = out[out.length - 1]
    if (last !== undefined && span.start <= last.end + 1) last.end = Math.max(last.end, span.end)
    else out.push({ ...span })
  }
  return out
}

/**
 * The files (comparable paths inside the checkout) that some Read opened successfully: the call
 * worked and its window was usable. Which lines the window covered is not asked.
 */
export function filesRead(
  toolCalls: readonly ToolCall[],
  root: string | readonly string[],
): Set<string> {
  const files = new Set<string>()
  for (const call of toolCalls) {
    if (call.tool !== 'Read' || call.path === null || call.path.endsWith('/')) continue
    const inside = insideRoot(call.path, root)
    if (inside === null || call.invalidWindow === true || call.ok !== true) continue
    if (call.shown === 0) continue
    files.add(comparablePath(inside))
  }
  return files
}

/**
 * Media and fonts only: images, fonts, audio and video. These are the files that may count as reviewed
 * without being opened. Compiled code (.class, .jar, .wasm), native libraries (.so, .dylib, .dll, .exe),
 * archives and PDFs are not here: a change to one is never counted as reviewed unread, and always stops the
 * review for the owner, whatever was read.
 */
const MEDIA_AND_FONT_EXTENSIONS = new Set([
  // images
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'ico',
  'bmp',
  'tif',
  'tiff',
  'avif',
  'heic',
  // fonts
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  // audio and video
  'mp3',
  'mp4',
  'm4a',
  'mov',
  'wav',
  'ogg',
  'webm',
  'flac',
])

function knownMedia(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 && MEDIA_AND_FONT_EXTENSIONS.has(name.slice(dot + 1))
}

type Content = { binaryByContent: boolean; executable: boolean }

function unreadableKind(
  file: DiffFile,
  isRegular: boolean | undefined,
  content: Content,
): FileCoverage['unreadable'] {
  if (file.mode === '120000') return 'symlink'
  if (file.mode === '160000') return 'submodule'
  if (isRegular === false) return 'not-a-file'
  if (file.binary) return 'binary'
  const executable = content.executable || file.mode === '100755'
  const media = knownMedia(file.path) && (file.oldPath === null || knownMedia(file.oldPath))
  const anyMedia = knownMedia(file.path) || (file.oldPath !== null && knownMedia(file.oldPath))
  // Git prints no Binary line for a rename at 100% or a mode change alone, so those are told apart by
  // the checkout: an executable media file, or a file with a NUL byte that is not plain media.
  if (executable && anyMedia) return 'binary'
  if (content.binaryByContent && !(media && !executable)) return 'binary'
  return undefined
}

export function computeCoverage(input: CoverageInput): Coverage {
  let readCalls = 0
  let grepCalls = 0
  let globCalls = 0
  let readsOutsideRoot = 0
  let readsInvalidWindow = 0
  const changedKeys = new Set(input.changedPaths.map(comparablePath))
  let changedReads = 0
  const spansByFile = new Map<string, Span[]>()
  const openedFiles = new Set<string>()
  for (const call of input.toolCalls) {
    if (call.tool === 'Grep') grepCalls++
    if (call.tool === 'Glob') globCalls++
    if (call.tool !== 'Read') continue
    readCalls++
    if (call.path === null || call.path.endsWith('/')) continue
    const inside = insideRoot(call.path, input.root)
    if (inside === null) {
      readsOutsideRoot++
      continue
    }
    if (call.invalidWindow === true) {
      readsInvalidWindow++
      continue
    }
    // a Read that returned nothing that can be counted opened nothing
    if (call.ok !== true || call.shown === 0) continue
    const key = comparablePath(inside)
    if (changedKeys.has(key)) changedReads++
    openedFiles.add(key)
    if (call.noLines !== true)
      spansByFile.set(key, [...(spansByFile.get(key) ?? []), windowOf(call)])
  }

  const required: FileCoverage[] = []
  const notOpened: NotOpened[] = []
  const unparsed: string[] = []
  const seen = new Map<string, string>()
  for (const path of input.changedPaths) {
    const key = comparablePath(path)
    const first = seen.get(key)
    if (first !== undefined) {
      if (first !== path) unparsed.push(path)
      continue
    }
    seen.set(key, path)
    const file = findDiffFile(input.diff, path)
    if (file === undefined) {
      unparsed.push(path)
      continue
    }
    const risky =
      classifyPath(path).length > 0 ||
      (file.oldPath !== null && classifyPath(file.oldPath).length > 0)
    // Default deny: every changed file is required, except a deletion (nothing is left to open) and a
    // known binary for which every one of these holds.
    const exemptBinary =
      file.binary &&
      file.hunks.length === 0 &&
      !file.modeChanged &&
      (file.mode === null || file.mode === '100644') &&
      !risky &&
      knownMedia(path) &&
      (file.oldPath === null || knownMedia(file.oldPath))
    if (file.status === 'deleted') notOpened.push({ path, reason: 'deleted' })
    else if (exemptBinary) notOpened.push({ path, reason: 'binary' })
    else {
      const unreadable = unreadableKind(file, input.regularFiles?.has(key), {
        binaryByContent: input.binaryByContent?.has(key) === true,
        executable: input.executable?.has(key) === true,
      })
      const read = unreadable === undefined && openedFiles.has(key)
      const linesShown = read && !noReadCanCover({ path, hunks: file.hunks })
      const spans = linesShown ? merge(spansByFile.get(key) ?? []) : []
      const hunks = file.hunks.map((hunk) => ({
        ...hunk,
        covered: spans.some((span) => hunk.start >= span.start && hunk.end <= span.end),
      }))
      required.push({
        ...(unreadable === undefined ? {} : { unreadable }),
        path,
        hunks,
        read,
        // A file with no hunks (a pure rename, a mode change, an empty file) has none to cover: it counts once it was read.
        covered: hunks.length === 0 ? read : hunks.every((hunk) => hunk.covered),
      })
    }
  }
  const unlisted = input.diff.files
    .map((file) => file.path)
    .filter((path) => !seen.has(comparablePath(path)))

  return {
    noRead: changedReads === 0,
    binaryFiles: notOpened.filter((file) => file.reason === 'binary').map((file) => file.path),
    required,
    filesCovered: required.filter((f) => f.covered).map((f) => f.path),
    filesPartial: required.filter((f) => f.read && !f.covered).map((f) => f.path),
    filesNotRead: required.filter((f) => !f.read).map((f) => f.path),
    hunksCovered: required.reduce((n, f) => n + f.hunks.filter((h) => h.covered).length, 0),
    hunksTotal: required.reduce((n, f) => n + f.hunks.length, 0),
    notOpened,
    unparsed,
    unlisted,
    readCalls,
    grepCalls,
    globCalls,
    readsOutsideRoot,
    readsInvalidWindow,
  }
}
