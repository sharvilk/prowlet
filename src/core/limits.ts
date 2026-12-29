// The settings that bound what PRowlet does with a pull request: the `[limits]` table.
//
//   [limits] key ──resolveLimits──► Limits.field      absent or 0 is no limit (null), a whole number is the limit
//
// Every key here is off until the owner sets it, except `prompt_repo_memory_chars` (24,000 until set), `asks_per_day` (50),
// and `history_rows_kept` (20,000) and `notifications_kept` (5,000), so the database stops growing on its own; all
// are whole numbers (0 is no limit) except `ask_scope`, a word that means "changed_files" until set. What is not a
// setting: a limit GitHub or the operating system forces (the review body size, the page size), the pre-trust scan's
// fixed sizes and a prompt `claude` had to save to a file (`prompt_as_file`), which each end a pull request as
// needs-you.
// A key says what it holds back:
//
//   max_diff_chars               a diff longer than this is not reviewed: it ends as "too big" and asks the owner
//   max_verified_findings        the verifier checks at most this many findings above a nit, the most severe first; the rest stay blocking, unverified
//   max_commits                  a pull request with more commits than this is not reviewed ("too big")
//   prompt_body_chars            the description is cut to this many characters in the intent lens's prompt
//   prompt_commit_chars          each commit message is cut to this many characters in the prompt
//   prompt_commits_total_chars   all commit messages together are cut to this many characters in the prompt
//   prompt_review_md_chars       the repository's REVIEW.md is cut to this many characters in the prompt
//   prompt_repo_memory_chars     the repository's own instruction files together are cut to this many characters in
//                                  the finders' prompts (24,000 until set; 0 for no limit)
//   footer_files                 the files a review's footer names; the rest are counted ("and N more")
//
// And the ones that pace the background work or bound what is kept:
//
//   pulls_per_pass               pull requests the head-move pass re-checks each time it runs
//   reserved_non_approval_pulls  of those, places kept for pull requests with no unsettled approval, so approvals
//                                  cannot crowd the rest out; it needs pulls_per_pass and cannot exceed it
//   holds_per_pass               held approvals re-checked each pass
//   confirmations_per_pass       pending pull requests a watch pass confirms with GitHub (the rest wait for the next pass)
//   claim_sweep_jobs             stale jobs one claim retires before it stops looking for a reviewable one
//   history_rows_kept            rows of `prowlet log` kept (20,000 until set; 0 keeps them all); older ones are removed as new ones arrive,
//                                  and a closed pull request's rows go with it 30 days after the close, so the count is not the only bound
//   notifications_kept           handled notifications kept (5,000 until set; 0 keeps them all); older ones are removed as new ones arrive
//   reserve_requests             GitHub requests left alone: when a response shows fewer than this remain in the hour, the
//                                  background passes stop and wait for the reset (reserve.ts)
//
// And the ones that bound a chat question about a pull request:
//
//   asks_per_day                 questions asked a local day, from the terminal and the window together (50 until set; 0 for no limit)
//   ask_diff_chars               diff characters put in a question's prompt
//   ask_conversation_entries     conversation entries read for a question
//   ask_comment_chars            characters of one comment put in a question's prompt
//   ask_scope                    the files an answer may read: "changed_files" (unset means this) or "whole_tree"
//
// A text cut in a prompt is still scanned whole by the pre-trust scan, and the cut says so in the text.

import type { TomlTable } from './toml.js'

/** Each is a count or a size; null means no limit. */
export type Limits = {
  maxDiffChars: number | null
  maxVerifiedFindings: number | null
  maxCommits: number | null
  promptBodyChars: number | null
  promptCommitChars: number | null
  promptCommitsTotalChars: number | null
  promptReviewMdChars: number | null
  /** All of the repository's own instruction files together; null for no limit. */
  promptRepoMemoryChars: number | null
  footerFiles: number | null
  pullsPerPass: number | null
  reservedNonApprovalPulls: number | null
  holdsPerPass: number | null
  confirmationsPerPass: number | null
  claimSweepJobs: number | null
  historyRowsKept: number | null
  notificationsKept: number | null
  reserveRequests: number | null
  asksPerDay: number | null
  askDiffChars: number | null
  askConversationEntries: number | null
  askCommentChars: number | null
  /** Which files a chat answer may read. */
  askScope: AskScope
}

export const ASK_SCOPES = ['changed_files', 'whole_tree'] as const
export type AskScope = (typeof ASK_SCOPES)[number]
export const DEFAULT_ASK_SCOPE: AskScope = 'changed_files'

/** The rows of `prowlet log` kept until the owner sets `history_rows_kept`: about three months at a busy owner's pace, a few megabytes. */
export const DEFAULT_HISTORY_ROWS_KEPT = 20_000

/** The handled notifications kept until the owner sets `notifications_kept`; one still to be sent is never removed. */
export const DEFAULT_NOTIFICATIONS_KEPT = 5_000

/** The chat questions a local day takes until the owner sets `asks_per_day`: far above ordinary use, and an end to a page or program that asks without stopping. */
export const DEFAULT_ASKS_PER_DAY = 50

/** What the repository's instruction files may take in a prompt until the owner sets `prompt_repo_memory_chars`. */
export const DEFAULT_PROMPT_REPO_MEMORY_CHARS = 24_000

/**
 * The most a checkout may write, whatever the repository: git keeps one blob once however many names it has, so a small
 * pull request can name a tree that fills a disk. A checkout also never takes more than one part in
 * `CHECKOUT_FREE_SPACE_SHARE` of what is free on the volume it writes to.
 */
export const CHECKOUT_MAX_BYTES = 2 * 1024 ** 3
export const CHECKOUT_MAX_FILES = 200_000
export const CHECKOUT_FREE_SPACE_SHARE = 3

/** Every limit off. */
export const NO_LIMITS: Limits = {
  maxDiffChars: null,
  maxVerifiedFindings: null,
  maxCommits: null,
  promptBodyChars: null,
  promptCommitChars: null,
  promptCommitsTotalChars: null,
  promptReviewMdChars: null,
  promptRepoMemoryChars: null,
  footerFiles: null,
  pullsPerPass: null,
  reservedNonApprovalPulls: null,
  holdsPerPass: null,
  confirmationsPerPass: null,
  claimSweepJobs: null,
  historyRowsKept: null,
  notificationsKept: null,
  reserveRequests: null,
  asksPerDay: null,
  askDiffChars: null,
  askConversationEntries: null,
  askCommentChars: null,
  askScope: DEFAULT_ASK_SCOPE,
}

/** What every limit is until the owner sets it: none, except the size of the instruction files in a prompt. */
export const LIMITS_UNTIL_SET: Limits = {
  ...NO_LIMITS,
  promptRepoMemoryChars: DEFAULT_PROMPT_REPO_MEMORY_CHARS,
  historyRowsKept: DEFAULT_HISTORY_ROWS_KEPT,
  notificationsKept: DEFAULT_NOTIFICATIONS_KEPT,
  asksPerDay: DEFAULT_ASKS_PER_DAY,
}

/** The limits that are a count or a size; the others hold a word. */
export type CountLimit = Exclude<keyof Limits, 'askScope'>

/** The `[limits]` key of each count or size. */
export const LIMIT_KEYS: Readonly<Record<CountLimit, string>> = {
  maxDiffChars: 'max_diff_chars',
  maxVerifiedFindings: 'max_verified_findings',
  maxCommits: 'max_commits',
  promptBodyChars: 'prompt_body_chars',
  promptCommitChars: 'prompt_commit_chars',
  promptCommitsTotalChars: 'prompt_commits_total_chars',
  promptReviewMdChars: 'prompt_review_md_chars',
  promptRepoMemoryChars: 'prompt_repo_memory_chars',
  footerFiles: 'footer_files',
  pullsPerPass: 'pulls_per_pass',
  reservedNonApprovalPulls: 'reserved_non_approval_pulls',
  holdsPerPass: 'holds_per_pass',
  confirmationsPerPass: 'confirmations_per_pass',
  claimSweepJobs: 'claim_sweep_jobs',
  historyRowsKept: 'history_rows_kept',
  notificationsKept: 'notifications_kept',
  reserveRequests: 'reserve_requests',
  asksPerDay: 'asks_per_day',
  askDiffChars: 'ask_diff_chars',
  askConversationEntries: 'ask_conversation_entries',
  askCommentChars: 'ask_comment_chars',
}

/** The `[limits]` key that holds a word, not a count. */
export const ASK_SCOPE_KEY = 'ask_scope'

export type Say = (key: string, message: string) => void

/** Says `unknown setting` for each key of a table that nothing reads. */
export function rejectUnknownKeys(
  table: TomlTable,
  known: readonly string[],
  where: string,
  say: Say,
): void {
  for (const key of Object.keys(table)) {
    if (!known.includes(key)) say(`${where}.${key}`, 'unknown setting')
  }
}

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
  const limits: Limits = { ...LIMITS_UNTIL_SET }
  if (table === undefined) return limits
  rejectUnknownKeys(table, [...Object.values(LIMIT_KEYS), ASK_SCOPE_KEY], 'limits', say)
  for (const field of Object.keys(LIMIT_KEYS) as CountLimit[]) {
    const read = readCount(table, LIMIT_KEYS[field], say, 'limits')
    if (read !== undefined) limits[field] = read
  }
  const scope = table[ASK_SCOPE_KEY]
  if (scope !== undefined) {
    const known = ASK_SCOPES.find((name) => name === scope)
    if (known !== undefined) limits.askScope = known
    else say(`limits.${ASK_SCOPE_KEY}`, 'must be "changed_files" or "whole_tree"')
  }
  const { pullsPerPass, reservedNonApprovalPulls } = limits
  if (reservedNonApprovalPulls !== null && pullsPerPass === null) {
    say(
      'limits.reserved_non_approval_pulls',
      'has no effect without pulls_per_pass; set both or neither',
    )
  } else if (
    reservedNonApprovalPulls !== null &&
    pullsPerPass !== null &&
    reservedNonApprovalPulls > pullsPerPass
  ) {
    say('limits.reserved_non_approval_pulls', 'cannot be more than pulls_per_pass')
  }
  return limits
}

/**
 * The settings that differ from what they are until set, as `key = value` text for `status` and `doctor` (a limit the
 * owner turned off, where there is a default, shows as 0); empty when none does. `ask_scope` shows when it is not the
 * default.
 */
export function describeLimits(limits: Limits): string[] {
  const set: string[] = []
  for (const field of Object.keys(LIMIT_KEYS) as CountLimit[]) {
    const value = limits[field]
    if (value !== LIMITS_UNTIL_SET[field]) set.push(`${LIMIT_KEYS[field]} = ${value ?? 0}`)
  }
  if (limits.askScope !== DEFAULT_ASK_SCOPE) set.push(`${ASK_SCOPE_KEY} = "${limits.askScope}"`)
  return set
}
