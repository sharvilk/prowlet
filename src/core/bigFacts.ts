// What a big pull request is made of, worked out by code from the diff alone: for every changed file its kind,
// how closely it is read, and its size. No model has a say here; the diagnosis pass may only raise a level.
//
//   diff + git's file list ──► one BigFile each ──► isBig(files, bar)
//
//   full     source, configuration, anything on the risk list, anything not plainly something else
//   lighter  tests and documents
//   skimmed  recorded data and snapshots, generated data, vendored files, lockfiles: the model sees names,
//            sizes and a few samples, while the pre-trust scan still reads every line
//
// When unsure a file goes one level closer: an executable, a link, a binary, a risk file (but a lockfile), a
// data file outside a test, fixture or snapshot folder and a configuration name are all read in full.

import { changedFilesOf } from './changedFiles.js'
import { parseDiff } from './diffParse.js'
import { isDocumentPath, isTestPath } from './docsAndTests.js'
import { classifyPath } from './fileKinds.js'
import { chartRootsOf, firstSensitiveKind } from './publication-files.js'
import type { ChangedFile } from './publication-types.js'

export type ReadLevel = 'full' | 'lighter' | 'skimmed'
export type BigKind =
  | 'source'
  | 'sensitive'
  | 'test'
  | 'document'
  | 'data'
  | 'snapshot'
  | 'generated'
  | 'vendored'
  | 'lockfile'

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
}

/** The size from which a pull request is reviewed in parts; null turns that side off. */
export type BigBar = { minLines: number | null; minFiles: number | null }

export const LEVELS: readonly ReadLevel[] = ['skimmed', 'lighter', 'full']

const VENDOR_FOLDERS = new Set(['vendor', 'node_modules', 'third_party'])
const DATA_FOLDERS = new Set([
  'test',
  'tests',
  '__tests__',
  'testdata',
  'test-data',
  'fixtures',
  'fixture',
  '__fixtures__',
  'snapshots',
  '__snapshots__',
  'mocks',
  '__mocks__',
  'recordings',
  'cassettes',
])
const DATA_FILE = /\.(json|jsonl|ndjson|csv|tsv|xml|ya?ml|har|txt|log|html|http|snap)$/
/** A data file by these names configures a tool, wherever it lies. */
const CONFIG_NAME =
  /^(\..*|package\.json|tsconfig.*\.json|jsconfig\.json|.*\.config\.(json|ya?ml)|config\.(json|ya?ml)|settings\.(json|ya?ml)|(docker-)?compose.*\.ya?ml)$/
const GENERATED_MARK = /@generated|\bDO NOT EDIT\b|\bauto-?generated\b/i
/** How far into a file a "this is generated" note is looked for. */
const GENERATED_LINES = 5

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

/** Whether the first lines of the new file, as far as the diff shows them, say it is generated. */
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

function kindOfOne(path: string, section: string): [BigKind, ReadLevel] {
  const parts = path.toLowerCase().split('/')
  const name = parts.pop() ?? ''
  if (parts.some((folder) => VENDOR_FOLDERS.has(folder))) return ['vendored', 'skimmed']
  if (name.endsWith('.snap') || parts.includes('__snapshots__')) return ['snapshot', 'skimmed']
  if (DATA_FILE.test(name) && !CONFIG_NAME.test(name)) {
    if (parts.some((folder) => DATA_FOLDERS.has(folder))) return ['data', 'skimmed']
    if (saysGenerated(section)) return ['generated', 'skimmed']
  }
  if (isTestPath(path)) return ['test', 'lighter']
  if (isDocumentPath(path)) return ['document', 'lighter']
  return ['source', 'full']
}

function kindOf(
  file: ChangedFile,
  section: string,
  chartRoots: string[],
  binary: boolean,
): [BigKind, ReadLevel] {
  const paths = [file.path, ...(file.oldPath === null ? [] : [file.oldPath])]
  // A link, a submodule, an executable or a binary is never read less than in full.
  if (binary || (file.modes ?? []).some((mode) => mode !== null && mode !== '100644'))
    return ['source', 'full']
  const risks = paths.flatMap((path) => classifyPath(path, chartRoots))
  if (risks.length > 0 && risks.every((risk) => risk === 'lockfile')) return ['lockfile', 'skimmed']
  if (risks.length > 0 || firstSensitiveKind([file]) !== null) return ['sensitive', 'full']
  // A rename counts on both sides: the closer of the two levels wins.
  return paths
    .map((path) => kindOfOne(path, section))
    .reduce((closest, next) =>
      LEVELS.indexOf(next[1]) > LEVELS.indexOf(closest[1]) ? next : closest,
    )
}

/** One entry for every file git lists as changed; a file the diff does not show is read in full. */
export function bigFacts(diff: string, changedPaths: readonly string[]): BigFile[] {
  const changed = changedFilesOf(diff)
  const byPath = new Map(changed.map((file) => [file.path, file]))
  const parsed = new Map(parseDiff(diff).files.map((file) => [file.path, file]))
  const sections = diffSections(diff)
  const chartRoots = chartRootsOf(changed)
  return changedPaths.map((path): BigFile => {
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
    const [kind, level] = kindOf(file, section, chartRoots, shown.binary)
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
    }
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
