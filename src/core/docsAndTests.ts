// Which unread files a small targeted read pass may open before the full-read guard decides: ordinary
// documentation and ordinary test files, and nothing else. Pure: it reads a coverage and the changed files
// and answers with the files to open, or null for "no pass".
//
//   coverage (required files no Read covered in full) ─┐
//   changed files (path, old path, modes, lines) ──────┼─► readTargets ─► the files to open | null
//                                                      │
//   null when any one of these holds:
//     - nothing is unread                                 (nothing to do)
//     - a changed file anywhere is sensitive              (an approval is never given, whatever is read)
//     - more than READ_PASS_MAX_FILES files are unread    (not small)
//     - one unread file is not a document or a test       (the pass could not clear the guard)
//     - one unread file can never be covered              (a link, a submodule, a binary)
//     - one unread file changes lines past line 2000      (one Read of the file would not cover it)
//
// The pass only decides whether a file counts as read in full; it never adds a finding and the guard is
// not loosened: a file counts only when the coverage proof (coverage.ts) says a successful Read covered every
// changed hunk of it.
//
// A document is a Markdown, reStructuredText or AsciiDoc file (or one of the few plain-text names for a readme,
// changelog, changes or history file). A test is a file with a listed source extension whose name says it is
// a test (`x.test.ts`, `x.spec.py`, `x_test.go`) or that sits in a `test`, `tests` or `__tests__` folder. Either
// must also be an ordinary file by publication-files.ts (no hidden folder, nothing that runs at build time),
// not sensitive, a regular file (mode 100644) on every side of the change, and on every side of a rename.
// When in doubt a file is neither and the guard holds as before.

import { DEFAULT_READ_LINES } from './coverage.js'
import { comparablePath } from './diffParse.js'
import type { Coverage } from './coverage.js'
import {
  DOCS_EXTENSIONS,
  DOCS_TEXT_NAMES,
  SOURCE_EXTENSIONS,
  chartRootsOf,
  firstSensitiveKind,
  isOrdinaryFile,
  sensitiveKind,
} from './publication-files.js'
import type { ChangedFile } from './publication-types.js'

/** The most files one read pass opens. Reviews that leave more unread than this are not the small case the pass is for. */
export const READ_PASS_MAX_FILES = 8

/**
 * The last line a changed hunk of a file may end on: the lines one Read call returns by default, so a single call
 * with no window covers every changed line and the file is small enough to open whole.
 */
export const READ_PASS_MAX_LINE = DEFAULT_READ_LINES

const REGULAR_MODE = '100644'
const TEST_NAME = /(\.(test|spec)|_test)\.[a-z0-9]+$/
/** A folder with one of these names holds product code or tooling, whatever the file is called: never a test. */
const NOT_TEST_FOLDERS: ReadonlySet<string> = new Set([
  'node_modules',
  'vendor',
  'pages',
  'app',
  'routes',
  'scripts',
  'bin',
])
/** Markdown in these folders is loaded by tools as instructions, so it is not documentation. */
const INSTRUCTION_FOLDERS: ReadonlySet<string> = new Set([
  'commands',
  'agents',
  'rules',
  'prompts',
  'skills',
])

const folderNames = (path: string): string[] => path.toLowerCase().split('/').slice(0, -1)
const baseOf = (path: string): string => path.toLowerCase().split('/').pop() ?? ''

function isDocumentPath(path: string): boolean {
  if (folderNames(path).some((folder) => INSTRUCTION_FOLDERS.has(folder))) return false
  const name = baseOf(path)
  const dot = name.lastIndexOf('.')
  return DOCS_TEXT_NAMES.has(name) || (dot > 0 && DOCS_EXTENSIONS.has(name.slice(dot + 1)))
}

function isTestPath(path: string): boolean {
  if (folderNames(path).some((folder) => NOT_TEST_FOLDERS.has(folder))) return false
  const name = baseOf(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 && SOURCE_EXTENSIONS.has(name.slice(dot + 1)) && TEST_NAME.test(name)
}

/** Whether one changed file is an ordinary document or test file, by its path alone and its modes; every side of a rename counts. */
export function isDocOrTestFile(file: ChangedFile, chartRoots: string[] = []): boolean {
  if (file.modes === undefined || file.modes.length === 0) return false
  if (!file.modes.every((mode) => mode === REGULAR_MODE)) return false
  if (!isOrdinaryFile(file) || sensitiveKind(file, chartRoots) !== null) return false
  return [file.path, file.oldPath].every(
    (path) => path === null || (!path.includes('\\') && (isDocumentPath(path) || isTestPath(path))),
  )
}

/**
 * The files the read pass opens, or null when it must not run. `coverage` is the coverage after every pass that
 * counts; `changed` is every changed file of the pull request, so a sensitive file anywhere stops the pass.
 */
export function readTargets(coverage: Coverage, changed: ChangedFile[]): string[] | null {
  const unread = coverage.required.filter((file) => !file.covered)
  if (unread.length === 0 || unread.length > READ_PASS_MAX_FILES) return null
  if (firstSensitiveKind(changed) !== null) return null
  const chartRoots = chartRootsOf(changed)
  const targets: string[] = []
  for (const file of unread) {
    if (file.unreadable !== undefined) return null
    if (file.hunks.some((hunk) => hunk.end > READ_PASS_MAX_LINE)) return null
    const key = comparablePath(file.path)
    const found = changed.find((one) => comparablePath(one.path) === key)
    if (found === undefined || !isDocOrTestFile(found, chartRoots)) return null
    targets.push(file.path)
  }
  return targets
}
