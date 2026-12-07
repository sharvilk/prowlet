// What the correctness lens is told about the repository's own review rules: the `REVIEW.md` at the
// root of the default branch's current tip, for a pull request into the default branch (any other base
// gets none). The runner fetches the tip into PRowlet's clone and reads it with git (never from the head
// the author controls, never from a checkout).
//
//   git ls-tree -z <tip> -- REVIEW.md    ─► a regular file (mode 100644 or 100755)? no ─► no block
//   git cat-file blob <id>               ─► text: no NUL character in its first 8,000 characters, no
//                                           replacement character (invalid UTF-8) ─► cut at `prompt_review_md_chars`
//                                           characters when the owner set that limit, else kept whole
//                                           (a file past git's 1 MiB output cap arrives cut and is cut the same)
//
// A symlink (120000), a submodule (160000), a folder, a binary file, a file that is not valid UTF-8 and
// a file of whitespace only each give no block, and so does a default branch with no `REVIEW.md`. A
// leading byte order mark is dropped.

import type { ReviewMd } from '../core/watch-types.js'
import { headOf } from './pullTextCap.js'

/** The byte order mark. */
const BOM = String.fromCharCode(0xfeff)
const NUL_WINDOW = 8_000
/** What decoding turns an invalid UTF-8 byte into. */
const REPLACEMENT = String.fromCharCode(0xfffd)

/** The blob id of the root `REVIEW.md` when `git ls-tree -z` shows a regular file, else null. */
export function regularFileId(lsTree: string): string | null {
  const entries = lsTree.split('\0').filter((entry) => entry !== '')
  if (entries.length !== 1) return null
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\tREVIEW\.md$/.exec(entries[0] as string)
  return match === null ? null : (match[2] as string)
}

/** The block's text, or null for a file that is binary or not valid UTF-8 (git's bytes arrive decoded). */
export function reviewMdFrom(
  rawText: string,
  cutByGit: boolean,
  maxChars: number | null,
): ReviewMd | null {
  // A byte order mark at the start is how some editors save UTF-8; it is not part of the rules.
  const text = rawText.startsWith(BOM) ? rawText.slice(1) : rawText
  if (text.slice(0, NUL_WINDOW).includes('\0') || text.includes(REPLACEMENT)) return null
  if (text.trim() === '') return null
  const max = maxChars ?? Infinity
  return { text: headOf(text, max), truncated: cutByGit || text.length > max }
}
