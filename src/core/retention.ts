// How long PRowlet keeps what it holds about a pull request after the pull request closes, and which pull requests
// are past that. Pure: no store, no clock.
//
//   [rereview] keep_review_days ──resolveRereview──► { keepReviewDays, onNewCommits, quietMinutes }
//              on_new_commits                         (true unless set: a push brings the pull request back)
//              quiet_minutes                          (10 unless set: how long the new head must stay the head first)
//              mode                                   ("full" unless set: a follow-up reads the whole pull request; "reuse" reads only
//                                                     what changed since the last review while its findings still hold)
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
  /** What a follow-up review reads: `full` the whole pull request (every review today), `reuse` only what changed since the last review while its findings hold. */
  mode: RereviewMode
}

/** `full` reads the whole pull request every time; `reuse` reads only what changed since the last reviewed head. */
export const REREVIEW_MODES = ['full', 'reuse'] as const
export type RereviewMode = (typeof REREVIEW_MODES)[number]

export const DEFAULT_KEEP_REVIEW_DAYS = 7
export const DEFAULT_ON_NEW_COMMITS = true
export const DEFAULT_QUIET_MINUTES = 10
export const DEFAULT_REREVIEW_MODE: RereviewMode = 'full'
export const DEFAULT_REREVIEW: RereviewSettings = {
  keepReviewDays: DEFAULT_KEEP_REVIEW_DAYS,
  onNewCommits: DEFAULT_ON_NEW_COMMITS,
  quietMinutes: DEFAULT_QUIET_MINUTES,
  mode: DEFAULT_REREVIEW_MODE,
}

export const REREVIEW_KEYS = {
  keepReviewDays: 'keep_review_days',
  onNewCommits: 'on_new_commits',
  quietMinutes: 'quiet_minutes',
  mode: 'mode',
} as const

/** A day: the longest quiet period. */
const MAX_QUIET_MINUTES = 1440

/** A hundred years: far past any use, and small enough that the day count in milliseconds stays exact. */
const MAX_KEEP_REVIEW_DAYS = 36_500
const DAY_MS = 86_400_000

/** A whole number from 0 to `max` under `key`, or the default (with a complaint) for any other value. */
function wholeNumber(
  table: TomlTable,
  key: string,
  max: number,
  fallback: number,
  problem: string,
  say: Say,
): number {
  const value = table[key]
  if (value === undefined) return fallback
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max) {
    return value
  }
  say(`rereview.${key}`, problem)
  return fallback
}

/** The `[rereview]` table (already known to be a table, or absent), each key checked; unknown keys are issues. A key with a bad value keeps its default. */
export function resolveRereview(table: TomlTable | undefined, say: Say): RereviewSettings {
  if (table === undefined) return DEFAULT_REREVIEW
  rejectUnknownKeys(table, Object.values(REREVIEW_KEYS), 'rereview', say)
  const keepReviewDays = wholeNumber(
    table,
    REREVIEW_KEYS.keepReviewDays,
    MAX_KEEP_REVIEW_DAYS,
    DEFAULT_KEEP_REVIEW_DAYS,
    `must be a whole number of days from 0 to ${MAX_KEEP_REVIEW_DAYS}, or 0 to keep them for ever`,
    say,
  )
  let onNewCommits = DEFAULT_ON_NEW_COMMITS
  const on = table[REREVIEW_KEYS.onNewCommits]
  if (on !== undefined) {
    if (typeof on === 'boolean') onNewCommits = on
    else say(`rereview.${REREVIEW_KEYS.onNewCommits}`, 'must be true or false')
  }
  const quietMinutes = wholeNumber(
    table,
    REREVIEW_KEYS.quietMinutes,
    MAX_QUIET_MINUTES,
    DEFAULT_QUIET_MINUTES,
    `must be a whole number of minutes from 0 to ${MAX_QUIET_MINUTES}`,
    say,
  )
  let mode = DEFAULT_REREVIEW_MODE
  const chosen = table[REREVIEW_KEYS.mode]
  if (chosen !== undefined) {
    const known = REREVIEW_MODES.find((candidate) => candidate === chosen)
    if (known !== undefined) mode = known
    else say(`rereview.${REREVIEW_KEYS.mode}`, 'must be "full" or "reuse"')
  }
  return { keepReviewDays, onNewCommits, quietMinutes, mode }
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
  if (settings.mode !== DEFAULT_REREVIEW_MODE) {
    lines.push(`rereview.${REREVIEW_KEYS.mode} = "${settings.mode}"`)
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

/** What the rest of a closed pull request's rows (jobs, checks, dismissals, history) wait, at the least, after the close: a month, the longest window a screen reads them by. */
export const CLOSED_HISTORY_DAYS = 30

/** A pull request nothing has touched for this long, and that was never seen closed, is treated as closed at its last activity. */
export const DORMANT_PULL_DAYS = 180

/** What the sweep knows about one pull request. Everything is a fact read from the store; the decision is below. */
export type PullFacts = {
  repo: string
  number: number
  /** When it was found closed or merged; null while it is open or its state was never read. */
  closedAt: number | null
  /** The newest time a job, check, dismissal, question, record, hold, request, notification or history row of the pull request was written; 0 when none says. The head-move pass's own reads are not counted. */
  lastActivityAt: number
  /** When the head-move pass last read the pull request; 0 when it never did. */
  lastReadAt: number
  /** A rule still needs a row: an unfinished job, an unforgotten outcome, an unsettled hold, a request for changes still standing, a question waiting, a check still pending. */
  live: boolean
  /** The first start's listing marked it as already there, which must keep holding while it may still be open. */
  firstStartListing: boolean
  /** The owner dismissed a finding on it: that must keep holding while the pull request may still be open. */
  dismissed: boolean
}

export type SweepPlan = {
  /** Pull requests whose review records and questions go (`keep_review_days` after the close). */
  dropRecords: { repo: string; number: number }[]
  /** Pull requests whose every remaining row goes: the later of `keep_review_days` and a month after the close. */
  forget: { repo: string; number: number }[]
}

/**
 * Which pull requests the sweep removes, from the facts. A pull request with a live row is never listed. One never seen
 * closed counts as closed at its last activity once that is `DORMANT_PULL_DAYS` old, unless the first start's listing
 * or an owner dismissal holds it (only a close lifts that). A close stamp counts only while nothing of the pull
 * request is newer than it: a pull request written to after it was found closed has been reopened. With
 * `keepReviewDays` 0 nothing is listed.
 */
export function planSweep(
  now: number,
  keepReviewDays: number,
  pulls: readonly PullFacts[],
): SweepPlan {
  const dormantBefore = now - DORMANT_PULL_DAYS * DAY_MS
  const settled: RetentionRow[] = pulls
    .filter((pull) => !pull.live)
    .map((pull) => {
      if (pull.closedAt !== null && pull.lastActivityAt <= pull.closedAt) {
        return { repo: pull.repo, number: pull.number, closedAt: pull.closedAt }
      }
      const quiet = Math.max(pull.lastActivityAt, pull.lastReadAt) <= dormantBefore
      return {
        repo: pull.repo,
        number: pull.number,
        closedAt: quiet && !pull.firstStartListing && !pull.dismissed ? pull.lastActivityAt : null,
      }
    })
  return {
    dropRecords: pullsPastRetention(now, keepReviewDays, settled),
    forget: pullsPastRetention(
      now,
      Math.max(keepReviewDays, keepReviewDays === 0 ? 0 : CLOSED_HISTORY_DAYS),
      settled,
    ),
  }
}

/** How long a pass-usage row is kept: a little over a year, which is what `prowlet usage --all` can then show. */
export const USAGE_KEEP_DAYS = 400

/** How many local days of the daily review count are kept; only today's is read, the rest is margin for a change of time zone. */
export const REVIEW_DAYS_KEPT = 35

/** The approval record is bounded only by this many rows (one per approved head), far beyond normal use: it is what stops a head being approved twice. */
export const APPROVAL_LOG_ROWS_KEPT = 50_000

/** The owner's own decisions (dismissed findings, requests for changes he dismissed) are bounded only by this many newest rows each. */
export const OWNER_DECISION_ROWS_KEPT = 50_000

/** The sweep waits while the machine's clock differs from GitHub's by more than this: a clock that jumped would otherwise age everything out. */
export const CLOCK_JUMP_MS = DAY_MS

/** A condition notice (a tripped breaker, a usage limit) is kept this many days once sent: nothing marks one touched, so the inbox rule would keep it for ever. */
export const CONDITION_NOTICE_KEEP_DAYS = 30

/** The sweep runs once at start and then at most this often. */
export const SWEEP_EVERY_MS = 3_600_000
