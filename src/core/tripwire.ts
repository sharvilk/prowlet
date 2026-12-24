// The tripwire: a pass that touched anything outside its checkout fails the review. The deny rules
// (engineArgs.ts) are meant to make that impossible for the folders that matter; this is the check
// that does not trust them. It reads the tool calls a pass made, never what the tools returned.
//
//   a pass's tool calls ─► for each call, the paths it named:
//        Read   file_path
//        Grep   path (none: the checkout)
//        Glob   path (none: the checkout) and the pattern, which may be absolute (then the folder it is searched
//               from is judged), start with `~`, climb out with `..`, or hold `{a,b}` alternatives that do
//   each path ─► inside the checkout? (placeInRoot, coverage.ts: `.` and `..` resolved; `~` is outside)
//        outside and the call worked (or has no result) ─► the pass TRIPS
//        outside and the call failed ─► only counted: that is the deny rule or `dontAsk` doing its job
//
// Limits, stated so nobody reads more into it: it compares paths as text, with no file system access
// (the checkout holds no links, so that is exact inside it); and a Grep's search pattern or `glob`
// filter is not a path and is not looked at. What cannot be judged counts as outside: a path over PATH_MAX
// characters, a pattern over PATTERN_MAX, and one over PATH_MAX that holds a way up or out.

import { placeInRoot } from './coverage.js'
import { aliasesOf } from './pathAliases.js'
import { PATH_MAX } from './streamRun.js'
import type { ToolCall } from './streamRun.js'

/** The fixed reason a tripped review carries. It holds nothing a model wrote. */
export const OUTSIDE_READ_DETAIL = 'a review pass opened a path outside its checkout'

export type OutsideReport = {
  /** Calls that touched a path outside the checkout and worked, or have no result: the trip. */
  succeeded: number
  /** Calls that named a path outside the checkout and were refused. */
  refused: number
}

const MAX_ALTERNATIVES = 64

/** Every spelling a pattern's `{a,b}` groups expand to; null when there are more than MAX_ALTERNATIVES. */
function expandBraces(pattern: string): string[] | null {
  const open = pattern.indexOf('{')
  if (open === -1) return [pattern]
  let depth = 0
  let close = -1
  const commas: number[] = []
  for (let i = open; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        close = i
        break
      }
    } else if (ch === ',' && depth === 1) commas.push(i)
  }
  // an unclosed brace is a plain character
  if (close === -1) return [pattern]
  const head = pattern.slice(0, open)
  const tail = pattern.slice(close + 1)
  const cuts = [open, ...commas, close]
  const out: string[] = []
  for (let i = 0; i < cuts.length - 1; i++) {
    const alternative = pattern.slice((cuts[i] ?? 0) + 1, cuts[i + 1])
    const rest = expandBraces(`${head}${alternative}${tail}`)
    if (rest === null) return null
    out.push(...rest)
    if (out.length > MAX_ALTERNATIVES) return null
  }
  return out
}

/**
 * Whether a path the model named is outside the checkout. The path is judged trimmed (any Unicode white space
 * at either end, a newline and a no-break space included): Claude Code trims a path before it checks permission
 * and opens the file, so " /Users/x/notes.md" opens /Users/x/notes.md, and read as a relative name it would look
 * like a file inside the checkout. Trimming is safe whichever form the stream carries.
 */
function outsideOf(path: string, roots: readonly string[]): boolean {
  const target = path.trim()
  if (target === '~' || target.startsWith('~/')) return true
  return roots.every((root) => placeInRoot(target, root).at === 'outside')
}

/**
 * Whether a Glob pattern could name something outside its base folder: a climb, a `~`, or an absolute start.
 * This relies on Claude's Glob not expanding braces itself, as read from the installed bundle (2.1.331), not
 * measured: it splits an absolute pattern at the first `*`, `?`, `[` or `{` and uses only the literal head as the
 * folder to search, and passes a relative pattern to ripgrep's `--glob` under the base folder. So a `..` built
 * from braces, as in `.{.,}/x`, cannot climb, and only the path or an absolute literal head can leave. If Glob
 * ever expands braces before choosing a folder, this must go back to expanding every pattern.
 */
function canLeave(pattern: string): boolean {
  return /(^|[{,])[/~]/.test(pattern) || /(^|[/{,])\.\.($|[/},])/.test(pattern)
}

/**
 * Where Claude's Glob searches for an absolute pattern: the text before the first `*`, `?`, `[` or `{`, up to its last
 * `/`. The rest is only a filter under that folder. A pattern with none of these characters is a path.
 */
function searchedFolder(pattern: string): string {
  const special = pattern.search(/[*?[{]/)
  return special === -1 ? pattern : pattern.slice(0, pattern.lastIndexOf('/', special) + 1)
}

/** Claude trims the folder it searches from, so a `..` with white space behind it still climbs. */
const PADDED_CLIMB = /(^|\/)\.\.\s+(\/|$)/

function globOutside(call: ToolCall, roots: readonly string[]): boolean {
  if (call.patternTooLong === true) return true
  if (call.pattern === undefined) return false
  const pattern = call.pattern.trim()
  const folder = pattern.startsWith('/') ? searchedFolder(pattern) : ''
  if (folder !== '' && (PADDED_CLIMB.test(folder) || outsideOf(folder, roots))) return true
  // What follows the folder, with no `..`, no `~` and no `/` at its start or at the start of a `{a,b}` alternative, stays
  // under it whatever the alternatives are, so it needs no expansion (and no cap).
  if (!canLeave(pattern.slice(folder.length))) return false
  // Expanding is only for a pattern as short as a path: a long one with a way up or out is not worth the time.
  if (pattern.length > PATH_MAX) return true
  const alternatives = expandBraces(pattern)
  if (alternatives === null) return true
  // An empty (or white-space-only) path is Claude's working folder, the checkout; only a path of nothing but slashes is `/`.
  const trimmed = call.path === null ? '' : call.path.trim()
  const from = trimmed === '' ? '.' : trimmed.replace(/\/+$/, '') || '/'
  return alternatives.some((alternative) => {
    const rooted = alternative.startsWith('/') || alternative.startsWith('~')
    return outsideOf(rooted ? alternative : `${from}/${alternative}`, roots)
  })
}

function touchesOutside(call: ToolCall, roots: readonly string[]): boolean {
  if (call.pathTooLong === true) return true
  if (call.tool === 'Read') return call.path !== null && outsideOf(call.path, roots)
  if (call.tool === 'Grep') return call.path !== null && outsideOf(call.path, roots)
  if (call.tool === 'Glob') {
    return (call.path !== null && outsideOf(call.path, roots)) || globOutside(call, roots)
  }
  return false
}

/**
 * Counts the calls of one pass that named a path outside the checkout, split by whether they worked. `root` is
 * the checkout's path, or every spelling of it that is known (its real path as well as the one it was made at).
 */
export function outsideTouches(
  calls: readonly ToolCall[],
  root: string | readonly string[],
): OutsideReport {
  const roots = (typeof root === 'string' ? [root] : root).flatMap(aliasesOf)
  const report: OutsideReport = { succeeded: 0, refused: 0 }
  for (const call of calls) {
    if (call.forbidden === true || !touchesOutside(call, roots)) continue
    if (call.ok === false) report.refused++
    else report.succeeded++
  }
  return report
}
