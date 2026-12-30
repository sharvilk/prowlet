// What a big pull request is made of, worked out by code from the diff alone: for every changed file its kind,
// how closely it is read, and its size. No model has a say here; the diagnosis pass may only raise a level.
//
//   diff + git's file list ──► one BigFile each ──► isBig(files, bar)
//
//   full     everything not plainly one of the other two
//   lighter  tests and documents
//   skimmed  lockfiles, installed packages (node_modules) and recorded data inside a test or fixture folder:
//            the model sees names, sizes and a few samples, while the pre-trust scan still reads every line
//
// Data is skimmed only in a data folder that is, or lies below, a test folder (a bare fixtures or recordings folder
// can be what a framework loads in production), and only when no other changed file that is not data names it or
// its folder: data the program or a test uses is read, after the code and the tests. Markup (.html, .xml) can be the product
// itself, so it is skimmed only under __snapshots__ or cassettes. node_modules below src is code.
//
// Never skimmed, whatever folder it is in: anything under db/, config/, deploy/, public/, static/, infra*/, k8s/
// or helm/, a configuration file (YAML, TOML, INI, .env, package.json, tsconfig, CMakeLists.txt), and anything on
// the risk list but a lockfile. When unsure a file is read: an executable, a link, a binary that is no recording.
// A file that says a tool generated it is read like any other; a large one is only read last.

import { changedFilesOf } from './changedFiles.js'
import { parseDiff } from './diffParse.js'
import { isDocumentPath, isTestPath } from './docsAndTests.js'
import { classifyPath } from './fileKinds.js'
import { chartRootsOf, firstSensitiveKind } from './publication-files.js'
import type { ChangedFile } from './publication-types.js'

export type ReadLevel = 'full' | 'lighter' | 'skimmed'
export type BigKind =
  'source' | 'sensitive' | 'test' | 'document' | 'data' | 'snapshot' | 'vendored' | 'lockfile'

export type BigFile = {
  /** The path as git lists it. */
  path: string
  kind: BigKind
  level: ReadLevel
  added: number
  removed: number
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  /** The file's own part of the diff. */
  section: string
  /** Data that is read because a changed file names it; it goes after the code and the tests. */
  named?: true
  /** A tool says it generated this large file: it is read after the others. */
  generatedLarge?: boolean
  /** Lines of this part of the diff were cut away, so no prompt shows them. */
  cut?: boolean
}

/** The size from which a pull request is reviewed in parts; null turns that side off. */
export type BigBar = { minLines: number | null; minFiles: number | null }

export const LEVELS: readonly ReadLevel[] = ['skimmed', 'lighter', 'full']

/** Folders whose recorded data is test material. */
const DATA_FOLDERS = new Set([
  'test',
  'tests',
  '__tests__',
  'fixture',
  'fixtures',
  '__fixtures__',
  'testdata',
  'test-data',
  '__snapshots__',
  'cassettes',
  'recordings',
])
/** Test folders: a data folder counts only when it is one of these or lies below one. */
const TEST_ROOTS = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'e2e',
  'testdata',
  'test-data',
  '__fixtures__',
  '__snapshots__',
  'cassettes',
])
const DATA_FILE = /\.(json|jsonl|ndjson|csv|txt|snap|har|xml|html)$/
const MARKUP_FILE = /\.(xml|html)$/
/** Where markup is nothing but recorded test material. */
const MARKUP_FOLDERS = new Set(['__snapshots__', 'cassettes'])
/** Recordings git calls binary. */
const BINARY_RECORDING = /\.(har|snap|pcap|pcapng)$/
/** Folders whose content runs, configures or is served, whatever it looks like. */
const READ_FOLDER = /^(db|config|deploy|public|static|infra.*|k8s|helm)$/
/** A file by these names configures a tool, wherever it lies. */
const CONFIG_NAME =
  /^(\..*|cmakelists\.txt|package\.json|tsconfig.*\.json|jsconfig\.json|.*\.config\.json|config\.json|settings\.json|.*\.(ya?ml|toml|ini))$|\.env(\.|$)/
/** The notes real generators write. */
const GENERATED_MARK = /@generated\b|\bCode generated\b.*\bDO NOT EDIT\b/
/** How far into a file a "this is generated" note is looked for, and from what size such a file is read last. */
const GENERATED_LINES = 5
const GENERATED_LARGE_CHARS = 20_000

const GIT_HEADER = 'diff --git '

/** The diff cut at each file's header; a line inside a hunk never starts with it. */
export function diffSections(diff: string): Map<string, string> {
  const sections: string[][] = []
  for (const row of diff.split('\n')) {
    if (row.startsWith(GIT_HEADER)) sections.push([row])
    else sections.at(-1)?.push(row)
  }
  const out = new Map<string, string>()
  for (const rows of sections) {
    const text = rows.join('\n')
    const file = parseDiff(text).files[0]
    if (file === undefined) continue
    const before = out.get(file.path)
    out.set(file.path, before === undefined ? text : `${before}\n${text}`)
  }
  return out
}

function isRecordedData(folders: readonly string[], name: string, binary: boolean): boolean {
  if (!(binary ? BINARY_RECORDING : DATA_FILE).test(name)) return false
  const named = MARKUP_FILE.test(name) ? MARKUP_FOLDERS : DATA_FOLDERS
  return (
    folders.some((folder) => named.has(folder)) && folders.some((folder) => TEST_ROOTS.has(folder))
  )
}

/** Where the installed-packages folder is among a path's parts, in any case; -1 when none is. */
export const installedAt = (parts: readonly string[]): number =>
  parts.findIndex((part) => part.toLowerCase() === 'node_modules')

function kindOfOne(path: string, binary: boolean, chartRoots: string[]): [BigKind, ReadLevel] {
  const parts = path.toLowerCase().split('/')
  const name = parts.pop() ?? ''
  const risks = classifyPath(path, chartRoots)
  const lockfile = risks.length > 0 && risks.every((risk) => risk === 'lockfile')
  if (parts.some((folder) => READ_FOLDER.test(folder))) {
    return [risks.length > 0 ? 'sensitive' : 'source', 'full']
  }
  if (lockfile) return ['lockfile', 'skimmed']
  if (risks.length > 0) return ['sensitive', 'full']
  if (!CONFIG_NAME.test(name)) {
    const installed = installedAt(parts)
    if (installed >= 0 && !parts.slice(0, installed).includes('src')) {
      return ['vendored', 'skimmed']
    }
    if (isRecordedData(parts, name, binary)) {
      return [name.endsWith('.snap') ? 'snapshot' : 'data', 'skimmed']
    }
  }
  if (binary) return ['source', 'full']
  if (isTestPath(path)) return ['test', 'lighter']
  if (isDocumentPath(path)) return ['document', 'lighter']
  return ['source', 'full']
}

function kindOf(file: ChangedFile, chartRoots: string[], binary: boolean): [BigKind, ReadLevel] {
  const paths = [file.path, ...(file.oldPath === null ? [] : [file.oldPath])]
  // A link, a submodule or an executable is never read less than in full.
  if ((file.modes ?? []).some((mode) => mode !== null && mode !== '100644'))
    return ['source', 'full']
  // A rename counts on both sides: the closer of the two levels wins.
  const [kind, level] = paths
    .map((path) => kindOfOne(path, binary, chartRoots))
    .reduce((closest, next) =>
      LEVELS.indexOf(next[1]) > LEVELS.indexOf(closest[1]) ? next : closest,
    )
  // The rules that stop an approval look at more than a path (a chart, the changed lines): they win too.
  const sensitive = firstSensitiveKind([file])
  if (sensitive !== null && sensitive !== 'lockfile') return ['sensitive', 'full']
  return [kind, level]
}

/** Whether the first lines of the new file, as far as the diff shows them, say a tool generated it. */
function saysGenerated(section: string): boolean {
  const rows = section.split('\n')
  const at = rows.findIndex((row) => /^@@ [^@]*\+1[, ]/.test(row))
  if (at < 0) return false
  return rows
    .slice(at + 1)
    .filter((row) => !row.startsWith('-'))
    .slice(0, GENERATED_LINES)
    .some((row) => GENERATED_MARK.test(row))
}

/** One entry for every file git lists as changed; a file the diff does not show is read in full. */
export function bigFacts(diff: string, changedPaths: readonly string[]): BigFile[] {
  const changed = changedFilesOf(diff)
  const byPath = new Map(changed.map((file) => [file.path, file]))
  const parsed = new Map(parseDiff(diff).files.map((file) => [file.path, file]))
  const sections = diffSections(diff)
  const chartRoots = chartRootsOf(changed)
  const files = changedPaths.map((path): BigFile => {
    const file = byPath.get(path)
    const shown = parsed.get(path)
    const section = sections.get(path) ?? ''
    if (file === undefined || shown === undefined) {
      return {
        path,
        kind: 'source',
        level: 'full',
        added: 0,
        removed: 0,
        status: 'modified',
        section,
      }
    }
    const [kind, level] = kindOf(file, chartRoots, shown.binary)
    const lines = file.changedLines ?? []
    const added = lines.filter((line) => line.startsWith('+')).length
    return {
      path,
      kind,
      level,
      added,
      removed: lines.length - added,
      status: shown.status,
      section,
      ...(level !== 'skimmed' && section.length >= GENERATED_LARGE_CHARS && saysGenerated(section)
        ? { generatedLarge: true }
        : {}),
    }
  })
  return readNamedData(files)
}

/** The changed lines and their context, without the headers that carry the file's own path. */
function hunksOf(section: string): string {
  const at = section.indexOf('\n@@')
  return at < 0 ? '' : section.slice(at)
}

/** Data that a changed file which is not data names, by its file name or by its folder, is read in full. */
function readNamedData(files: BigFile[]): BigFile[] {
  const others = files
    .filter((file) => file.level !== 'skimmed')
    .map((file) => hunksOf(file.section))
    .join('\n')
  const known = new Map<string, boolean>()
  const names = (text: string): boolean => {
    const found = known.get(text) ?? others.includes(text)
    known.set(text, found)
    return found
  }
  return files.map((file): BigFile => {
    if (file.kind !== 'data' && file.kind !== 'snapshot') return file
    const parts = file.path.split('/')
    const name = parts.pop() ?? ''
    // The last two folders, so that one common word such as "tests" alone names nothing.
    const folder = parts.length > 1 ? parts.slice(-2).join('/') : `${parts.join('')}/`
    return names(name) || names(folder) ? { ...file, level: 'full', named: true } : file
  })
}

/** Whether a pull request is past either bar. */
export function pastBar(lines: number, files: number, bar: BigBar): boolean {
  return (
    (bar.minLines !== null && lines >= bar.minLines) ||
    (bar.minFiles !== null && files >= bar.minFiles)
  )
}

export function isBig(diff: string, changedFiles: number, bar: BigBar): boolean {
  if (bar.minLines === null && bar.minFiles === null) return false
  const lines = changedFilesOf(diff).reduce((n, file) => n + (file.changedLines?.length ?? 0), 0)
  return pastBar(lines, changedFiles, bar)
}

/** Files and changed lines from `git diff --numstat -z`, for a diff not read yet; a binary counts no lines. */
export function numstatTotals(numstat: string): { lines: number; files: number } {
  let lines = 0
  let files = 0
  for (const entry of numstat.split('\0')) {
    const counted = /^(\d+|-)\t(\d+|-)\t/.exec(entry)
    if (counted === null) continue
    files++
    lines +=
      Number(counted[1] === '-' ? 0 : counted[1]) + Number(counted[2] === '-' ? 0 : counted[2])
  }
  return { lines, files }
}
