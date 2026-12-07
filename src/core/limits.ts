// The settings that bound what PRowlet does with a pull request: the `[limits]` table.
//
//   [limits] key ──resolveLimits──► Limits.field      absent or 0 is no limit (null), a whole number is the limit
//
// PRowlet adds no limit of its own: every key here is off until the owner sets it. A limit that
// GitHub or the operating system forces (the review body size, the page size) is not a setting.
// A key says what it holds back:
//
//   max_diff_chars          a diff longer than this is not reviewed: it ends as "too big" and asks the owner
//   max_verified_findings   more findings than this skip the verifier, and the review asks the owner
//   max_commit_messages     a pull request with more commits than this is not reviewed ("too big")
//   pr_body_chars           the description is cut to this many characters in the intent lens's prompt
//   commit_message_chars    each commit message is cut to this many characters in the prompt
//   commit_messages_chars   all commit messages together are cut to this many characters in the prompt
//   review_md_chars         the repository's REVIEW.md is cut to this many characters in the prompt
//   footer_files            the files a review's footer names; the rest are counted ("and N more")
//
// A text cut in a prompt is still scanned whole by the pre-trust scan, and the cut says so in the text.

import type { TomlTable } from './toml.js'

/** Each is a count or a size; null means no limit. */
export type Limits = {
  maxDiffChars: number | null
  maxVerifiedFindings: number | null
  maxCommitMessages: number | null
  prBodyChars: number | null
  commitMessageChars: number | null
  commitMessagesChars: number | null
  reviewMdChars: number | null
  footerFiles: number | null
}

export const NO_LIMITS: Limits = {
  maxDiffChars: null,
  maxVerifiedFindings: null,
  maxCommitMessages: null,
  prBodyChars: null,
  commitMessageChars: null,
  commitMessagesChars: null,
  reviewMdChars: null,
  footerFiles: null,
}

/** The `[limits]` key of each field. */
export const LIMIT_KEYS: Readonly<Record<keyof Limits, string>> = {
  maxDiffChars: 'max_diff_chars',
  maxVerifiedFindings: 'max_verified_findings',
  maxCommitMessages: 'max_commit_messages',
  prBodyChars: 'pr_body_chars',
  commitMessageChars: 'commit_message_chars',
  commitMessagesChars: 'commit_messages_chars',
  reviewMdChars: 'review_md_chars',
  footerFiles: 'footer_files',
}

export type Say = (key: string, message: string) => void

/** A whole number from 0 up; 0 is "no limit". Anything else is an issue and `undefined`. */
export function readCount(
  table: TomlTable,
  key: string,
  say: Say,
  where: string,
): number | null | undefined {
  const value = table[key]
  if (value === undefined) return undefined
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value === 0 ? null : value
  }
  say(`${where}.${key}`, 'must be a whole number, or 0 for no limit')
  return undefined
}

/** The `[limits]` table (already known to be a table), each key checked; keys nobody reads are issues. */
export function resolveLimits(table: TomlTable | undefined, say: Say): Limits {
  const limits: Limits = { ...NO_LIMITS }
  if (table === undefined) return limits
  const known = new Set(Object.values(LIMIT_KEYS))
  for (const key of Object.keys(table)) {
    if (!known.has(key)) say(`limits.${key}`, 'unknown setting')
  }
  for (const field of Object.keys(LIMIT_KEYS) as (keyof Limits)[]) {
    const read = readCount(table, LIMIT_KEYS[field], say, 'limits')
    if (read !== undefined) limits[field] = read
  }
  return limits
}

/** The settings that are set, as `key = value` text for `status` and `doctor`; empty when there is no limit. */
export function describeLimits(limits: Limits): string[] {
  const set: string[] = []
  for (const field of Object.keys(LIMIT_KEYS) as (keyof Limits)[]) {
    const value = limits[field]
    if (value !== null) set.push(`${LIMIT_KEYS[field]} = ${value}`)
  }
  return set
}
