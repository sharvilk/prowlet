// The retention sweep, table by table: a row past its bound goes and a row a rule still needs stays, the sweep is
// idempotent, runs in one transaction and changes nothing when it fails. Real SQLite files in a temp folder.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'

import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { DAY, NOW, counts, openRaw, seedPull, seedRealistic } from '../retentionRig.js'

let dir: string
let store: WatchStore
let db: DatabaseSync
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-retention-'))
  store = await openWatchStore(join(dir, 'state.db'))
  db = await openRaw(join(dir, 'state.db'))
  // a running service has searched a moment ago: the newest time the database holds is now
  store.patchState({ lastSearchAt: NOW })
})
afterEach(async () => {
  try {
    db.close()
    store.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const has = (table: string, number: number): boolean =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE number = ?`).get(number) as { n: number })
    .n > 0

/** A moment `by` after NOW, with a history row written then, as a running service would have: the clock did not jump. */
function later(by: number): number {
  db.prepare(`INSERT INTO events (at, kind, detail) VALUES (?, 'pass', 'x')`).run(NOW + by)
  return NOW + by
}

const HOUR = 3_600_000

const ALL_PULL_TABLES = [
  'jobs',
  'pr_checks',
  'review_records',
  'events',
  'notifications',
  'head_seen',
] as const

describe('records and questions: keep_review_days after the close', () => {
  it('removes the record and the questions of a pull request closed longer ago than the setting, and keeps the rest of its rows', () => {
    seedPull(db, { number: 1, state: 'closed', stateDaysAgo: 8, record: true, turn: 'answered' })
    store.sweepRetention(NOW, 7)
    assert.equal(has('review_records', 1), false)
    assert.equal(has('chat_turns', 1), false)
    assert.equal(has('jobs', 1), true, 'the job waits for the month')
    assert.equal(has('pull_retention', 1), true)
  })

  it('keeps them inside the window', () => {
    seedPull(db, { number: 1, state: 'merged', stateDaysAgo: 6, record: true })
    store.sweepRetention(NOW, 7)
    assert.equal(has('review_records', 1), true)
    store.sweepRetention(later(2 * DAY), 7)
    assert.equal(has('review_records', 1), false, 'stamped 6 days ago; 2 more days pass 7')
  })

  it('stamps a close with its own time the first time it sees it, so the pass lines written after the read do not undo it', () => {
    // read closed 40 days ago, its forgetting line 3 ms later, another line 4 s later: an upgraded database, never stamped
    seedPull(db, { number: 1, state: 'merged', stateDaysAgo: 40, record: true, unstamped: true })
    db.prepare(
      `INSERT INTO events (at, kind, repo, number, detail) VALUES (?, 'pass', 'acme/api', 1, 'x')`,
    ).run(NOW - 40 * DAY + 4_000)
    store.sweepRetention(NOW, 7)
    assert.equal(
      db.prepare('SELECT closed_at FROM pull_retention WHERE number = 1').get()?.['closed_at'],
      NOW,
    )
    assert.equal(has('jobs', 1), true, 'the windows count from the first sweep')
    assert.equal(has('review_records', 1), true)
    store.sweepRetention(later(8 * DAY), 7)
    assert.equal(has('review_records', 1), false)
    assert.equal(has('jobs', 1), true)
    store.sweepRetention(later(31 * DAY), 7)
    assert.equal(has('jobs', 1), false, 'and the month passes: the stamp was never cleared')
  })

  it('removes nothing at 0 days, which keeps for ever', () => {
    seedPull(db, { number: 1, state: 'closed', stateDaysAgo: 900, record: true, turn: 'answered' })
    store.sweepRetention(NOW, 0)
    assert.equal(has('review_records', 1), true)
    assert.equal(has('chat_turns', 1), true)
    assert.equal(has('jobs', 1), true)
  })

  it('keeps everything of an open pull request, however old its record, and of one that reopened', () => {
    seedPull(db, { number: 1, state: 'open', stateDaysAgo: 0, record: true, outcomeWatched: true })
    seedPull(db, { number: 2, state: 'closed', stateDaysAgo: 20, record: true })
    store.sweepRetention(NOW, 7)
    assert.equal(has('review_records', 2), false)
    seedPull(db, { number: 3, state: 'closed', stateDaysAgo: 20, record: true })
    store.sweepRetention(NOW - 30 * DAY, 7)
    assert.equal(has('review_records', 1), true)
    db.prepare(`UPDATE head_seen SET pull_state = 'open' WHERE number = 3`).run()
    store.sweepRetention(NOW, 7)
    assert.equal(has('review_records', 3), true, 'a reopened pull request is open again')
    assert.equal(
      db.prepare('SELECT closed_at FROM pull_retention WHERE number = 3').get()?.['closed_at'],
      null,
    )
  })
})

describe('every other row of a closed pull request goes a month after the close', () => {
  it('removes a closed pull request of 31 days from every table that keys on it', () => {
    seedPull(db, {
      number: 1,
      state: 'merged',
      stateDaysAgo: 31,
      record: true,
      turn: 'answered',
      dismissal: true,
      request: 'cleared',
      hold: 'settled',
      holdMinors: true,
    })
    seedPull(db, { number: 2, state: 'merged', stateDaysAgo: 29, record: true, dismissal: true })
    store.sweepRetention(NOW, 7)
    for (const table of [
      ...ALL_PULL_TABLES,
      'chat_turns',
      'change_requests',
      'approval_holds',
      'pull_retention',
    ])
      assert.equal(has(table, 1), false, table)
    for (const table of ALL_PULL_TABLES)
      assert.equal(has(table, 2), table === 'review_records' ? false : true, table)
  })

  it('waits for keep_review_days when that is longer than a month', () => {
    seedPull(db, { number: 1, state: 'closed', stateDaysAgo: 45, record: true })
    store.sweepRetention(NOW, 60)
    assert.equal(has('jobs', 1), true)
    assert.equal(has('review_records', 1), true)
    store.sweepRetention(later(16 * DAY), 60)
    assert.equal(has('jobs', 1), false)
  })

  it('keeps a notification that was never sent, and matches repository names without regard to case', () => {
    seedPull(db, { repo: 'Acme/API', number: 1, state: 'closed', stateDaysAgo: 40, record: true })
    db.prepare(
      `INSERT INTO notifications (kind, repo, number, title, created_at) VALUES ('needs_you', 'Acme/API', 1, 't', ?)`,
    ).run(NOW - 40 * DAY)
    store.sweepRetention(NOW, 7)
    assert.equal(has('jobs', 1), false)
    assert.equal(has('head_seen', 1), false)
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS n FROM notifications').get() as { n: number }).n,
      1,
    )
  })
})

describe('what a live rule needs is never removed', () => {
  const cases: [string, Parameters<typeof seedPull>[1]][] = [
    ['a queued job', { number: 1, jobState: 'queued' }],
    ['a job being reviewed', { number: 1, jobState: 'reviewing' }],
    ['a job in the backlog', { number: 1, jobState: 'backlog' }],
    ['an outcome still being watched', { number: 1, outcomeWatched: true }],
    ['a request for changes still standing', { number: 1, request: 'standing' }],
    ['an approval hold not settled', { number: 1, hold: 'open' }],
    [
      'a hold that waits for running checks, not settled',
      { number: 1, hold: 'open', holdMinors: true },
    ],
    ['a question waiting', { number: 1, turn: 'asked' }],
    ['a check still pending', { number: 1, check: 'pending' }],
  ]
  for (const [name, seed] of cases) {
    it(`keeps every row of a pull request closed for a year with ${name}`, () => {
      seedPull(db, { ...seed, state: 'closed', stateDaysAgo: 365, record: true, dismissal: true })
      const before = counts(db)
      store.sweepRetention(NOW, 7)
      const after = counts(db)
      for (const table of [
        'jobs',
        'review_records',
        'dismissed_findings',
        'head_seen',
        'pr_checks',
        'approval_log',
      ]) {
        assert.equal(after[table], before[table], table)
      }
    })
  }

  it('keeps the dismissals of an open pull request', () => {
    seedPull(db, {
      number: 1,
      state: 'open',
      stateDaysAgo: 0,
      record: true,
      dismissal: true,
      outcomeWatched: true,
    })
    store.sweepRetention(NOW, 7)
    assert.equal(has('dismissed_findings', 1), true)
  })
})

describe('a pull request never seen closed', () => {
  it('is treated as closed at its last activity once nothing has touched it for 180 days, and its rows go a month after that', () => {
    seedPull(db, { number: 1, quietDays: 200 })
    seedPull(db, { number: 2, quietDays: 100 })
    store.sweepRetention(NOW, 7)
    assert.equal(has('jobs', 1), false)
    assert.equal(has('jobs', 2), true)
  })

  it('does not remove what the first start listed as already there, which only a close lifts', () => {
    seedPull(db, { number: 1, quietDays: 500, baseline: true })
    store.sweepRetention(NOW, 7)
    assert.equal(has('pr_checks', 1), true)
    seedPull(db, { number: 2, state: 'closed', stateDaysAgo: 500, baseline: true })
    store.sweepRetention(NOW, 7)
    assert.equal(has('pr_checks', 2), false)
  })
})

describe('the logs', () => {
  it('removes pass usage past 400 days and review days past 35, and keeps the rest', () => {
    seedPull(db, { number: 1, state: 'open', stateDaysAgo: 0, outcomeWatched: true })
    seedPull(db, { number: 2, state: 'open', stateDaysAgo: 0, outcomeWatched: true })
    db.prepare('UPDATE pass_usage SET at = ? WHERE number = 1').run(NOW - 401 * DAY)
    db.prepare('UPDATE pass_usage SET at = ? WHERE number = 2').run(NOW - 399 * DAY)
    db.prepare(
      `INSERT INTO review_days (day, started) VALUES ('2026-10-01', 2), ('2026-12-01', 2)`,
    ).run()
    store.sweepRetention(NOW, 7)
    assert.equal(has('pass_usage', 1), false)
    assert.equal(has('pass_usage', 2), true)
    assert.deepEqual(
      db
        .prepare('SELECT day FROM review_days ORDER BY day')
        .all()
        .map((r) => r['day']),
      ['2026-12-01'],
    )
  })

  it('trims the history and the handled notifications to the rows kept, and never a notification still to be sent', () => {
    db.prepare(
      `INSERT INTO notifications (kind, repo, number, title, created_at) VALUES ('needs_you', 'acme/api', 1, 't', 1)`,
    ).run()
    for (let n = 1; n <= 10; n++)
      seedPull(db, { number: n, state: 'open', stateDaysAgo: 0, outcomeWatched: true })
    store.setRetention({ historyRowsKept: 4, notificationsKept: 3 })
    store.sweepRetention(NOW, 7)
    const c = counts(db)
    assert.equal(c['events'], 4)
    assert.equal(c['notifications'], 4, 'the newest three handled rows and the oldest, unsent one')
    assert.equal(
      (
        db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE notified_at IS NULL`).get() as {
          n: number
        }
      ).n,
      1,
    )
  })

  it('does not trim the history or the notifications when no row count is set', () => {
    for (let n = 1; n <= 5; n++)
      seedPull(db, { number: n, state: 'open', stateDaysAgo: 0, outcomeWatched: true })
    store.sweepRetention(NOW, 7)
    assert.equal(counts(db)['events'], 5)
    assert.equal(counts(db)['notifications'], 5)
  })
})

describe('the sweep as a whole', () => {
  it('is idempotent: a second sweep removes nothing', () => {
    seedRealistic(db)
    const first = store.sweepRetention(NOW, 7)
    assert.ok(Object.keys(first.deleted).length > 0)
    const after = counts(db)
    assert.deepEqual(store.sweepRetention(NOW, 7).deleted, {})
    assert.deepEqual(counts(db), after)
  })

  it('shrinks a year of closed pull requests to the live ones and the last month, and reports what each table lost', () => {
    seedRealistic(db)
    const before = counts(db)
    const { deleted } = store.sweepRetention(NOW, 7)
    const after = counts(db)
    for (const [table, n] of Object.entries(deleted))
      assert.equal(before[table]! - after[table]!, n, table)
    assert.ok(after['jobs']! < before['jobs']! / 4)
    assert.equal(has('jobs', 130), true, 'the standing request keeps its pull request')
  })

  it('removes nothing when it fails half way, and throws', () => {
    seedRealistic(db)
    db.exec(
      `CREATE TRIGGER refuse BEFORE DELETE ON head_seen BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    )
    const before = counts(db)
    assert.throws(() => store.sweepRetention(NOW, 7), /refused/)
    assert.deepEqual(counts(db), before)
    db.exec('DROP TRIGGER refuse')
    assert.ok(
      Object.keys(store.sweepRetention(NOW, 7).deleted).length > 0,
      'the next sweep works: no temp table or lock was left',
    )
  })

  it('refuses a keep_review_days that is not a whole number of days from 0, and a time that is not one', () => {
    assert.throws(() => store.sweepRetention(NOW, -1), /whole number/)
    assert.throws(() => store.sweepRetention(NOW, 1.5), /whole number/)
    assert.throws(() => store.sweepRetention(Number.NaN, 7))
  })
})

describe('a pull request that reopened after it was found closed', () => {
  const closed = (): void => {
    seedPull(db, { number: 1, state: 'merged', stateDaysAgo: 40, record: true, dismissal: true })
  }
  const rowsOf = (): Record<string, number> => {
    const c = counts(db)
    return {
      jobs: c['jobs']!,
      pr_checks: c['pr_checks']!,
      dismissed: c['dismissed_findings']!,
      head_seen: c['head_seen']!,
    }
  }

  it('is forgotten when nothing is newer than the close (the control)', () => {
    closed()
    store.sweepRetention(NOW, 7)
    assert.equal(has('jobs', 1), false)
  })

  const newer: [string, () => void][] = [
    [
      'a job',
      () =>
        db
          .prepare(
            `INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, created_at, updated_at)
             VALUES ('acme/api', 1, ?, ?, 'main', 't', 's', 'user', 'done', 'search', ?, ?)`,
          )
          .run('c'.repeat(40), 'd'.repeat(40), NOW - 3 * DAY, NOW - 3 * DAY),
    ],
    [
      'a dismissal',
      () =>
        db
          .prepare(
            `INSERT INTO dismissed_findings (repo, number, fingerprint, title, reason, severity, security, head_sha, dismissed_at)
             VALUES ('acme/api', 1, 'b.ts|x|y', 't', 'r', 'minor', 0, ?, ?)`,
          )
          .run('c'.repeat(40), NOW - 3 * DAY),
    ],
    [
      'a check',
      () => db.prepare('UPDATE pr_checks SET checked_at = ? WHERE number = 1').run(NOW - 3 * DAY),
    ],
    [
      'a question',
      () =>
        db
          .prepare(
            `INSERT INTO chat_turns (repo, number, head_sha, state, question, asked_at, asked_from) VALUES ('acme/api', 1, ?, 'answered', 'q', ?, 'window')`,
          )
          .run('c'.repeat(40), NOW - 3 * DAY),
    ],
    [
      'a history row',
      () =>
        db
          .prepare(
            `INSERT INTO events (at, kind, repo, number, detail) VALUES (?, 'pass', 'acme/api', 1, 'x')`,
          )
          .run(NOW - 3 * DAY),
    ],
  ]
  for (const [name, write] of newer) {
    it(`keeps every row when ${name} is newer than the close, and clears the stamp`, () => {
      closed()
      write()
      const before = rowsOf()
      store.sweepRetention(NOW, 7)
      assert.deepEqual(rowsOf(), before)
      assert.equal(has('review_records', 1), true)
      assert.equal(
        db.prepare('SELECT closed_at FROM pull_retention WHERE number = 1').get()?.['closed_at'],
        null,
      )
    })
  }
})

describe('the approval record', () => {
  it('outlives the pull request it was written for', () => {
    seedPull(db, { number: 1, state: 'merged', stateDaysAgo: 90, record: true })
    store.sweepRetention(NOW, 7)
    assert.equal(has('jobs', 1), false)
    assert.equal(has('approval_log', 1), true)
  })

  it('is bounded by 50,000 rows, the newest kept', () => {
    seedPull(db, { number: 1, state: 'open', stateDaysAgo: 0, outcomeWatched: true })
    db.exec(
      `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 50005)
       INSERT INTO approval_log (repo, number, head_sha, logged_at) SELECT 'acme/api', i, '${'a'.repeat(40)}', ${NOW} FROM n`,
    )
    store.sweepRetention(NOW, 7)
    assert.equal(counts(db)['approval_log'], 50_000)
    assert.equal(has('approval_log', 1), false, 'the oldest went')
    assert.equal(has('approval_log', 50_005), true)
  })
})

describe('a pull request nothing has touched', () => {
  it('keeps one with an owner dismissal, and forgets one without, after 200 quiet days', () => {
    seedPull(db, { number: 1, quietDays: 200, dismissal: true })
    seedPull(db, { number: 2, quietDays: 200 })
    seedPull(db, { number: 3, state: 'open', stateDaysAgo: 0, outcomeWatched: true })
    store.sweepRetention(NOW, 7)
    assert.equal(has('jobs', 1), true)
    assert.equal(has('dismissed_findings', 1), true)
    assert.equal(has('jobs', 2), false)
  })
})

describe('the history cap counts rows, not ids', () => {
  it('keeps the newest N rows when the ids have gaps, in the sweep and as rows are written', () => {
    for (let n = 1; n <= 10; n++) {
      db.prepare(`INSERT INTO events (id, at, kind, detail) VALUES (?, ?, 'pass', 'x')`).run(
        n * 10,
        NOW,
      )
    }
    store.setRetention({ historyRowsKept: 4, notificationsKept: null })
    store.sweepRetention(NOW, 7)
    assert.deepEqual(
      db
        .prepare('SELECT id FROM events ORDER BY id')
        .all()
        .map((r) => r['id']),
      [70, 80, 90, 100],
    )
    store.addEvent({ kind: 'pass', repo: null, number: null, headSha: null, detail: 'new' }, NOW)
    assert.deepEqual(
      db
        .prepare('SELECT id FROM events ORDER BY id')
        .all()
        .map((r) => r['id'])
        .slice(0, 2),
      [80, 90],
    )
    assert.equal(counts(db)['events'], 4)
  })
})

describe('the owner’s own decisions', () => {
  const owner = {
    dismissal: true,
    revokedDismissal: true,
    ownerDismissedRequest: true,
    request: 'cleared',
  } as const

  for (const days of [31, 400]) {
    it(`outlive a pull request that reopened without a trace, ${days} days after its first close`, () => {
      seedPull(db, { number: 1, state: 'merged', stateDaysAgo: days, record: true, ...owner })
      store.sweepRetention(later(0), 7)
      assert.equal(has('jobs', 1), false, 'the rest of its rows go')
      assert.equal(
        (
          db.prepare('SELECT COUNT(*) AS n FROM dismissed_findings WHERE number = 1').get() as {
            n: number
          }
        ).n,
        1,
        'the dismissal he made and did not undo stays, the undone one goes',
      )
      assert.equal(
        db.prepare('SELECT revoked_at FROM dismissed_findings WHERE number = 1').get()?.[
          'revoked_at'
        ],
        null,
      )
      assert.equal(store.hasOwnerDismissedRequest('acme/api', 1), true)
      assert.equal(
        (
          db.prepare('SELECT COUNT(*) AS n FROM change_requests WHERE number = 1').get() as {
            n: number
          }
        ).n,
        1,
        'only his dismissed request stays, not the ledger row PRowlet wrote',
      )
    })
  }

  it('are bounded by 50,000 rows each, the newest kept', () => {
    seedPull(db, {
      number: 1,
      state: 'open',
      stateDaysAgo: 0,
      outcomeWatched: true,
      ownerDismissedRequest: true,
      dismissal: true,
    })
    db.exec(
      `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 50005)
       INSERT INTO dismissed_findings (repo, number, fingerprint, title, reason, severity, security, head_sha, dismissed_at)
         SELECT 'acme/api', i, 'f', 't', 'r', 'minor', 0, '${'a'.repeat(40)}', ${NOW} FROM n;
       WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < 50005)
       INSERT INTO change_requests (job_id, repo, number, head_sha, repository_id, state, logged_at, next_check_at, dismissed_by_owner)
         SELECT 1, 'acme/api', i, '${'a'.repeat(40)}', '5001', 'cleared', ${NOW}, ${NOW}, 1 FROM n`,
    )
    store.sweepRetention(NOW, 7)
    const n = (t: string): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
    assert.equal(n('dismissed_findings'), 50_000)
    assert.equal(n('change_requests'), 50_000 - 0)
  })
})

describe('what is still in the inbox, and a failed job still to be told', () => {
  it('never trims a notification the inbox still lists, by count or with its pull request, and trims the handled', () => {
    seedPull(db, { number: 1, state: 'merged', stateDaysAgo: 40, record: true, inInbox: true })
    seedPull(db, { number: 2, state: 'merged', stateDaysAgo: 40, record: true })
    for (let n = 3; n <= 6; n++)
      seedPull(db, { number: n, state: 'open', stateDaysAgo: 0, outcomeWatched: true })
    store.setRetention({ historyRowsKept: null, notificationsKept: 1 })
    store.sweepRetention(NOW, 7)
    assert.equal(has('notifications', 1), true, 'sent and not yet seen handled')
    assert.equal(has('notifications', 2), false)
    assert.equal(
      (
        db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE number >= 3').get() as {
          n: number
        }
      ).n,
      1,
      'the newest one handled row is all the count keeps',
    )
  })

  it('does not trim an inbox item as a notification is written either', () => {
    seedPull(db, { number: 1, state: 'open', stateDaysAgo: 0, outcomeWatched: true, inInbox: true })
    store.setRetention({ historyRowsKept: null, notificationsKept: 1 })
    for (let n = 2; n <= 4; n++) {
      store.raiseNotification({
        jobId: null,
        kind: 'needs_you',
        repo: 'acme/api',
        number: n,
        headSha: null,
        title: 't',
        summary: null,
        counts: null,
        reviewId: null,
        condition: null,
        episode: null,
        dry: false,
        createdAt: NOW,
      })
    }
    assert.equal(has('notifications', 1), true)
  })

  it('keeps every row of a pull request that has a failed job whose approval notice waits for the next start', () => {
    seedPull(db, { number: 1, state: 'merged', stateDaysAgo: 40, record: true, untold: true })
    store.sweepRetention(NOW, 7)
    assert.equal(has('jobs', 1), true)
    assert.equal(has('review_records', 1), true)
  })
})

describe('a stamp cleared by newer activity', () => {
  const reopen = (): void => {
    seedPull(db, { number: 1, state: 'merged', stateDaysAgo: 40, record: true })
    db.prepare(
      `INSERT INTO events (at, kind, repo, number, detail) VALUES (?, 'pass', 'acme/api', 1, 'x')`,
    ).run(NOW - 3 * DAY)
  }
  const stamp = (): unknown =>
    db.prepare('SELECT closed_at FROM pull_retention WHERE number = 1').get()?.['closed_at']

  it('is not made again from the same read of the state, and the state the screens quote stays', () => {
    reopen()
    const seen = db.prepare('SELECT pull_state, state_at FROM head_seen WHERE number = 1').get()
    store.sweepRetention(NOW, 7)
    assert.equal(stamp(), null)
    store.sweepRetention(later(HOUR), 7)
    store.sweepRetention(later(2 * HOUR), 7)
    assert.equal(stamp(), null, 'still open: nothing newer than the read it came from')
    assert.equal(has('jobs', 1), true)
    assert.deepEqual(
      { ...db.prepare('SELECT pull_state, state_at FROM head_seen WHERE number = 1').get() },
      { ...seen },
    )
  })

  it('is made again from a newer read that finds it closed', () => {
    reopen()
    store.sweepRetention(NOW, 7)
    db.prepare('UPDATE head_seen SET state_at = ?, last_read_at = ? WHERE number = 1').run(
      NOW - DAY,
      NOW - DAY,
    )
    const at = later(HOUR)
    store.sweepRetention(at, 7)
    assert.equal(stamp(), at)
    store.sweepRetention(later(31 * DAY), 7)
    assert.equal(has('jobs', 1), false, 'and its windows run from that stamp')
  })
})

describe('condition notices', () => {
  const add = (kind: string, condition: string | null, daysAgo: number, touched: boolean): void => {
    db.prepare(
      `INSERT INTO notifications (kind, repo, number, title, created_at, notified_at, last_touched_at, condition, episode)
       VALUES (?, ?, ?, 't', ?, ?, ?, ?, ?)`,
    ).run(
      kind,
      condition === null ? 'acme/api' : null,
      condition === null ? 1 : null,
      NOW - daysAgo * DAY,
      NOW - daysAgo * DAY,
      touched ? NOW : null,
      condition,
      condition === null ? null : `${condition}-${daysAgo}`,
    )
  }
  const kinds = (): string[] =>
    db
      .prepare('SELECT kind, condition FROM notifications ORDER BY id')
      .all()
      .map((r) => `${r['kind']}/${r['condition'] ?? '-'}`)

  it('go 30 days after they were sent though nothing marks them touched, and a draft in the inbox stays', () => {
    add('needs_you', 'breaker', 31, false)
    add('needs_you', 'usage_limit', 29, false)
    add('draft_ready', null, 400, false)
    store.sweepRetention(NOW, 7)
    assert.deepEqual(kinds(), ['needs_you/usage_limit', 'draft_ready/-'])
  })

  const breaker = {
    failures: 3,
    firstJobId: null,
    mixed: false,
    trips: 1,
    until: null,
    raised: true,
  }

  it('stay while their condition still stands, and go once it has ended', () => {
    add('needs_you', 'breaker', 40, false)
    add('needs_you', 'usage_limit', 40, false)
    store.patchState({ breaker, paused: true, pausedFor: 'usage-limit' })
    store.sweepRetention(NOW, 7)
    assert.equal(kinds().length, 2, 'a breaker still raised and a pause still on')
    store.patchState({ breaker: { ...breaker, raised: false } })
    store.sweepRetention(later(HOUR), 7)
    assert.deepEqual(kinds(), ['needs_you/usage_limit'])
    store.patchState({ paused: false })
    store.sweepRetention(later(2 * HOUR), 7)
    assert.deepEqual(kinds(), [])
  })

  it('also go for an account notice (named by its episode) 30 days on, never while the account problem stands', () => {
    const account = (kind: string, daysAgo: number): void => {
      db.prepare(
        `INSERT INTO notifications (kind, title, created_at, notified_at, episode) VALUES ('needs_you', 't', ?, ?, ?)`,
      ).run(NOW - daysAgo * DAY, NOW - daysAgo * DAY, `${kind}:${NOW - daysAgo * DAY}`)
    }
    account('account_mismatch', 40)
    account('account_unavailable', 40)
    account('account_mismatch', 10)
    store.patchState({ lastFailure: { kind: 'account_mismatch', message: 'm', at: NOW } })
    store.sweepRetention(NOW, 7)
    const left = (): string[] =>
      db
        .prepare('SELECT episode FROM notifications ORDER BY id')
        .all()
        .map((r) => String(r['episode']).split(':')[0] as string)
    assert.deepEqual(
      left(),
      ['account_mismatch', 'account_mismatch'],
      'the standing mismatch stays, the unavailable one went, the new one stays',
    )
    store.patchState({ lastFailure: null })
    store.sweepRetention(later(HOUR), 7)
    assert.deepEqual(left(), ['account_mismatch'], 'ended: only the one under 30 days stays')
  })
})
