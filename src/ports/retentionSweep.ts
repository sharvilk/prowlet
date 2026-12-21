// The sweep that keeps the state database from growing for ever. `watch-store.ts` calls it; the rules that decide
// which pull requests are past their time are in `core/retention.ts`.
//
//   one transaction
//     1. stamp pull_retention.closed_at from what the head-move pass read (head_seen), clear it when a pull reopened
//     2. read the facts of every pull request (one grouped read per table), ask planSweep which are past their time
//     3. records and questions of the first list, every row of the second (a temp table keys the deletes, so each
//        table is scanned once, not once per pull request)
//     4. the logs: pass usage by age, review days by age, history and handled notifications by their row caps
//   then, outside the transaction, a checkpoint that lets the write-ahead log shrink
//
// A failure rolls everything back and is thrown to the caller; nothing is half-removed.

import type { DatabaseSync } from 'node:sqlite'

import {
  APPROVAL_LOG_ROWS_KEPT,
  CLOCK_JUMP_MS,
  planSweep,
  REVIEW_DAYS_KEPT,
  USAGE_KEEP_DAYS,
} from '../core/retention.js'
import type { PullFacts } from '../core/retention.js'
import type { RetentionSweep } from '../core/watch-ports.js'

const DAY_MS = 86_400_000

type Row = Record<string, unknown>

export type SweepInput = {
  now: number
  keepReviewDays: number
  historyRowsKept: number | null
  notificationsKept: number | null
}

/** A job, check, hold or request in one of these states is work a rule has not finished with. */
const LIVE_JOB =
  "state IN ('queued', 'backlog', 'reviewing') OR (outcome IS NOT NULL AND outcome_forgotten_at IS NULL)"

const key = (repo: string, number: number): string => `${repo.toLowerCase()}#${number}`

/** Every pull request any table mentions, with the facts `planSweep` decides from. */
function readFacts(db: DatabaseSync): PullFacts[] {
  const pulls = new Map<string, PullFacts>()
  const touch = (repo: string, number: number): PullFacts => {
    const k = key(repo, number)
    let facts = pulls.get(k)
    if (facts === undefined) {
      facts = {
        repo: repo.toLowerCase(),
        number,
        closedAt: null,
        lastActivityAt: 0,
        lastReadAt: 0,
        live: false,
        firstStartListing: false,
        dismissed: false,
      }
      pulls.set(k, facts)
    }
    return facts
  }
  const each = (sql: string, use: (facts: PullFacts, row: Row) => void): void => {
    for (const row of db.prepare(sql).all() as Row[]) {
      use(touch(row['repo'] as string, row['number'] as number), row)
    }
  }
  const newest = (facts: PullFacts, at: unknown): void => {
    if (typeof at === 'number' && at > facts.lastActivityAt) facts.lastActivityAt = at
  }

  each(
    'SELECT lower(repo) AS repo, number, MAX(closed_at) AS closed_at FROM pull_retention GROUP BY 1, 2',
    (f, r) => {
      f.closedAt = typeof r['closed_at'] === 'number' ? r['closed_at'] : null
    },
  )
  each('SELECT repo, number, last_read_at AS at FROM head_seen', (f, r) => {
    if (typeof r['at'] === 'number') f.lastReadAt = r['at']
  })
  each(
    `SELECT lower(repo) AS repo, number,
            MAX(MAX(created_at), MAX(updated_at), MAX(COALESCE(outcome_at, 0))) AS at,
            MAX(${LIVE_JOB}) AS live
     FROM jobs GROUP BY 1, 2`,
    (f, r) => {
      newest(f, r['at'])
      if (r['live'] === 1) f.live = true
    },
  )
  each(
    `SELECT lower(repo) AS repo, number, MAX(checked_at) AS at, MAX(verdict = 'pending') AS pending, MAX(baseline) AS baseline
     FROM pr_checks GROUP BY 1, 2`,
    (f, r) => {
      newest(f, r['at'])
      if (r['pending'] === 1) f.live = true
      if (r['baseline'] === 1) f.firstStartListing = true
    },
  )
  each(
    'SELECT lower(repo) AS repo, number, MAX(created_at) AS at FROM review_records GROUP BY 1, 2',
    (f, r) => newest(f, r['at']),
  )
  each(
    `SELECT lower(repo) AS repo, number, MAX(asked_at) AS at, MAX(state IN ('asked', 'running')) AS live
     FROM chat_turns GROUP BY 1, 2`,
    (f, r) => {
      newest(f, r['at'])
      if (r['live'] === 1) f.live = true
    },
  )
  each(
    'SELECT lower(repo) AS repo, number, MAX(held_at) AS at, MAX(settled_at IS NULL) AS live FROM approval_holds GROUP BY 1, 2',
    (f, r) => {
      newest(f, r['at'])
      if (r['live'] === 1) f.live = true
    },
  )
  each(
    `SELECT lower(repo) AS repo, number, MAX(logged_at) AS at, MAX(state IN ('writing', 'standing')) AS live
     FROM change_requests GROUP BY 1, 2`,
    (f, r) => {
      newest(f, r['at'])
      if (r['live'] === 1) f.live = true
    },
  )
  each(
    'SELECT lower(repo) AS repo, number, MAX(dismissed_at) AS at FROM dismissed_findings GROUP BY 1, 2',
    (f, r) => {
      newest(f, r['at'])
      f.dismissed = true
    },
  )
  each(
    'SELECT lower(repo) AS repo, number, MAX(at) AS at FROM events WHERE repo IS NOT NULL AND number IS NOT NULL GROUP BY 1, 2',
    (f, r) => newest(f, r['at']),
  )
  each(
    'SELECT lower(repo) AS repo, number, MAX(created_at) AS at FROM notifications WHERE repo IS NOT NULL AND number IS NOT NULL GROUP BY 1, 2',
    (f, r) => newest(f, r['at']),
  )
  return [...pulls.values()]
}

/** Runs one statement and returns how many rows it removed. */
function removed(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  return Number(db.prepare(sql).run(...params).changes)
}

/** Fills a temp table with the pull requests of a list, 300 a statement (three bound values each stay far under SQLite's limit). */
function listPulls(
  db: DatabaseSync,
  table: string,
  pulls: readonly { repo: string; number: number }[],
): void {
  db.exec(
    `CREATE TEMP TABLE ${table} (repo TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (repo, number))`,
  )
  for (let i = 0; i < pulls.length; i += 300) {
    const chunk = pulls.slice(i, i + 300)
    db.prepare(
      `INSERT OR IGNORE INTO ${table} (repo, number) VALUES ${chunk.map(() => '(?, ?)').join(', ')}`,
    ).run(...chunk.flatMap((p) => [p.repo.toLowerCase(), p.number]))
  }
}

/** Whether a row of `outer` belongs to a pull request of the temp table `list`. */
const inList = (list: string, outer: string): string =>
  `EXISTS (SELECT 1 FROM ${list} p WHERE p.repo = lower(${outer}.repo) AND p.number = ${outer}.number)`

/** The day of `now`, minus `days`, as the `YYYY-MM-DD` text `review_days` keys on (UTC: the margin covers any zone). */
function dayBefore(now: number, days: number): string {
  return new Date(now - days * DAY_MS).toISOString().slice(0, 10)
}

/** The newest time any table holds, or null for an empty database. A running service writes one at least every search. */
function newestTime(db: DatabaseSync): number | null {
  const row = db
    .prepare(
      `SELECT MAX(
         COALESCE((SELECT MAX(at) FROM events), 0),
         COALESCE((SELECT MAX(updated_at) FROM jobs), 0),
         COALESCE((SELECT MAX(checked_at) FROM pr_checks), 0),
         COALESCE((SELECT MAX(last_read_at) FROM head_seen), 0),
         COALESCE((SELECT MAX(created_at) FROM notifications), 0),
         COALESCE((SELECT MAX(at) FROM pass_usage), 0),
         COALESCE((SELECT CAST(value AS INTEGER) FROM kv WHERE key = 'lastSearchAt' AND value GLOB '[0-9]*'), 0)
       ) AS newest`,
    )
    .get() as { newest: number }
  return row.newest > 0 ? row.newest : null
}

export function sweepRetention(db: DatabaseSync, input: SweepInput): RetentionSweep {
  const { now } = input
  const deleted: Record<string, number> = {}
  const count = (table: string, n: number): void => {
    if (n > 0) deleted[table] = (deleted[table] ?? 0) + n
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const newest = newestTime(db)
    if (newest !== null && now - newest > CLOCK_JUMP_MS) {
      db.exec('ROLLBACK')
      return { deleted, skipped: true }
    }
    // 1. what the head-move pass read of each pull request's state becomes the time it was found closed
    db.exec(
      `UPDATE pull_retention SET closed_at = NULL
         WHERE closed_at IS NOT NULL AND EXISTS (
           SELECT 1 FROM head_seen h WHERE h.repo = lower(pull_retention.repo) AND h.number = pull_retention.number
             AND h.pull_state = 'open')`,
    )
    db.exec(
      `UPDATE pull_retention SET
           closed_at = (SELECT h.state_at FROM head_seen h WHERE h.repo = lower(pull_retention.repo)
             AND h.number = pull_retention.number AND h.pull_state IN ('closed', 'merged') AND h.state_at IS NOT NULL),
           checked_at = (SELECT h.state_at FROM head_seen h WHERE h.repo = lower(pull_retention.repo)
             AND h.number = pull_retention.number AND h.pull_state IN ('closed', 'merged') AND h.state_at IS NOT NULL)
         WHERE closed_at IS NULL AND EXISTS (
           SELECT 1 FROM head_seen h WHERE h.repo = lower(pull_retention.repo) AND h.number = pull_retention.number
             AND h.pull_state IN ('closed', 'merged') AND h.state_at IS NOT NULL)`,
    )
    db.exec(
      `INSERT INTO pull_retention (repo, number, closed_at, checked_at)
         SELECT h.repo, h.number, h.state_at, h.state_at FROM head_seen h
         WHERE h.pull_state IN ('closed', 'merged') AND h.state_at IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM pull_retention p WHERE lower(p.repo) = h.repo AND p.number = h.number)`,
    )

    // 2 and 3. the pull requests past their time
    const facts = readFacts(db)
    const plan = planSweep(now, input.keepReviewDays, facts)
    // a pull request written to after it was found closed has reopened: the stamp goes
    const reopened = facts.filter((f) => f.closedAt !== null && f.lastActivityAt > f.closedAt)
    if (reopened.length > 0) {
      listPulls(db, 'sweep_reopened', reopened)
      db.exec(
        `UPDATE pull_retention SET closed_at = NULL WHERE ${inList('sweep_reopened', 'pull_retention')}`,
      )
      db.exec('DROP TABLE sweep_reopened')
    }
    if (plan.dropRecords.length > 0) {
      listPulls(db, 'sweep_records', plan.dropRecords)
      count(
        'review_records',
        removed(
          db,
          `DELETE FROM review_records WHERE ${inList('sweep_records', 'review_records')}`,
        ),
      )
      count(
        'chat_turns',
        removed(db, `DELETE FROM chat_turns WHERE ${inList('sweep_records', 'chat_turns')}`),
      )
      db.exec('DROP TABLE sweep_records')
    }
    if (plan.forget.length > 0) {
      listPulls(db, 'sweep_forget', plan.forget)
      for (const table of [
        'jobs',
        'pr_checks',
        'approval_holds',
        'change_requests',
        'dismissed_findings',
        'review_records',
        'chat_turns',
        'events',
        'head_seen',
        'pull_retention',
      ]) {
        count(table, removed(db, `DELETE FROM ${table} WHERE ${inList('sweep_forget', table)}`))
      }
      // a handled notification goes with its pull request; one still to be sent stays until it is sent
      count(
        'notifications',
        removed(
          db,
          `DELETE FROM notifications WHERE (notified_at IS NOT NULL OR dry = 1) AND ${inList('sweep_forget', 'notifications')}`,
        ),
      )
      db.exec('DROP TABLE sweep_forget')
    }

    // 4. the logs
    count(
      'pass_usage',
      removed(db, 'DELETE FROM pass_usage WHERE at < ?', now - USAGE_KEEP_DAYS * DAY_MS),
    )
    count(
      'review_days',
      removed(db, 'DELETE FROM review_days WHERE day < ?', dayBefore(now, REVIEW_DAYS_KEPT)),
    )
    // the approval record is what stops a head being approved twice, so only a row count far beyond use bounds it
    count(
      'approval_log',
      removed(
        db,
        'DELETE FROM approval_log WHERE rowid < (SELECT rowid FROM approval_log ORDER BY rowid DESC LIMIT 1 OFFSET ?)',
        APPROVAL_LOG_ROWS_KEPT - 1,
      ),
    )
    if (input.historyRowsKept !== null) {
      count(
        'events',
        removed(
          db,
          'DELETE FROM events WHERE id < (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?)',
          input.historyRowsKept - 1,
        ),
      )
    }
    if (input.notificationsKept !== null) {
      count(
        'notifications',
        removed(
          db,
          `DELETE FROM notifications
             WHERE id <= (SELECT id FROM notifications ORDER BY id DESC LIMIT 1 OFFSET ?)
               AND (notified_at IS NOT NULL OR dry = 1)`,
          input.notificationsKept,
        ),
      )
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // the transaction is already gone
    }
    throw error
  }
  // Freed pages are reused by later rows. A passive checkpoint never waits for a reader (TRUNCATE can wait out the
  // busy timeout), and the log's size limit set at open cuts the file back once it has been fully checkpointed.
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE)')
  } catch {
    // not a failure of the sweep
  }
  return { deleted, skipped: false }
}
