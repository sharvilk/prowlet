// Which unread files a small targeted read pass may open before the full-read guard decides: ordinary
// documentation and ordinary test files, and nothing else. Pure: it reads a coverage, the changed files and the
// text of the unread documents, and answers with the files to open, or null for "no pass".
//
//   coverage (required files no Read covered in full) ─┐
//   changed files (path, old path, modes, lines) ──────┼─► readTargets ─► the files to open | null
//   text of each unread document (from the checkout) ──┘
//
//   null when any one of these holds:
//     - nothing is unread                                 (nothing to do)
//     - a changed file anywhere is sensitive              (an approval is never given, whatever is read)
//     - more than READ_PASS_MAX_FILES files are unread    (not a handful)
//     - one unread file is not a document or a test       (the pass could not clear the guard)
//     - one unread file can never be covered              (a link, a submodule, a binary)
//     - one unread file changes a line past line 2000     (one Read of lines 1 to 2000 would not cover it)
//
// This is a heuristic on paths, modes and a text check, and it is stricter on purpose. Every changed line of every
// file is in every lens's diff; the pass only stands in for the unchanged rest of an unread file, which is why a
// wrong guess costs little. The pass decides only whether a file counts as read; it never adds a finding, and a
// file counts only when the coverage proof (coverage.ts) says a successful Read covered every changed hunk of it.
// The file itself may be much longer than 2000 lines: only its changed lines have to lie within the first 2000.
//
// A document is a Markdown, reStructuredText or AsciiDoc file (or one of the plain-text names for a readme,
// changelog, changes or history file), with no path segment `commands`, `agents`, `rules`, `prompts` or `skills`
// (tools load those as instructions), and whose text has no line that, after an optional byte-order mark
// and leading spaces or tabs, starts with `import` or `export` followed by a space, a tab, `{` or `*`, or with
// `<script`. That is all the check looks for: an MDX expression such as `{new Date().getFullYear()}`, a global
// component such as `<Tabs>` and a VitePress `{{ }}` still pass. A document whose text could not be read is not one.
// A test is a file whose name says it is one in a language where that keeps it out of the product: Go `_test.go`,
// Python `test_*.py` or `*_test.py`, and `.test.` or `.spec.` before a JavaScript or TypeScript extension (js, jsx,
// mjs, cjs, ts, tsx, mts, cts); never under a path segment `node_modules`, `vendor`, `pages`, `app`, `routes`,
// `scripts`, `bin`, `commands`, `plugins`, `api`, `functions` or `public` (frameworks load every file there).
// Either must also be an ordinary file by publication-files.ts (no hidden folder, nothing that runs at build time),
// not sensitive, a regular file (mode 100644) on every side of the change, with no backslash in the path, and a
// rename must stay in its folder. When in doubt a file is neither and the guard holds as before.

import { comparablePath } from './diffParse.js'
import type { Coverage, FileCoverage } from './coverage.js'
import {
  DOCS_EXTENSIONS,
  DOCS_TEXT_NAMES,
  INSTRUCTION_FOLDERS,
  chartRootsOf,
  firstSensitiveKind,
  isOrdinaryFile,
  sensitiveKind,
} from './publication-files.js'
import type { ChangedFile } from './publication-types.js'
import { endsPastOneRead, readWindows } from './readWindows.js'

/** The most files one read pass opens. Reviews that leave more unread than this are not the small case the pass is for. */
export const READ_PASS_MAX_FILES = 8

/** The most bytes of a document's text that is read to look for code lines; a longer document is not read and so is not plain. */
export const READ_PASS_MAX_DOC_BYTES = 1024 * 1024

const REGULAR_MODE = '100644'
const JS_TEST = /\.(test|spec)\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/
const GO_TEST = /_test\.go$/
const PYTHON_TEST = /^test_.*\.py$|_test\.py$/
/** A folder with one of these names holds product code or tooling, whatever the file is called: never a test. */
const NOT_TEST_FOLDERS: ReadonlySet<string> = new Set([
  'node_modules',
  'vendor',
  'pages',
  'app',
  'routes',
  'scripts',
  'bin',
  'commands',
  'plugins',
  'api',
  'functions',
  'public',
])
/** A line that makes Markdown code to a site generator (MDX imports and exports, a Vue script block). */
const CODE_LINE = /^[ \t]*((import|export)[ \t{*]|<script)/m

const folderNames = (path: string): string[] => path.toLowerCase().split('/').slice(0, -1)
const baseOf = (path: string): string => path.toLowerCase().split('/').pop() ?? ''
const folderOf = (path: string): string => path.toLowerCase().split('/').slice(0, -1).join('/')

/** Whether a path names a document by its path alone: the text is checked separately (`isPlainText`). */
export function isDocumentPath(path: string): boolean {
  if (folderNames(path).some((folder) => INSTRUCTION_FOLDERS.has(folder))) return false
  const name = baseOf(path)
  const dot = name.lastIndexOf('.')
  return DOCS_TEXT_NAMES.has(name) || (dot > 0 && DOCS_EXTENSIONS.has(name.slice(dot + 1)))
}

/** Whether the text of a document has no line a site generator would run as code; null (unreadable) is not plain. */
export const isPlainText = (text: string | null): boolean =>
  text !== null && !CODE_LINE.test(text.replace(/^\uFEFF/, ''))

/** Whether a path's name says it is a test, in a language where that keeps it out of the product. */
export function isTestPath(path: string): boolean {
  if (folderNames(path).some((folder) => NOT_TEST_FOLDERS.has(folder))) return false
  const name = baseOf(path)
  return JS_TEST.test(name) || GO_TEST.test(name) || PYTHON_TEST.test(name)
}

/** Whether one changed file is an ordinary document or test file, by its path alone and its modes; every side of a rename counts. */
export function isDocOrTestFile(file: ChangedFile, chartRoots: string[] = []): boolean {
  if (file.modes === undefined || file.modes.length === 0) return false
  if (!file.modes.every((mode) => mode === REGULAR_MODE)) return false
  if (!isOrdinaryFile(file) || sensitiveKind(file, chartRoots) !== null) return false
  if (file.oldPath !== null && folderOf(file.oldPath) !== folderOf(file.path)) return false
  return [file.path, file.oldPath].every(
    (path) => path === null || (!path.includes('\\') && (isDocumentPath(path) || isTestPath(path))),
  )
}

/**
 * Whether the read pass can be given this one unread file: an ordinary document or test file, a document whose text is
 * plain, and, where one Read cannot return it whole (`large` by its bytes, or a changed line past what a Read returns),
 * few enough changed ranges to be asked for in windows.
 */
export function readPassTakes(
  file: FileCoverage,
  changed: ChangedFile[],
  text: string | null,
  large: boolean,
): boolean {
  if (file.unreadable !== undefined) return false
  const key = comparablePath(file.path)
  const found = changed.find((one) => comparablePath(one.path) === key)
  if (found === undefined || !isDocOrTestFile(found, chartRootsOf(changed))) return false
  if (isDocumentPath(file.path) && !isPlainText(text)) return false
  return (!large && !endsPastOneRead(file.hunks)) || readWindows(file.hunks) !== null
}

/**
 * The files the read pass opens, or null when it must not run. `coverage` is the coverage after every pass that
 * counts; `changed` is every changed file of the pull request, so a sensitive file anywhere stops the pass.
 */
export function readTargets(
  coverage: Coverage,
  changed: ChangedFile[],
  /** The text of each unread document, by its path as the coverage names it; null for one that could not be read. */
  texts: ReadonlyMap<string, string | null> = new Map(),
  /** The paths too large in bytes to be returned whole by one Read. */
  large: ReadonlySet<string> = new Set(),
): string[] | null {
  const unread = coverage.required.filter((file) => !file.covered)
  if (unread.length === 0 || unread.length > READ_PASS_MAX_FILES) return null
  if (firstSensitiveKind(changed) !== null) return null
  const takes = (file: FileCoverage): boolean =>
    readPassTakes(file, changed, texts.get(file.path) ?? null, large.has(file.path))
  return unread.every(takes) ? unread.map((file) => file.path) : null
}
