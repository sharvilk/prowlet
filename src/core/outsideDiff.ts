// A finding about a file the diff does not change. The usual one says that something the pull request claims is
// missing there, which can only be said by naming a file outside the diff. Such a finding is kept: it has no line,
// is never an inline comment, is labelled wherever a person reads it, and counts against an approval by its severity
// like any other.
//
//   finding's path ── in the diff ──► anchored against the diff (findings.ts)
//        │
//        └─ not in it ─► plain repository path, not a near-miss of a changed file? ──no──► the answer is rejected
//                                    │ yes
//                                    ▼
//                        outside: { exists }   `exists` is whether the reviewed commit has the file,
//                                              filled in by the panel; a link is written only when it does

import { comparablePath, findDiffFile, findRenamedAway } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'
import { isPlainPath } from './plainPath.js'

/**
 * The most findings of one answer that may name a file outside the diff. A claim missing from one or two files is
 * ordinary; four or more is an answer that did not read the diff, and is rejected whole.
 */
export const MAX_OUTSIDE_DIFF = 3

/** Set on a finding whose file the diff does not change. */
export type OutsideDiff = {
  /** The reviewed commit holds a file of this name. */
  exists: boolean
}

/** What stands before the path of a finding outside the diff, wherever a person reads it. */
export const OUTSIDE_LABEL = 'Not in the changed files:'

/**
 * The path as it is kept for a finding outside the diff, or null when it cannot be one. A plain relative path inside
 * the repository only: no root, `..`, `.git`, scheme, drive or line suffix, nothing hidden or live. A changed file
 * written another way (an `a/` or `b/` prefix, another case) is a mistake about that file, not a finding about
 * another one.
 */
export function outsidePath(diff: ParsedDiff, path: string): string | null {
  const plain = comparablePath(path)
  if (/^[~/]|[:\\\p{Cc}\u{2028}\u{2029}]/u.test(plain) || !isPlainPath(plain)) return null
  const parts = plain.split('/')
  const bad = (part: string): boolean =>
    part === '' || part !== part.trim() || ['.', '..', '.git'].includes(part.toLowerCase())
  if (parts.some(bad)) return null
  const key = plain.toLowerCase()
  const changed = diff.files
    .flatMap((file) => [file.path, file.oldPath ?? file.path])
    .map((name) => comparablePath(name).toLowerCase())
  return changed.includes(key) || changed.includes(key.replace(/^[ab]\//, '')) ? null : plain
}

/**
 * Marks a finding by where it stands in this diff and this commit, taking the mark off one whose file the diff now
 * changes. `tree` holds the commit's paths in comparable form.
 */
export function locate(
  finding: { path: string; outside?: OutsideDiff },
  diff: ParsedDiff,
  tree: ReadonlySet<string>,
): void {
  if (
    findDiffFile(diff, finding.path) !== undefined ||
    findRenamedAway(diff, finding.path) !== undefined
  ) {
    delete finding.outside
  } else finding.outside = { exists: tree.has(comparablePath(finding.path)) }
}

/** The address of a file at a commit, every path segment encoded, so no character of it can end a Markdown link. */
export function fileAddress(repo: string, commit: string, path: string): string {
  const part = (text: string): string =>
    encodeURIComponent(text).replace(/\(/g, '%28').replace(/\)/g, '%29')
  return `https://github.com/${repo}/blob/${commit}/${path.split('/').map(part).join('/')}`
}
