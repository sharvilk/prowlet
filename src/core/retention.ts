// How long PRowlet keeps what it holds about a pull request after the pull request closes, and which pull requests
// are past that. Pure: no store, no clock.
//
//   [rereview] keep_review_days ──resolveRereview──► { keepReviewDays }      (7 unless set; 0 keeps for ever)
//   now + keepReviewDays + pull_retention rows ──pullsPastRetention──► the pull requests whose records and turns go
//
// A pull request counts only once it is known to be closed (`closedAt` set). One that is still open, or whose state
// has not been read yet, is never listed, whatever its age.

import { rejectUnknownKeys } from './limits.js'
import type { Say } from './limits.js'
import type { TomlTable } from './toml.js'

export type RereviewSettings = {
  /** Whole days a closed pull request's review record and questions are kept; 0 keeps them for ever. */
  keepReviewDays: number
}

export const DEFAULT_KEEP_REVIEW_DAYS = 7
export const DEFAULT_REREVIEW: RereviewSettings = { keepReviewDays: DEFAULT_KEEP_REVIEW_DAYS }

export const REREVIEW_KEYS = { keepReviewDays: 'keep_review_days' } as const

/** A hundred years: far past any use, and small enough that the day count in milliseconds stays exact. */
const MAX_KEEP_REVIEW_DAYS = 36_500
const DAY_MS = 86_400_000

/** The `[rereview]` table (already known to be a table, or absent), each key checked; unknown keys are issues. */
export function resolveRereview(table: TomlTable | undefined, say: Say): RereviewSettings {
  if (table === undefined) return DEFAULT_REREVIEW
  rejectUnknownKeys(table, Object.values(REREVIEW_KEYS), 'rereview', say)
  const days = table[REREVIEW_KEYS.keepReviewDays]
  if (days === undefined) return DEFAULT_REREVIEW
  if (
    typeof days === 'number' &&
    Number.isSafeInteger(days) &&
    days >= 0 &&
    days <= MAX_KEEP_REVIEW_DAYS
  ) {
    return { keepReviewDays: days }
  }
  say(
    `rereview.${REREVIEW_KEYS.keepReviewDays}`,
    `must be a whole number of days from 0 to ${MAX_KEEP_REVIEW_DAYS}, or 0 to keep them for ever`,
  )
  return DEFAULT_REREVIEW
}

/** The setting as `key = value` text for `status` and `doctor`; empty while it is the default. */
export function describeRereview(settings: RereviewSettings): string[] {
  return settings.keepReviewDays === DEFAULT_KEEP_REVIEW_DAYS
    ? []
    : [`rereview.${REREVIEW_KEYS.keepReviewDays} = ${settings.keepReviewDays}`]
}

/** A pull request's `pull_retention` row, as far as the decision needs it. `closedAt` is null while it is open or unread. */
export type RetentionRow = { repo: string; number: number; closedAt: number | null }

/**
 * The pull requests whose records and questions are to be removed: closed at least `keepReviewDays` whole days
 * before `now` (both in milliseconds). With 0 days nothing is ever listed. The order of `rows` is kept.
 */
export function pullsPastRetention(
  now: number,
  keepReviewDays: number,
  rows: readonly RetentionRow[],
): { repo: string; number: number }[] {
  if (keepReviewDays <= 0) return []
  const window = keepReviewDays * DAY_MS
  return rows
    .filter((row) => row.closedAt !== null && now - row.closedAt >= window)
    .map(({ repo, number }) => ({ repo, number }))
}
