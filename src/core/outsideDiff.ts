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
//                        outside: { exists, folder? }   what the reviewed commit has under that name,
//                                                       filled in by the panel; a link only for a file
//
// It never clears because its file is gone, and a file the commit does not have cannot be opened, so nothing
// said about one counts. It goes away when the file is changed and a review sees it fixed, or when dismissed.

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
  /** The reviewed commit holds a file of exactly this name. */
  exists: boolean
  /** The name is a folder of that commit. */
  folder?: true
  /** This diff deletes the file, so the name is one the diff holds. */
  deleted?: true
}

/** What stands before the path of a finding outside the diff, wherever a person reads it. */
export function outsideLabel(outside: OutsideDiff): string {
  if (outside.exists) return 'Not in the changed files:'
  return outside.folder === true ? 'A folder, not a file:' : 'No such file at this commit:'
}

/** A name as files are named: letters, digits and the marks paths use, with no space. */
const FILE_NAME = /^[\p{L}\p{N}_.@+~#=,()[\]/-]{1,300}$/u

/**
 * Whether the path may be said where others read it: the commit holds a file or folder of that name, or the diff does,
 * or it is a file's name, as in a finding that says a file is missing. Any other is only the model's words, a
 * sentence perhaps, and is left out.
 */
export const placeNamed = (path: string, outside: OutsideDiff): boolean =>
  outside.exists ||
  outside.folder === true ||
  outside.deleted === true ||
  (FILE_NAME.test(path) && isPlainPath(path))

/** What a posted text says instead of a place whose name is left out. */
export const NO_PLACE = 'No such file at this commit'

/** Said beside a finding outside the diff: no review clears it on its own. */
export const OUTSIDE_CLEARS =
  'It clears when the file is changed and a review sees it fixed, or when the maintainer dismisses it.'

/** The same, said after a finding on a changed line that shows the same problem outside the diff. */
export const OUTSIDE_PLACE_CLEARS =
  'The place outside the changed files clears when that file is changed and a review sees it fixed, or when the maintainer dismisses it.'

/** What the passes that check a finding are told about a file the diff does not change. */
export function outsideFileNote(outside: OutsideDiff): string {
  if (outside.exists) return 'not changed by this pull request'
  return outside.folder === true
    ? 'a folder, not a file'
    : 'not changed by this pull request, and there is no such file in the checkout'
}

/** A finding the checkout holds no file for: nobody can have opened it, whatever a pass's stream says. */
export const unopenable = (finding: { outside?: OutsideDiff }): boolean =>
  finding.outside?.exists === false

/** A stored or copied mark read back; anything that is not plainly `exists: true` gets no link. */
export function outsideOf(mark: unknown): { outside?: OutsideDiff } {
  if (mark === undefined || mark === null) return {}
  const { exists, folder, deleted } = mark as Partial<OutsideDiff>
  return {
    outside: {
      exists: exists === true,
      ...(folder === true ? { folder } : {}),
      ...(deleted === true ? { deleted } : {}),
    },
  }
}

/** A finding's file as plain text shows it: labelled when the diff does not change it. */
export function placeWords(path: string, outside: unknown): string {
  const mark = outsideOf(outside).outside
  return mark === undefined ? path : `${outsideLabel(mark)} ${path}`
}

/**
 * The same for Markdown, around the path as the caller shows it in a code span. It links to the file at the reviewed
 * commit only when the commit has it and the path is plain.
 */
export function outsideMarkdown(
  shownPath: string,
  finding: { path: string; outside: OutsideDiff },
  repo: string,
  commit: string,
): string {
  if (!placeNamed(finding.path, finding.outside)) return NO_PLACE
  const linked = finding.outside.exists === true && isPlainPath(finding.path)
  return `${outsideLabel(finding.outside)} ${linked ? `[${shownPath}](${fileAddress(repo, commit, finding.path)})` : shownPath}`
}

/**
 * The path as it is kept for a finding outside the diff, or null when it cannot be one. A plain relative path inside
 * the repository only: no root, `..`, `.git`, scheme, drive or line suffix, nothing hidden or live. A changed file
 * written another way (an `a/` or `b/` prefix, another case) is a mistake about that file, not a finding about
 * another one, and so is a path with a folder in it that ends a changed path or ends with one (`api/src/a.ts` or
 * `src/a.ts` for each other), unless `inCommit`, the commit's own paths, has a file of that very name: `lib/index.ts`
 * is not a slip for a changed `index.ts` when both are there.
 */
export function outsidePath(
  diff: ParsedDiff,
  path: string,
  inCommit?: ReadonlySet<string>,
): string | null {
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
  const ends = (long: string, short: string): boolean => long.endsWith(`/${short}`)
  const real = inCommit?.has(plain) === true
  const near = (name: string): boolean =>
    name === key || (!real && key.includes('/') && (ends(name, key) || ends(key, name)))
  return changed.some(near) ? null : plain
}

/**
 * Marks a finding by where it stands in this diff and this commit, taking the mark off one whose file the diff now
 * changes. `tree` holds the commit's paths in comparable form.
 */
export function locate(
  finding: {
    path: string
    line?: number | null
    endLine?: number | null
    anchor?: string
    outside?: OutsideDiff
    wasOutside?: true
  },
  diff: ParsedDiff,
  tree: ReadonlySet<string>,
): void {
  const name = comparablePath(finding.path)
  const file = findDiffFile(diff, finding.path)
  // One that was outside the diff keeps the mark when the diff deletes its file: nothing but a dismissal clears it.
  const gone = finding.wasOutside === true && file?.status === 'deleted' && !tree.has(name)
  if (!gone && (file !== undefined || findRenamedAway(diff, finding.path) !== undefined)) {
    delete finding.outside
    return
  }
  if (gone) {
    finding.line = null
    finding.endLine = null
    if (finding.anchor !== undefined) finding.anchor = 'general'
  }
  const exists = tree.has(name)
  const folder = !exists && [...tree].some((held) => held.startsWith(`${name}/`))
  finding.outside = {
    exists,
    ...(folder ? { folder } : {}),
    ...(gone ? { deleted: true as const } : {}),
  }
  finding.wasOutside = true
}

/** The address of a file at a commit, every path segment encoded, so no character of it can end a Markdown link. */
export function fileAddress(repo: string, commit: string, path: string): string {
  const part = (text: string): string =>
    encodeURIComponent(text).replace(/\(/g, '%28').replace(/\)/g, '%29')
  return `https://github.com/${repo}/blob/${commit}/${path.split('/').map(part).join('/')}`
}
