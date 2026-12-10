// How long PRowlet keeps what it holds about a pull request after the pull request closes, and which pull requests
// are past that. Pure: no store, no clock.
//
//   [rereview] keep_review_days ──resolveRereview──► { keepReviewDays, onNewCommits, quietMinutes }
//              on_new_commits                         (true unless set: a push brings the pull request back)
//              quiet_minutes                          (10 unless set: how long the new head must stay the head first)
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
  /** Whether a push to a pull request PRowlet has reviewed brings it back for a follow-up review. */
  onNewCommits: boolean
  /** Whole minutes the new head must have been the pull request's head, as PRowlet saw it, before the follow-up is queued. */
  quietMinutes: number
}

export const DEFAULT_KEEP_REVIEW_DAYS = 7
export const DEFAULT_ON_NEW_COMMITS = true
export const DEFAULT_QUIET_MINUTES = 10
export const DEFAULT_REREVIEW: RereviewSettings = {
  keepReviewDays: DEFAULT_KEEP_REVIEW_DAYS,
  onNewCommits: DEFAULT_ON_NEW_COMMITS,
  quietMinutes: DEFAULT_QUIET_MINUTES,
}

export const REREVIEW_KEYS = {
  keepReviewDays: 'keep_review_days',
  onNewCommits: 'on_new_commits',
  quietMinutes: 'quiet_minutes',
} as const

/** A day: the longest quiet period. */
const MAX_QUIET_MINUTES = 1440

/** A hundred years: far past any use, and small enough that the day count in milliseconds stays exact. */
const MAX_KEEP_REVIEW_DAYS = 36_500
const DAY_MS = 86_400_000

/** The `[rereview]` table (already known to be a table, or absent), each key checked; unknown keys are issues. A key with a bad value keeps its default. */
export function resolveRereview(table: TomlTable | undefined, say: Say): RereviewSettings {
  if (table === undefined) return DEFAULT_REREVIEW
  rejectUnknownKeys(table, Object.values(REREVIEW_KEYS), 'rereview', say)
  let keepReviewDays = DEFAULT_KEEP_REVIEW_DAYS
  const days = table[REREVIEW_KEYS.keepReviewDays]
  if (days !== undefined) {
    if (
      typeof days === 'number' &&
      Number.isSafeInteger(days) &&
      days >= 0 &&
      days <= MAX_KEEP_REVIEW_DAYS
    ) {
      keepReviewDays = days
    } else {
      say(
        `rereview.${REREVIEW_KEYS.keepReviewDays}`,
        `must be a whole number of days from 0 to ${MAX_KEEP_REVIEW_DAYS}, or 0 to keep them for ever`,
      )
    }
  }
  let onNewCommits = DEFAULT_ON_NEW_COMMITS
  const on = table[REREVIEW_KEYS.onNewCommits]
  if (on !== undefined) {
    if (typeof on === 'boolean') onNewCommits = on
    else say(`rereview.${REREVIEW_KEYS.onNewCommits}`, 'must be true or false')
  }
  let quietMinutes = DEFAULT_QUIET_MINUTES
  const quiet = table[REREVIEW_KEYS.quietMinutes]
  if (quiet !== undefined) {
    if (
      typeof quiet === 'number' &&
      Number.isSafeInteger(quiet) &&
      quiet >= 0 &&
      quiet <= MAX_QUIET_MINUTES
    ) {
      quietMinutes = quiet
    } else {
      say(
        `rereview.${REREVIEW_KEYS.quietMinutes}`,
        `must be a whole number of minutes from 0 to ${MAX_QUIET_MINUTES}`,
      )
    }
  }
  return { keepReviewDays, onNewCommits, quietMinutes }
}

/** The settings as `key = value` text for `status` and `doctor`; only the ones that are not the default. */
export function describeRereview(settings: RereviewSettings): string[] {
  const lines: string[] = []
  if (settings.keepReviewDays !== DEFAULT_KEEP_REVIEW_DAYS) {
    lines.push(`rereview.${REREVIEW_KEYS.keepReviewDays} = ${settings.keepReviewDays}`)
  }
  if (settings.onNewCommits !== DEFAULT_ON_NEW_COMMITS) {
    lines.push(`rereview.${REREVIEW_KEYS.onNewCommits} = ${settings.onNewCommits}`)
  }
  if (settings.quietMinutes !== DEFAULT_QUIET_MINUTES) {
    lines.push(`rereview.${REREVIEW_KEYS.quietMinutes} = ${settings.quietMinutes}`)
  }
  return lines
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
