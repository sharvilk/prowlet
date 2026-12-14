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

import { headOf, inspectBlob, isRegular, parseTree } from '../core/gitText.js'
import type { ReviewMd } from '../core/watch-types.js'

/** The blob id of the root `REVIEW.md` when `git ls-tree -z` shows a regular file, else null. */
export function regularFileId(lsTree: string): string | null {
  if (lsTree.split('\0').filter((entry) => entry !== '').length !== 1) return null
  const [entry] = parseTree(lsTree)
  return entry !== undefined && isRegular(entry) && entry.name === 'REVIEW.md' ? entry.id : null
}

/** The block's text, or null for a file that is binary or not valid UTF-8 (git's bytes arrive decoded). */
export function reviewMdFrom(
  rawText: string,
  cutByGit: boolean,
  maxChars: number | null,
): ReviewMd | null {
  const blob = inspectBlob(rawText)
  if (blob.binary || blob.hasReplacement) return null
  const { text } = blob
  if (text.trim() === '') return null
  const max = maxChars ?? Infinity
  return { text: headOf(text, max), truncated: cutByGit || text.length > max }
}
