// Seeds a state database with pull requests in every condition the retention sweep has to tell apart, by plain
// INSERTs on a second connection (the store's own methods cannot write a row in the past). Used by the sweep's tests
// and by the before-and-after row counts.

import type { DatabaseSync } from 'node:sqlite'

import { loadSqlite } from '../src/ports/sqlite.js'

export const DAY = 86_400_000
export const NOW = Date.parse('2026-12-20T12:00:00Z')
const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)

export const TABLES = [
  'pr_checks',
  'jobs',
  'review_days',
  'events',
  'notifications',
  'pass_usage',
  'approval_log',
  'approval_holds',
  'review_records',
  'chat_turns',
  'pull_retention',
  'head_seen',
  'dismissed_findings',
  'change_requests',
  'memory_use',
  'kv',
  'repo_pins',
] as const

export async function openRaw(path: string): Promise<DatabaseSync> {
  const { DatabaseSync: Db } = await loadSqlite()
  const db = new Db(path)
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

export function counts(db: DatabaseSync): Record<string, number> {
  const out: Record<string, number> = {}
  for (const table of TABLES) {
    out[table] = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
  }
  return out
}

export type PullSeed = {
  repo?: string
  number: number
  /** What the head-move pass read, and how many days before NOW; omit for a pull request never read. */
  state?: 'open' | 'closed' | 'merged'
  stateDaysAgo?: number
  /** Days since anything happened on it (jobs, checks, records), when no state is read. */
  quietDays?: number
  jobState?: 'queued' | 'backlog' | 'reviewing' | 'done' | 'failed'
  /** The job's outcome is still being watched (not forgotten). */
  outcomeWatched?: boolean
  record?: boolean
  turn?: 'answered' | 'asked'
  dismissal?: boolean
  check?: 'accepted' | 'pending'
  baseline?: boolean
  request?: 'standing' | 'cleared'
  hold?: 'open' | 'settled'
  /** The hold waits for running checks and keeps the verdict it approves with comments on. */
  holdMinors?: boolean
  notification?: boolean
  /** The pull request was read closed but no sweep has stamped it yet (an upgraded database). */
  unstamped?: boolean
  /** A dismissal the owner made and undid. */
  revokedDismissal?: boolean
  /** A request for changes the owner dismissed by hand, settled. */
  ownerDismissedRequest?: boolean
  /** The job failed and its approval notice waits for the next start. */
  untold?: boolean
  /** The notification is sent and the inbox has not seen it handled. */
  inInbox?: boolean
}

let nextJob = 1000

/** Writes one pull request's rows; returns the job id. */
export function seedPull(db: DatabaseSync, seed: PullSeed): number {
  const repo = seed.repo ?? 'acme/api'
  const n = seed.number
  const at = NOW - (seed.stateDaysAgo ?? seed.quietDays ?? 0) * DAY
  const jobId = nextJob++
  db.prepare(
    `INSERT INTO pr_checks (repo, number, verdict, baseline, first_seen_at, checked_at, source, listed)
     VALUES (?, ?, ?, ?, ?, ?, 'search', 0)`,
  ).run(
    repo,
    n,
    seed.check === 'pending' ? 'pending' : 'accepted',
    seed.baseline === true ? 1 : 0,
    at - 9_000,
    at - 5_000,
  )
  const outcome = seed.record === true || seed.outcomeWatched === true ? 'posted' : null
  db.prepare(
    `INSERT INTO jobs (id, repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, created_at,
       updated_at, outcome, outcome_at, outcome_forgotten_at, failure)
     VALUES (?, ?, ?, ?, ?, 'main', 'a title', 'sam', 'user', ?, 'search', ?, ?, ?, ?, ?, ?)`,
  ).run(
    jobId,
    repo,
    n,
    HEAD,
    BASE,
    seed.untold === true ? 'failed' : (seed.jobState ?? 'done'),
    at - 9_000,
    at - 2_000,
    outcome,
    outcome === null ? null : at - 2_000,
    outcome === null || seed.outcomeWatched === true ? null : at + 2,
    seed.untold === true ? 'approval:unrecorded-untold' : null,
  )
  if (seed.state !== undefined) {
    db.prepare(
      `INSERT INTO head_seen (repo, number, head_sha, first_seen_at, last_read_at, pull_state, state_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(repo.toLowerCase(), n, HEAD, at - 8_000, at, seed.state, at)
    if (seed.state !== 'open' && seed.unstamped !== true) {
      // an earlier sweep stamped the close with its own time, a little after the pass read it
      db.prepare('INSERT OR IGNORE INTO pull_retention (repo, number) VALUES (?, ?)').run(repo, n)
      db.prepare(
        'UPDATE pull_retention SET closed_at = ?, checked_at = ? WHERE repo = ? AND number = ?',
      ).run(at + 60_000, at + 60_000, repo, n)
    }
  }
  if (seed.record === true) {
    db.prepare(
      `INSERT INTO review_records (job_id, repo, number, head_sha, base_sha, gate, reasons, findings_text, findings,
         coverage, lenses, posted_kind, created_at)
       VALUES (?, ?, ?, ?, ?, 'PASS', '[]', '', '[]', '{}', '[]', 'comment', ?)`,
    ).run(jobId, repo, n, HEAD, BASE, at - 1_000)
    db.prepare('INSERT OR IGNORE INTO pull_retention (repo, number) VALUES (?, ?)').run(repo, n)
  }
  if (seed.turn !== undefined) {
    db.prepare(
      `INSERT INTO chat_turns (repo, number, head_sha, state, question, asked_at, asked_from)
       VALUES (?, ?, ?, ?, 'why?', ?, 'window')`,
    ).run(repo, n, HEAD, seed.turn, at - 7_000)
    db.prepare('INSERT OR IGNORE INTO pull_retention (repo, number) VALUES (?, ?)').run(repo, n)
  }
  if (seed.dismissal === true) {
    db.prepare(
      `INSERT INTO dismissed_findings (repo, number, fingerprint, title, reason, severity, security, head_sha, dismissed_at)
       VALUES (?, ?, 'a.ts|correctness|t', 't', 'fine', 'minor', 0, ?, ?)`,
    ).run(repo, n, HEAD, at - 500)
  }
  if (seed.revokedDismissal === true) {
    db.prepare(
      `INSERT INTO dismissed_findings (repo, number, fingerprint, title, reason, severity, security, head_sha, dismissed_at, revoked_at)
       VALUES (?, ?, 'b.ts|correctness|u', 'u', 'fine', 'minor', 0, ?, ?, ?)`,
    ).run(repo, n, HEAD, at - 600, at - 400)
  }
  db.prepare(
    'INSERT INTO approval_log (repo, number, head_sha, logged_at) VALUES (?, ?, ?, ?)',
  ).run(repo, n, HEAD, at - 3_000)
  if (seed.request !== undefined) {
    db.prepare(
      `INSERT INTO change_requests (job_id, repo, number, head_sha, repository_id, state, logged_at, next_check_at)
       VALUES (?, ?, ?, ?, '5001', ?, ?, ?)`,
    ).run(jobId, repo, n, HEAD, seed.request, at - 2_500, at)
  }
  if (seed.ownerDismissedRequest === true) {
    db.prepare(
      `INSERT INTO change_requests (job_id, repo, number, head_sha, repository_id, state, logged_at, next_check_at, dismissed_by_owner)
       VALUES (?, ?, ?, ?, '5001', 'cleared', ?, ?, 1)`,
    ).run(jobId, repo, n, HEAD, at - 2_400, at)
  }
  if (seed.hold !== undefined) {
    db.prepare(
      `INSERT INTO approval_holds (job_id, kind, repo, number, head_sha, base_ref, repository_id, held_at, next_check_at, settled_at, minors)
       VALUES (?, 'held', ?, ?, ?, 'main', '5001', ?, ?, ?, ?)`,
    ).run(
      jobId,
      repo,
      n,
      HEAD,
      at - 2_500,
      at,
      seed.hold === 'settled' ? at : null,
      seed.holdMinors === true ? '{"gate":"REVISE"}' : null,
    )
  }
  db.prepare(
    `INSERT INTO events (at, kind, repo, number, detail) VALUES (?, 'review_done', ?, ?, 'done')`,
  ).run(at + 3, repo, n)
  if (seed.notification !== false) {
    db.prepare(
      `INSERT INTO notifications (job_id, kind, repo, number, title, created_at, notified_at, last_touched_at)
       VALUES (?, 'draft_ready', ?, ?, 'a title', ?, ?, ?)`,
    ).run(jobId, repo, n, at - 1_500, at - 1_000, seed.inInbox === true ? null : at + 10)
  }
  db.prepare(
    `INSERT INTO pass_usage (job_id, attempt, pass, at, outcome, repo, number) VALUES (?, 1, 'correctness', ?, 'done', ?, ?)`,
  ).run(jobId, at - 1_800, repo, n)
  return jobId
}

/** A database like a busy owner's, built over a year: closed pull requests of every age, and a few that are live. */
export function seedRealistic(db: DatabaseSync): void {
  let number = 1
  for (let day = 1; day <= 365; day += 3) {
    const state = day % 7 === 0 ? 'merged' : 'closed'
    seedPull(db, {
      number: number++,
      state,
      stateDaysAgo: day,
      record: true,
      ...(day % 5 === 0 ? { turn: 'answered' as const } : {}),
      dismissal: day % 4 === 0,
    })
  }
  for (let i = 0; i < 6; i++) {
    seedPull(db, {
      number: number++,
      state: 'open',
      stateDaysAgo: 0,
      record: true,
      outcomeWatched: true,
      dismissal: true,
    })
  }
  seedPull(db, {
    number: number++,
    state: 'open',
    stateDaysAgo: 1,
    jobState: 'queued',
    check: 'pending',
  })
  seedPull(db, {
    number: number++,
    state: 'closed',
    stateDaysAgo: 60,
    record: true,
    request: 'standing',
  })
  seedPull(db, { number, quietDays: 400, baseline: true, jobState: 'backlog' })
  for (let day = 0; day < 500; day++) {
    db.prepare(`INSERT INTO review_days (day, started) VALUES (?, 3)`).run(
      new Date(NOW - day * DAY).toISOString().slice(0, 10),
    )
  }
}
