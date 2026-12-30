import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { REVIEW_STARTED } from '../../src/core/rowFigures.js'
import { noFindingsNotification, publisherNotification } from '../../src/core/notifications.js'
import { failedNotification } from '../../src/core/notifications.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { RunUsage } from '../../src/core/usage.js'
import type {
  NewJob,
  NewOutcome,
  NewReviewRecord,
  OutcomeKind,
} from '../../src/core/watch-ports.js'
import type { PendingInput, QueuedJob, StoredCheck } from '../../src/core/watch-types.js'
import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import { stateFolder } from '../../src/ports/app.js'
import {
  COUNT_NOTIFICATIONS_SQL,
  LATEST_RECORD_FINDINGS_SQL,
  LATEST_REPO_MEMORY_SQL,
  COUNT_FINISHED_BY_REPO_SQL,
  LIST_KIND_SINCE_SQL,
  FORGET_OUTCOMES_SQL,
  LIST_ARRIVALS_SQL,
  LIST_FINISHED_REVIEWS_SQL,
  LIST_OUTCOMES_SQL,
  LIST_PULL_EVENTS_SQL,
  LIST_JOB_USAGE_SQL,
  LIST_PULL_JOBS_SQL,
  LIST_PULL_NOTIFICATIONS_SQL,
  MIGRATIONS,
  STATE_DB_NAME,
  StoreError,
  migrate,
  openWatchStateReadOnly,
  openWatchStore,
} from '../../src/ports/watch-store.js'
import { loadSqlite } from '../../src/ports/sqlite.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-store-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const check = (over: Partial<StoredCheck> = {}): StoredCheck => ({
  repo: 'acme/api',
  number: 1,
  seenUpdatedAt: null,
  verdict: 'accepted',
  reason: null,
  baseline: false,
  checkedAt: 100,
  fingerprint: null,
  detail: null,
  ...over,
})
const usageOf = (outputTokens: number, costUsd = 0.1): RunUsage => ({
  inputTokens: 3,
  outputTokens,
  cacheReadTokens: 2_000,
  cacheWriteTokens: 500,
  costUsd,
  turns: 4,
  durationMs: 60_000,
  apiDurationMs: 50_000,
  models: [
    {
      model: 'claude-opus-5-5',
      inputTokens: 3,
      outputTokens,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 500,
      costUsd,
    },
  ],
})
const asked = (
  answer: 'pending' | 'gone' | 'unknown',
): { head: string; answer: typeof answer } => ({
  head: 'a'.repeat(40),
  answer,
})
const job = (over: Partial<NewJob> = {}): NewJob => ({
  repo: 'acme/api',
  number: 1,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 't',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
  ...over,
})

describe('the database file', () => {
  it('lives in the state folder: ~/.prowlet by default', () => {
    assert.equal(
      join(stateFolder({}, '/home/riley'), STATE_DB_NAME),
      '/home/riley/.prowlet/state.db',
    )
  })

  it('is created owner-only in an owner-only folder, with nothing group- or world-readable beside it', async () => {
    const previous = process.umask(0o000)
    try {
      const path = join(dir, 'nested', 'state.db')
      const store = await openWatchStore(path)
      store.patchState({ login: 'riley' })
      assert.equal((await stat(path)).mode & 0o777, 0o600)
      assert.equal((await stat(join(dir, 'nested'))).mode & 0o777, 0o700)
      for (const name of await readdir(join(dir, 'nested'))) {
        assert.equal((await stat(join(dir, 'nested', name))).mode & 0o077, 0, name)
      }
      store.close()
    } finally {
      process.umask(previous)
    }
  })

  it('keeps its contents across a restart', async () => {
    const path = join(dir, 'state.db')
    const first = await openWatchStore(path)
    first.patchState({
      firstStartAt: 5,
      teamIds: [1, 2],
      lastFailure: { kind: 'auth', message: 'm', at: 9 },
    })
    first.saveCheck(check(), job())
    first.close()
    const second = await openWatchStore(path)
    assert.deepEqual(second.getState().teamIds, [1, 2])
    assert.equal(second.getState().firstStartAt, 5)
    assert.equal(second.listJobs().length, 1)
    second.close()
  })

  it('starts at the initial state, and a patch changes only what it names', async () => {
    const store = await openWatchStore(':memory:')
    assert.deepEqual(store.getState(), INITIAL_WATCH_STATE)
    store.patchState({ login: 'riley' })
    store.patchState({ mode: 'search_only' })
    assert.equal(store.getState().login, 'riley')
    assert.equal(store.getState().mode, 'search_only')
    store.close()
  })

  it('runs its migrations from version 1 and records the version', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    assert.deepEqual(
      { ...(raw.prepare('PRAGMA user_version').get() as object) },
      { user_version: MIGRATIONS.length },
    )
    raw.close()
    await (await openWatchStore(path)).close() // a second open runs nothing and does not fail
  })

  it('refuses at open a database without the index the inbox reads by', async () => {
    const path = join(dir, 'noindex.db')
    await (await openWatchStore(path)).close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec('DROP INDEX notifications_by_time')
    raw.close()
    await assert.rejects(openWatchStore(path), (error: Error) =>
      /no index named notifications_by_time/.test(error.message),
    )
  })

  it('upgrades a version 1 database in place and keeps its rows', async () => {
    const path = join(dir, 'v1.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(MIGRATIONS[0] as string)
    raw.exec('PRAGMA user_version = 1')
    raw.exec(`INSERT INTO kv (key, value) VALUES ('login', '"riley"')`)
    raw.exec(`INSERT INTO pr_checks (repo, number, verdict, baseline, first_seen_at, checked_at)
              VALUES ('acme/api', 1, 'pending', 1, 5, 5), ('acme/api', 2, 'accepted', 1, 5, 5)`)
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'backlog', 'search', 5, 5)`)
    raw.close()

    const store = await openWatchStore(path)
    assert.equal(store.getState().login, 'riley')
    assert.deepEqual(
      store.listPending(10).map((p) => `${p.number} ${p.source} listed=${p.listed}`),
      ['1 search listed=true'],
    )
    const kept = store.getCheck('acme/api', 2)
    assert.equal(kept?.fingerprint, null)
    assert.equal(kept?.baseline, true)
    const old = store.listJobs()[0]
    assert.equal(old?.attempts, 0)
    assert.equal(old?.failure, null)
    assert.equal(old?.state, 'backlog')
    // The rebuilt table keeps counting after the old rows, and knows the `dropped` state.
    store.saveCheck(check({ number: 2, verdict: 'skipped', reason: 'draft' }))
    assert.deepEqual(
      store.listJobs().map((j) => `${j.id} ${j.state} ${j.failure}`),
      [`${old?.id} dropped draft`],
    )
    store.saveCheck(check({ number: 3 }), job({ number: 3 }))
    assert.ok((store.listJobs()[1]?.id ?? 0) > (old?.id ?? 0))
    assert.equal(store.noteReadFailure('acme/api', 1), 1)
    assert.equal(store.noteReadFailure('acme/api', 1), 2)
    assert.equal(store.noteReadFailure('acme/api', 2), 0) // decided, not pending
    store.close()
    const again = new DatabaseSync(path)
    assert.deepEqual(
      { ...(again.prepare('PRAGMA user_version').get() as object) },
      { user_version: MIGRATIONS.length },
    )
    again.close()
  })

  it('upgrades a version 2 database in place, keeping its rows and adding the daily counts', async () => {
    const path = join(dir, 'v2.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(MIGRATIONS[0] as string)
    raw.exec(MIGRATIONS[1] as string)
    raw.exec('PRAGMA user_version = 2')
    raw.exec(`INSERT INTO kv (key, value) VALUES ('login', '"riley"')`)
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, failure, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'queued', 'search', 1, NULL, 5, 5)`)
    raw.close()

    const store = await openWatchStore(path)
    assert.equal(store.getState().login, 'riley')
    assert.equal(store.getState().usageLimit, null)
    const kept = store.listJobs()[0]
    assert.equal(kept?.state, 'queued')
    assert.equal(kept?.attempts, 1)
    assert.equal(store.reviewsOn('2026-11-25'), 0)
    assert.equal(store.addReviews('2026-11-25', 1), 1)
    store.close()
    const again = new DatabaseSync(path)
    assert.deepEqual(
      { ...(again.prepare('PRAGMA user_version').get() as object) },
      { user_version: MIGRATIONS.length },
    )
    again.close()
  })

  it('refuses a database from a newer PRowlet and one that is not a database', async () => {
    const newer = join(dir, 'newer.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(newer)
    raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
    raw.close()
    await assert.rejects(
      openWatchStore(newer),
      (e: unknown) => e instanceof StoreError && /newer PRowlet/.test(e.message),
    )

    const junk = join(dir, 'junk.db')
    await writeFile(junk, 'this is not sqlite at all, it is much longer than a header '.repeat(10))
    await assert.rejects(openWatchStore(junk), (e: unknown) => e instanceof StoreError)
  })
})

describe('the queue', () => {
  it('queues a pull request head once: the same head is a duplicate', async () => {
    const store = await openWatchStore(':memory:')
    assert.deepEqual(store.saveCheck(check(), job()), { job: 'inserted', dropped: 0, told: false })
    assert.deepEqual(store.saveCheck(check({ checkedAt: 200 }), job()), {
      job: 'duplicate',
      dropped: 0,
      told: false,
    })
    assert.equal(store.listJobs().length, 1)
    store.close()
  })

  it('a new head supersedes the earlier job still waiting, but not one being reviewed', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(), job({ headSha: '1'.repeat(40) }))
    store.saveCheck(check({ number: 2 }), job({ number: 2, headSha: '2'.repeat(40) }))
    const taken = store.claimNext(150)
    assert.equal(taken?.number, 1)
    store.saveCheck(check({ checkedAt: 200 }), job({ headSha: '3'.repeat(40) }))
    store.saveCheck(
      check({ number: 2, checkedAt: 200 }),
      job({ number: 2, headSha: '4'.repeat(40) }),
    )
    assert.deepEqual(
      store.listJobs().map((j) => `${j.number}:${j.headSha[0]}:${j.state}`),
      ['1:1:reviewing', '2:2:superseded', '1:3:queued', '2:4:queued'],
    )
    store.close()
  })

  it('brings back a head that returns after being superseded', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(), job({ headSha: '1'.repeat(40) }))
    store.saveCheck(check(), job({ headSha: '2'.repeat(40) }))
    assert.deepEqual(store.saveCheck(check(), job({ headSha: '1'.repeat(40) })), {
      job: 'inserted',
      dropped: 0,
      told: false,
    })
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['queued', 'superseded'],
    )
    store.close()
  })

  it('hands out the oldest queued job first, marks it reviewing, and skips the backlog', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 10 }), job({ number: 1, state: 'backlog' }))
    store.saveCheck(check({ number: 2, checkedAt: 20 }), job({ number: 2 }))
    store.saveCheck(check({ number: 3, checkedAt: 30 }), job({ number: 3 }))
    assert.equal(store.claimNext(40)?.number, 2)
    assert.equal(store.claimNext(41)?.number, 3)
    assert.equal(store.claimNext(42), undefined)
    store.close()
  })

  it('sends a job that just failed, or that the breaker gave back, behind every other queued job', async () => {
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2, 3])
      store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    const first = store.claimNext(10)
    assert.equal(first?.number, 1)
    assert.equal(store.releaseClaim(first!.id, 11, 'boom', 3), 'requeued')
    const second = store.claimNext(12)
    assert.equal(second?.number, 2)
    store.abandonClaim(second!.id, 13, '2026-11-25', true)
    // 3 never failed; then 1 (failed at 11) before 2 (given back at 13)
    assert.deepEqual(
      [store.claimNext(14)?.number, store.claimNext(15)?.number, store.claimNext(16)?.number],
      [3, 1, 2],
    )
    store.close()
  })

  it('a promoted job that has failed goes behind the others; asking for a review again puts it first', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1, state: 'backlog' }))
    store.saveCheck(check({ number: 2, checkedAt: 2 }), job({ number: 2 }))
    assert.equal(store.requestReview('acme/api', 1, 5), 'queued')
    const first = store.claimNext(10)
    assert.equal(first?.number, 1, 'never failed: promoted goes first')
    assert.equal(store.releaseClaim(first!.id, 11, 'boom', 3), 'requeued')
    assert.equal(store.claimNext(12)?.number, 2, 'failed: behind the job that never failed')
    assert.equal(store.claimNext(13)?.number, 1)
    store.close()
  })

  it('asking for a job done in a dry run queues it again, and a job done live queues again for the same head', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2, checkedAt: 2 }), job({ number: 2 }))
    store.finish(store.claimNext(10)!.id, 'done', 11, 1, true)
    store.finish(store.claimNext(12)!.id, 'done', 13, 1, false)
    assert.equal(store.requestReview('acme/api', 2, 20), 'again')
    assert.equal(store.requestReview('acme/api', 1, 21), 'queued')
    const one = store.listJobs().find((j) => j.number === 1)
    assert.deepEqual([one?.state, one?.attempts], ['queued', 0])
    assert.equal(store.claimNext(22)?.number, 1)
    store.close()
  })

  it('requeueBudgetFailures puts back a budget failure only when the budget was raised or removed', async () => {
    const store = await openWatchStore(':memory:')
    const reasons = [
      'engine:budget:10',
      'engine:budget:10',
      'engine:budget:10.5',
      'engine:budget',
      'engine:other',
    ]
    reasons.forEach((reason, i) => {
      store.saveCheck(check({ number: i + 1, checkedAt: i + 1 }), job({ number: i + 1 }))
      store.releaseClaim(store.claimNext(10 + i)!.id, 20 + i, reason, 1)
    })
    assert.equal(
      store.requeueBudgetFailures(10, 40),
      1,
      'an equal budget: only the one with no number',
    )
    assert.equal(store.requeueBudgetFailures(5, 41), 0, 'a lowered budget')
    assert.equal(
      store.requeueBudgetFailures(10.5, 42),
      2,
      'raised above 10: both, not the 10.5 one',
    )
    assert.equal(store.requeueBudgetFailures(11, 43), 1, 'raised above 10.5')
    assert.equal(
      store.requeueBudgetFailures(null, 44),
      0,
      'removed: nothing left but a job of another kind',
    )
    assert.deepEqual(
      store.listJobs().map((j) => [j.number, j.state]),
      [
        [1, 'queued'],
        [2, 'queued'],
        [3, 'queued'],
        [4, 'queued'],
        [5, 'failed'],
      ],
    )
  })

  it('requeueDryReviews puts back the newest dry-done job of each pull request, and no other', async () => {
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2, 3, 4])
      store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    const dry = [1, 2, 3].map((n) => store.claimNext(10 + n)!)
    store.finish(dry[0]!.id, 'done', 20, 1, true) // dry done: put back
    store.finish(dry[1]!.id, 'done', 21, 1, false) // live done: stays
    store.releaseClaim(dry[2]!.id, 22, 'boom', 1) // failed: stays
    store.saveCheck(check({ number: 4, checkedAt: 5 }), job({ number: 4 }))
    store.finish(store.claimNext(30)!.id, 'done', 31, 1, true)
    assert.equal(store.requeueDryReviews(40), 2)
    assert.deepEqual(
      store.listJobs().map((j) => [j.number, j.state]),
      [
        [1, 'queued'],
        [2, 'done'],
        [3, 'failed'],
        [4, 'queued'],
      ],
    )
    assert.equal(store.requeueDryReviews(41), 0, 'nothing left to put back')
    store.close()
  })

  it('countUnannouncedFailures counts failed jobs whose only notices were dry', async () => {
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2, 3])
      store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    const notice = (jobId: number, number: number, dry: boolean) =>
      store.raiseNotification(
        failedNotification(
          { jobId, repo: 'acme/api', number, headSha: 'a'.repeat(40), title: 't' },
          'timeout',
          5,
          dry,
        ),
      )
    const ids = [1, 2, 3].map(() => store.claimNext(10)!.id)
    store.releaseClaim(ids[0]!, 11, 'x', 1) // failed, dry notice only
    notice(ids[0]!, 1, true)
    store.releaseClaim(ids[1]!, 12, 'x', 1) // failed, live notice
    notice(ids[1]!, 2, false)
    store.releaseClaim(ids[2]!, 13, 'x', 3) // not failed
    notice(ids[2]!, 3, true)
    assert.equal(store.countUnannouncedFailures(), 1)
    store.close()
  })

  it('requeueDryReviews leaves a dry-done job alone once a newer head has a job', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    store.finish(store.claimNext(10)!.id, 'done', 11, 1, true)
    store.saveCheck(
      check({ number: 1, checkedAt: 20 }),
      job({ number: 1, headSha: 'c'.repeat(40) }),
    )
    assert.equal(store.requeueDryReviews(30), 0)
    assert.deepEqual(
      store.listJobs().map((j) => [j.headSha.slice(0, 1), j.state]),
      [
        ['a', 'done'],
        ['c', 'queued'],
      ],
    )
    store.close()
  })

  it('asking again for a failed job clears its failure stamp, so it goes back among the jobs that never failed', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2, checkedAt: 2 }), job({ number: 2 }))
    const one = store.claimNext(10)!
    assert.equal(store.releaseClaim(one.id, 11, 'boom', 1), 'failed')
    assert.equal(store.requestReview('acme/api', 1, 20), 'queued')
    assert.equal(store.claimNext(21)?.number, 1, 'promoted and no longer stamped: first')
    store.close()
  })

  it("counts an attempt from a job's third give-back in a row only when the failed run used the seat", async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const attempts = (): number | undefined => store.listJobs()[0]?.attempts
    const giveBack = (at: number, seatSpent: boolean): string => {
      const claimed = store.claimNext(at)!
      return store.abandonClaim(claimed.id, at + 1, '2026-11-25', true, {
        maxAttempts: 3,
        reason: 'engine',
        seatSpent,
      })
    }
    for (const [at, expected] of [
      [10, 0],
      [20, 0],
      [30, 0],
      [40, 0],
    ] as const) {
      assert.equal(giveBack(at, false), 'requeued')
      assert.equal(attempts(), expected, 'a failure that charged nothing counts none, however many')
    }
    assert.equal(giveBack(50, true), 'requeued')
    assert.equal(attempts(), 1, 'the next one that used the seat counts')
    assert.equal(giveBack(60, true), 'requeued')
    assert.equal(giveBack(70, true), 'failed')
    assert.equal(attempts(), 3)
    store.close()
  })

  it("counts no attempt on a job's first or second give-back that used the seat while no review has worked", async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const limit = { maxAttempts: 3, reason: 'engine', seatSpent: true }
    const giveBack = (at: number): string =>
      store.abandonClaim(store.claimNext(at)!.id, at + 1, '2026-11-25', true, limit)
    giveBack(10)
    giveBack(20)
    assert.equal(store.listJobs()[0]?.attempts, 0)
    giveBack(30)
    assert.equal(store.listJobs()[0]?.attempts, 1)
    store.close()
  })

  it("counts an attempt from a job's second give-back when a review worked since its failure", async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const limit = { maxAttempts: 9, reason: 'engine' }
    const attempts = (): number | undefined => store.listJobs()[0]?.attempts
    const giveBack = (at: number): string => {
      const claimed = store.claimNext(at)!
      return store.abandonClaim(claimed.id, at + 1, '2026-11-25', true, limit)
    }
    giveBack(10)
    store.patchState({ lastReview: { at: 15, dry: false } })
    giveBack(20)
    assert.equal(attempts(), 1, 'a review that worked in between lets the second one count')
    giveBack(30)
    assert.equal(attempts(), 1, 'and the same success is not counted twice')
    const claimed = store.claimNext(50)!
    store.finish(claimed.id, 'done', 51)
    assert.equal(store.listJobs()[0]?.state, 'done')
    store.close()
  })

  it('counts no attempt and raises nothing when the stored last review is corrupt', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const limit = { maxAttempts: 3, reason: 'engine' }
    store.abandonClaim(store.claimNext(10)!.id, 11, '2026-11-25', true, limit)
    store.patchState({ lastReview: { at: 15, dry: false } })
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(`UPDATE kv SET value = 'garbage' WHERE key = 'lastReview'`)
    raw.close()
    const claimed = store.claimNext(20)!
    assert.equal(store.abandonClaim(claimed.id, 21, '2026-11-25', true, limit), 'requeued')
    assert.equal(store.listJobs()[0]?.attempts, 0)
    store.close()
  })

  it('ends a job failed on the give-back that reaches the limit, and a stop does not count', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const limit = { maxAttempts: 2, reason: 'engine' }
    const results: string[] = []
    for (let n = 0; n < 3; n++) {
      store.patchState({ lastReview: { at: 15 + n * 10, dry: false } })
      const claimed = store.claimNext(10 + n * 10)!
      results.push(store.abandonClaim(claimed.id, 11 + n * 10, '2026-11-25', true, limit))
    }
    assert.deepEqual(results, ['requeued', 'requeued', 'failed'])
    const only = store.listJobs()[0]
    assert.deepEqual([only?.state, only?.attempts, only?.failure], ['failed', 2, 'engine'])
    assert.equal(store.requestReview('acme/api', 1, 90), 'queued')
    const again = store.claimNext(91)!
    assert.equal(store.abandonClaim(again.id, 92, '2026-11-25', true, limit), 'requeued')
    assert.equal(store.listJobs()[0]?.attempts, 0, 'asking again cleared the give-back count')
    store.saveCheck(check({ number: 2, checkedAt: 2 }), job({ number: 2 }))
    const two = store.claimNext(100)!
    assert.equal(store.abandonClaim(two.id, 101, '2026-11-25', false, limit), 'requeued')
    assert.equal(store.listJobs().find((j) => j.number === 2)?.attempts, 0)
    store.close()
  })

  it('does not rotate a job that was only stopped or moved, and keeps asked-for jobs first', async () => {
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2, 3])
      store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    const first = store.claimNext(10)
    store.abandonClaim(first!.id, 11, '2026-11-25')
    assert.equal(store.claimNext(12)?.number, 1, 'a stop is not a failure: it keeps its place')
    const two = store.listJobs().find((j) => j.number === 2)
    store.claimNext(13)
    store.releaseClaim(two!.id, 14, 'boom', 3)
    store.saveCheck(check({ number: 4, checkedAt: 4 }), job({ number: 4, state: 'backlog' }))
    assert.equal(store.requestReview('acme/api', 4, 20), 'queued')
    assert.equal(store.claimNext(22)?.number, 4, 'an asked-for job goes before the rest')
    assert.equal(
      store.claimNext(23)?.number,
      3,
      'then the never-failed job before the one that failed',
    )
    store.close()
  })

  it('records on the job that a finished review was a dry run', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2 }), job({ number: 2 }))
    const a = store.claimNext(1)
    const b = store.claimNext(2)
    store.finish(a!.id, 'done', 3, 1, true)
    store.finish(b!.id, 'done', 3, 1)
    assert.deepEqual(
      store.listJobs().map((j) => [j.number, j.dry]),
      [
        [1, true],
        [2, false],
      ],
    )
    store.close()
  })

  it('finishes, requeues and releases interrupted jobs', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2 }), job({ number: 2 }))
    const a = store.claimNext(1)
    const b = store.claimNext(2)
    assert.ok(a && b)
    store.finish(a.id, 'done', 3)
    assert.equal(store.releaseClaim(b.id, 4, 'boom', 3), 'requeued')
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['done', 'queued'],
    )
    store.claimNext(5)
    assert.equal(store.releaseInterrupted(6), 1)
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['done', 'queued'],
    )
    store.finish(a.id, 'failed', 7) // only a job being reviewed can be finished
    assert.equal(store.listJobs()[0]?.state, 'done')
    store.close()
  })

  // How a review ended, three times running, and what its job is then.
  //
  // | ends of one job's review, in turn              | job    | reason        |
  // | ---------------------------------------------- | ------ | ------------- |
  // | gone                                           | queued | interrupted:1 |
  // | gone, gone                                     | queued | interrupted:2 |
  // | gone, gone, gone                               | failed | interrupted   |
  // | gone, gone, stopped by a planned stop, gone    | failed | interrupted   |
  // | gone, gone, failed with an error, gone         | queued | interrupted:1 |
  // | gone, gone, finished, asked again, gone        | queued | interrupted:1 |
  // | gone, gone, given back by the breaker, gone    | queued | interrupted:1 |
  // | gone, gone, gone in a dry run, stopped         | queued | interrupted:2 |
  it('gives a job up after three interrupted reviews in a row, which a planned stop neither counts nor ends', async () => {
    type End = 'gone' | 'dry' | 'stop' | 'back' | 'error' | 'finished'
    const cases: [End[], string, string | null][] = [
      [['gone'], 'queued', 'interrupted:1'],
      [['gone', 'gone'], 'queued', 'interrupted:2'],
      [['gone', 'gone', 'gone'], 'failed', 'interrupted'],
      [['gone', 'gone', 'stop', 'gone'], 'failed', 'interrupted'],
      [['gone', 'gone', 'error', 'gone'], 'queued', 'interrupted:1'],
      [['gone', 'gone', 'finished', 'gone'], 'queued', 'interrupted:1'],
      [['gone', 'gone', 'back', 'gone'], 'queued', 'interrupted:1'],
      [['gone', 'gone', 'dry', 'stop'], 'queued', 'interrupted:2'],
      [['dry', 'dry', 'dry'], 'queued', null],
    ]
    for (const [ends, state, failure] of cases) {
      const store = await openWatchStore(':memory:')
      store.saveCheck(check({ number: 1 }), job({ number: 1 }))
      const told: number[] = []
      let at = 0
      for (const end of ends) {
        const claimed = store.claimNext(++at)
        assert.ok(claimed, ends.join())
        if (end === 'gone')
          store.releaseInterrupted(++at, undefined, [], (given) => void told.push(given.id))
        else if (end === 'dry') store.releaseInterrupted(++at, undefined, [], undefined, false)
        else if (end === 'stop') store.abandonClaim(claimed.id, ++at, '2026-11-25')
        else if (end === 'back') store.abandonClaim(claimed.id, ++at, '2026-11-25', true)
        else if (end === 'error') store.releaseClaim(claimed.id, ++at, 'boom', 9)
        else {
          store.finish(claimed.id, 'done', ++at)
          assert.equal(store.listJobs()[0]?.failure, null)
          assert.equal(store.requestReview('acme/api', 1, ++at), 'again')
        }
      }
      const [only] = store.listJobs()
      assert.deepEqual([only?.state, only?.failure], [state, failure], ends.join())
      assert.equal(told.length, state === 'failed' ? 1 : 0, ends.join())
      if (state === 'failed') {
        assert.equal(store.claimNext(++at), undefined, 'nothing claims it again by itself')
        assert.equal(store.requestReview('acme/api', 1, ++at), 'queued')
        store.claimNext(++at)
        assert.equal(store.releaseInterrupted(at + 1), 1, 'asking again starts the count afresh')
      }
      store.close()
    }
  })

  // What a claimed review leaves on the day's count when it goes back.
  //
  // | sent back by   | the run cost something | the day's count |
  // | -------------- | ---------------------- | --------------- |
  // | a stop         | either                 | taken back      |
  // | the breaker    | no                     | taken back      |
  // | the breaker    | yes                    | stays           |
  it('keeps a review the breaker gives back on the day’s count when it used the seat', async () => {
    const limit = (seatSpent: boolean) => ({ maxAttempts: 3, reason: 'engine', seatSpent })
    for (const [rotate, spent, left] of [
      [false, true, 0],
      [true, false, 0],
      [true, true, 1],
    ] as const) {
      const store = await openWatchStore(':memory:')
      store.saveCheck(check({ number: 1 }), job({ number: 1 }))
      const claimed = store.claimNext(1)!
      store.addReviews('day', 1)
      store.abandonClaim(claimed.id, 2, 'day', rotate, limit(spent))
      assert.equal(store.reviewsOn('day'), left, `${rotate} ${spent}`)
      store.close()
    }
  })

  it('takes the interrupted reviews back off the day they were counted on when given the day', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2 }), job({ number: 2 }))
    store.saveCheck(check({ number: 3 }), job({ number: 3 }))
    store.claimNext(1_000)
    store.claimNext(2_000)
    store.addReviews('day-a', 2)
    store.addReviews('day-b', 3)
    const done = store.claimNext(3_000)
    assert.ok(done)
    store.finish(done.id, 'done', 3_100)
    store.addReviews('day-b', 1)
    const dayOf = (at: number): string => (at < 1_500 ? 'day-a' : 'day-b')
    assert.equal(store.releaseInterrupted(9_000, dayOf), 2)
    assert.deepEqual([store.reviewsOn('day-a'), store.reviewsOn('day-b')], [1, 3 + 1 - 1])
    store.claimNext(9_100)
    assert.equal(store.releaseInterrupted(9_200), 1, 'without a day nothing is taken back')
    assert.deepEqual([store.reviewsOn('day-a'), store.reviewsOn('day-b')], [1, 3])
    store.close()
  })

  it('never takes a day below 0 when the interrupted review was never counted', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.claimNext(1_000)
    store.releaseInterrupted(2_000, () => 'day-z')
    assert.equal(store.reviewsOn('day-z'), 0)
    store.close()
  })

  it('writes one history row for a dropped pull request the owner asked for, and nothing for one nobody asked for', async () => {
    const store = await openWatchStore(':memory:')
    // asked for: a job queued by the watcher (the owner was a requested reviewer), two heads of one pull request
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 1 }), job({ number: 1, headSha: 'c'.repeat(40) }))
    // not asked for: a re-review that follows a job nobody asked for
    store.saveCheck(check({ number: 2 }), job({ number: 2, rereview: true }))
    store.saveCheck(check({ number: 1, verdict: 'skipped', reason: 'not_open', checkedAt: 9 }))
    store.saveCheck(check({ number: 2, verdict: 'skipped', reason: 'draft', checkedAt: 10 }))
    assert.deepEqual(
      store.listEvents(10).map((e) => [e.kind, e.repo, e.number, e.detail, e.at]),
      [['dropped', 'acme/api', 1, 'Dropped: the pull request is closed or merged', 9]],
    )
    // a read that only failed drops nothing and says nothing
    store.saveCheck(check({ number: 3 }), job({ number: 3 }))
    store.saveCheck(check({ number: 3, verdict: 'skipped', reason: 'unreadable', checkedAt: 11 }))
    assert.equal(store.listEvents(10).length, 1)
    store.close()
  })

  it('writes the history row when a claimed job is retired as dropped, for an asked-for job only', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2 }), job({ number: 2, rereview: true }))
    for (let n = 0; n < 2; n++) {
      const claimed = store.claimNext(100 + n)
      assert.ok(claimed)
      store.retire(claimed.id, 'dropped', 'not_requested', 200 + n)
    }
    assert.deepEqual(
      store.listEvents(10).map((e) => [e.kind, e.number, e.detail]),
      [['dropped', 1, 'Dropped: your review is no longer requested']],
    )
    // a superseded job is not a drop
    store.saveCheck(check({ number: 4 }), job({ number: 4 }))
    const claimed = store.claimNext(300)
    assert.ok(claimed)
    store.retire(claimed.id, 'superseded', null, 301)
    assert.equal(store.listEvents(10).length, 1)
    store.close()
  })

  it('writes one history row when a job in the backlog that the owner asked for is dropped', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 7 }), job({ number: 7, state: 'backlog', source: 'search' }))
    assert.equal(store.listJobs(['backlog']).length, 1)
    store.saveCheck(check({ number: 7, verdict: 'skipped', reason: 'not_open', checkedAt: 20 }))
    assert.equal(store.listJobs(['backlog']).length, 0)
    assert.deepEqual(
      store.listEvents(10).map((e) => [e.kind, e.repo, e.number, e.at]),
      [['dropped', 'acme/api', 7, 20]],
    )
    store.close()
  })

  it('writes one history row for a pull request known under two names, under the name it has now', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 8, repo: 'acme/old' }), job({ number: 8, repo: 'acme/old' }))
    store.saveCheck(check({ number: 8 }), job({ number: 8, headSha: 'c'.repeat(40) }))
    store.saveCheck(
      check({ number: 8, verdict: 'skipped', reason: 'not_open', checkedAt: 30 }),
      undefined,
      'acme/old',
    )
    assert.equal(store.listJobs(['dropped']).length, 2, 'both names are dropped')
    assert.deepEqual(
      store.listEvents(10).map((e) => [e.kind, e.repo, e.number]),
      [['dropped', 'acme/api', 8]],
    )
    // the pull request known only under its old name is told under the name it has now
    store.saveCheck(check({ number: 9, repo: 'acme/old' }), job({ number: 9, repo: 'acme/old' }))
    store.saveCheck(
      check({ number: 9, verdict: 'skipped', reason: 'not_open', checkedAt: 31 }),
      undefined,
      'acme/old',
    )
    assert.deepEqual(
      store.listEvents(10).map((e) => [e.repo, e.number]),
      [
        ['acme/api', 8],
        ['acme/api', 9],
      ],
    )
    store.close()
  })

  it('rolls the drop back when its history row cannot be written, so the job still waits and the check is unchanged', async () => {
    const path = join(dir, 'rollback.db')
    const store = await openWatchStore(path)
    store.saveCheck(check({ number: 5 }), job({ number: 5 }))
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(
      `CREATE TRIGGER refuse_drop BEFORE INSERT ON events WHEN NEW.kind = 'dropped'
       BEGIN SELECT RAISE(ABORT, 'no room'); END`,
    )
    assert.throws(() =>
      store.saveCheck(check({ number: 5, verdict: 'skipped', reason: 'not_open', checkedAt: 40 })),
    )
    assert.deepEqual(
      store.listJobs().map((j) => [j.number, j.state]),
      [[5, 'queued']],
      'the job was not dropped',
    )
    assert.equal(store.listEvents(10).length, 0)
    raw.exec('DROP TRIGGER refuse_drop')
    raw.close()
    store.saveCheck(check({ number: 5, verdict: 'skipped', reason: 'not_open', checkedAt: 41 }))
    assert.equal(store.listEvents(10).length, 1, 'with room again the drop is written, once')
    store.close()
  })

  it('writes one history row when a waiting job and a claimed job of one pull request are both dropped', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 6 }), job({ number: 6 }))
    const claimed = store.claimNext(50)
    assert.ok(claimed)
    // a newer head waits while the older one is being reviewed
    store.saveCheck(check({ number: 6 }), job({ number: 6, headSha: 'c'.repeat(40) }))
    const saved = store.saveCheck(
      check({ number: 6, verdict: 'skipped', reason: 'not_open', checkedAt: 60 }),
    )
    assert.equal(saved.told, true)
    store.retire(claimed.id, 'dropped', 'not_open', 61, saved.told)
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['dropped', 'dropped'],
    )
    assert.equal(
      store.listEvents(10).filter((e) => e.kind === 'dropped').length,
      1,
      'one row for the pull request, not one for each path',
    )
    // asked for again and dropped again, it is told again
    store.saveCheck(check({ number: 6 }), job({ number: 6, headSha: 'd'.repeat(40) }))
    store.saveCheck(check({ number: 6, verdict: 'skipped', reason: 'not_open', checkedAt: 80 }))
    assert.equal(store.listEvents(10).filter((e) => e.kind === 'dropped').length, 2)
    store.close()
  })

  describe('each separate drop is told', () => {
    const drops = (store: Awaited<ReturnType<typeof openWatchStore>>): [number, string][] =>
      store
        .listEvents(50)
        .filter((e) => e.kind === 'dropped')
        .map((e) => [e.at, e.detail])

    it('a backlog pull request closed, reopened and closed again is told twice', async () => {
      const store = await openWatchStore(':memory:')
      store.saveCheck(check({ number: 7 }), job({ number: 7, state: 'backlog', source: 'search' }))
      store.saveCheck(check({ number: 7, verdict: 'skipped', reason: 'not_open', checkedAt: 20 }))
      // reopened: the watcher finds it again and the same head waits in the backlog again
      store.saveCheck(
        check({ number: 7, checkedAt: 30 }),
        job({ number: 7, state: 'backlog', source: 'search' }),
      )
      assert.equal(store.listJobs(['backlog']).length, 1, 'the reopened pull request waits again')
      store.saveCheck(check({ number: 7, verdict: 'skipped', reason: 'not_open', checkedAt: 40 }))
      assert.equal(drops(store).length, 2, JSON.stringify(drops(store)))
      store.close()
    })

    it('two drops on different heads with different reasons are both told', async () => {
      const store = await openWatchStore(':memory:')
      store.saveCheck(check({ number: 3 }), job({ number: 3 }))
      store.saveCheck(
        check({ number: 3, verdict: 'skipped', reason: 'not_requested', checkedAt: 20 }),
      )
      // asked for again on a new head, then closed
      store.saveCheck(
        check({ number: 3, checkedAt: 30 }),
        job({ number: 3, headSha: 'c'.repeat(40) }),
      )
      assert.equal(store.listJobs(['queued']).length, 1)
      store.saveCheck(check({ number: 3, verdict: 'skipped', reason: 'not_open', checkedAt: 40 }))
      assert.deepEqual(
        drops(store)
          .map(([, d]) => d)
          .sort(),
        [
          'Dropped: the pull request is closed or merged',
          'Dropped: your review is no longer requested',
        ],
      )
      store.close()
    })

    it('a claimed job retired as dropped after an earlier, separate drop is told', async () => {
      const store = await openWatchStore(':memory:')
      store.saveCheck(check({ number: 4 }), job({ number: 4 }))
      store.saveCheck(
        check({ number: 4, verdict: 'skipped', reason: 'not_requested', checkedAt: 20 }),
      )
      store.saveCheck(
        check({ number: 4, checkedAt: 30 }),
        job({ number: 4, headSha: 'c'.repeat(40) }),
      )
      const claimed = store.claimNext(35)
      assert.ok(claimed)
      store.retire(claimed.id, 'dropped', 'not_open', 40)
      assert.equal(drops(store).length, 2, JSON.stringify(drops(store)))
      store.close()
    })
  })

  it('drops the waiting jobs of a pull request a skip refused, under both names, and keeps one being reviewed', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1, repo: 'acme/old' }))
    store.saveCheck(
      check({ number: 1 }),
      job({ number: 1, headSha: 'c'.repeat(40), state: 'backlog' }),
    )
    store.saveCheck(check({ number: 2 }), job({ number: 2 }))
    const reviewing = store.claimNext(1)
    assert.equal(reviewing?.repo, 'acme/old')
    const refused = store.saveCheck(
      check({ number: 1, verdict: 'skipped', reason: 'skip_label', checkedAt: 9 }),
      undefined,
      'acme/old',
    )
    assert.equal(refused.dropped, 1)
    assert.deepEqual(
      store.listJobs().map((j) => `${j.repo}#${j.number} ${j.state} ${j.failure}`),
      ['acme/old#1 reviewing null', 'acme/api#1 dropped skip_label', 'acme/api#2 queued null'],
    )
    // A read that only failed says nothing about whether it should be reviewed.
    const unread = store.saveCheck(check({ number: 2, verdict: 'skipped', reason: 'unreadable' }))
    assert.equal(unread.dropped, 0)
    assert.equal(store.listJobs()[2]?.state, 'queued')
    // The refusal lifted: the dropped head is waiting again rather than a duplicate.
    assert.deepEqual(
      store.saveCheck(check({ number: 1 }), job({ number: 1, headSha: 'c'.repeat(40) })),
      {
        job: 'inserted',
        dropped: 0,
        told: false,
      },
    )
    store.close()
  })

  it('sends a queued job to the back without counting an attempt', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2 }), job({ number: 2 }))
    const first = store.listJobs()[0]
    assert.ok(first)
    store.sendBack(first.id, 5)
    assert.equal(store.listJobs()[0]?.attempts, 0)
    assert.equal(store.claimNext(6)?.number, 2)
    store.close()
  })

  it('requeues a job without counting an attempt, and retires one as superseded or dropped', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2 }), job({ number: 2 }))
    const a = store.claimNext(1)
    assert.ok(a)
    store.requeue(a.id, 2)
    assert.equal(store.listJobs()[0]?.state, 'queued')
    assert.equal(store.listJobs()[0]?.attempts, 0)
    const again = store.claimNext(3)
    const next = store.claimNext(4)
    assert.ok(again && next)
    assert.deepEqual([again.number, next.number], [2, 1], 'the requeued job goes behind the other')
    store.retire(again.id, 'superseded', null, 5)
    store.retire(next.id, 'dropped', 'not_open', 5)
    assert.deepEqual(
      store.listJobs().map((j) => `${j.state} ${j.failure}`),
      ['dropped not_open', 'superseded null'],
    )
    store.close()
  })

  it('gives a job up as failed, with the reason, after its third failed claim', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(), job())
    const outcomes: string[] = []
    for (let n = 1; n <= 3; n++) {
      const claimed = store.claimNext(n)
      assert.ok(claimed)
      outcomes.push(store.releaseClaim(claimed.id, n, 'GitHub refused (403)', 3))
    }
    assert.deepEqual(outcomes, ['requeued', 'requeued', 'failed'])
    const only = store.listJobs()[0]
    assert.equal(only?.state, 'failed')
    assert.equal(only?.failure, 'GitHub refused (403)')
    assert.equal(only?.attempts, 3)
    assert.equal(store.claimNext(9), undefined)
    store.close()
  })

  it('promotes a backlog entry to the queue when the owner asks for it', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(), job({ state: 'backlog' }))
    assert.equal(store.promoteBacklog('acme/api', 9, 5), false)
    assert.equal(store.promoteBacklog('acme/api', 1, 5), true)
    assert.equal(store.promoteBacklog('acme/api', 1, 6), false)
    assert.deepEqual(store.listJobs(['queued']).length, 1)
    store.close()
  })

  it('rolls a failed save back whole: no check without its job', async () => {
    const store = await openWatchStore(':memory:')
    assert.throws(() => store.saveCheck(check(), job({ via: 'nobody' as never })))
    assert.equal(store.getCheck('acme/api', 1), undefined)
    store.close()
  })
})

const pending = (over: Partial<PendingInput> = {}): PendingInput => ({
  repo: 'acme/api',
  number: 1,
  source: 'search',
  listed: true,
  requestAt: null,
  eventAt: null,
  seenUpdatedAt: null,
  ...over,
})

describe('pending checks', () => {
  it('lists what was found, oldest first, and a decision takes it off the list', async () => {
    const store = await openWatchStore(':memory:')
    store.recordPending([pending({ number: 1 }), pending({ number: 2, listed: false })], 10)
    assert.deepEqual(
      store.listPending(10).map((p) => `${p.number} ${p.source} ${p.listed}`),
      ['1 search true', '2 search false'],
    )
    assert.equal(store.countPending(), 2)
    store.saveCheck(check({ baseline: false, checkedAt: 50 }))
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'accepted')
    assert.deepEqual(
      store.listPending(10).map((p) => p.number),
      [2],
    )
    assert.equal(store.countPending(), 1)
    store.close()
  })

  it('limits the pending list', async () => {
    const store = await openWatchStore(':memory:')
    store.recordPending(
      [1, 2, 3].map((number) => pending({ number })),
      10,
    )
    assert.equal(store.listPending(2).length, 2)
    store.close()
  })

  it('writes the cursor and the pending rows together: a failure writes neither', async () => {
    const store = await openWatchStore(':memory:')
    const bad = pending({ number: 2, source: 'nobody' as never })
    assert.throws(() => store.recordPending([pending(), bad], 10, { notificationsSince: 'x' }))
    assert.equal(store.countPending(), 0)
    assert.equal(store.getState().notificationsSince, null)
    store.recordPending([pending()], 10, { notificationsSince: 'y' })
    assert.equal(store.countPending(), 1)
    assert.equal(store.getState().notificationsSince, 'y')
    store.close()
  })

  it('re-opens a decided pull request for a newer notification, not for one it already saw', async () => {
    const store = await openWatchStore(':memory:')
    const at = '2026-11-25T10:00:00.000Z'
    store.recordPending([pending({ source: 'notification', eventAt: at, requestAt: at })], 10)
    store.saveCheck(check({ checkedAt: 20 }))
    store.recordPending([pending({ source: 'notification', eventAt: at, requestAt: at })], 30)
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'accepted')
    const later = '2026-11-25T10:05:00.000Z'
    store.recordPending([pending({ source: 'notification', eventAt: later, requestAt: null })], 40)
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')
    // The earlier request time is kept when the new event does not date one.
    assert.equal(store.listPending(1)[0]?.requestAt, at)
    store.close()
  })

  it('counts failed reads of a pending pull request, keeps the count while pending, and restarts it on re-opening', async () => {
    const store = await openWatchStore(':memory:')
    store.recordPending([pending()], 10)
    assert.equal(store.noteReadFailure('acme/api', 1), 1)
    store.recordPending([pending()], 11)
    assert.equal(store.noteReadFailure('acme/api', 1), 2)
    store.saveCheck(check({ verdict: 'skipped', reason: 'unreadable', checkedAt: 20 }))
    assert.equal(store.noteReadFailure('acme/api', 1), 0)
    store.recordPending([pending({ seenUpdatedAt: '2026-11-25T11:00:00Z' })], 30)
    assert.equal(store.noteReadFailure('acme/api', 1), 1)
    store.close()
  })

  it('keeps the baseline flag once set and re-opens a decided hit the search found changed', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ baseline: true, checkedAt: 20 }))
    store.recordPending([pending({ listed: false, seenUpdatedAt: 'new' })], 30)
    assert.equal(store.getCheck('acme/api', 1)?.baseline, true)
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')
    store.close()
  })
})

describe('holding a job for a usage limit', () => {
  it('stores the pause, requeues the job and takes the review back, together', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(), job())
    const claimed = store.claimNext(200)
    assert.ok(claimed)
    store.addReviews('2026-11-25', 1)
    const pause = {
      until: 900,
      hits: 1,
      relimits: 0,
      cleared: false,
      failedChecks: 0,
      at: 200,
      scope: 'session',
      source: 'backoff' as const,
      resetText: null,
    }
    store.holdForUsageLimit(claimed.id, pause, 300, '2026-11-25')
    assert.deepEqual(store.getState().usageLimit, pause)
    const after = store.listJobs().find((j) => j.id === claimed.id)
    assert.equal(after?.state, 'queued')
    assert.equal(after?.attempts, 0)
    assert.equal(store.reviewsOn('2026-11-25'), 0)
    store.close()
  })
})

describe('the daily review count', () => {
  it('counts per day, never below zero, and keeps its days apart', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.reviewsOn('2026-11-25'), 0)
    assert.equal(store.addReviews('2026-11-25', 1), 1)
    assert.equal(store.addReviews('2026-11-25', 1), 2)
    assert.equal(store.addReviews('2026-11-26', 1), 1)
    assert.equal(store.addReviews('2026-11-25', -1), 1)
    assert.equal(store.addReviews('2026-11-25', -5), 0)
    assert.equal(store.addReviews('2026-11-27', -1), 0) // taking one back from a day never counted
    assert.equal(store.reviewsOn('2026-11-25'), 0)
    assert.equal(store.reviewsOn('2026-11-26'), 1)
    store.close()
  })

  it('keeps its counts across a restart, and the usage pause with them', async () => {
    const path = join(dir, 'days.db')
    const first = await openWatchStore(path)
    first.addReviews('2026-11-25', 3)
    first.patchState({
      usageLimit: {
        until: 9,
        hits: 2,
        relimits: 0,
        cleared: false,
        failedChecks: 0,
        at: 5,
        scope: 'weekly',
        source: 'reset',
        resetText: 'resets Mon 12:00am',
      },
    })
    first.close()
    const second = await openWatchStore(path)
    assert.equal(second.reviewsOn('2026-11-25'), 3)
    assert.deepEqual(second.getState().usageLimit, {
      until: 9,
      hits: 2,
      relimits: 0,
      cleared: false,
      failedChecks: 0,
      at: 5,
      scope: 'weekly',
      source: 'reset',
      resetText: 'resets Mon 12:00am',
    })
    second.patchState({ usageLimit: null })
    assert.equal(second.getState().usageLimit, null)
    second.close()
  })
})

describe('asking for a review, the history and the pause switch', () => {
  const HEAD2 = 'c'.repeat(40)
  const accepted = (n = 1): StoredCheck => check({ number: n })
  const claim = (store: Awaited<ReturnType<typeof openWatchStore>>) => {
    const claimed = store.claimNext(200)
    assert.ok(claimed)
    return claimed
  }

  it('queues a backlog job and keeps it asked-for when its head moves before it is claimed', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ baseline: true }), job({ state: 'backlog' }))
    assert.equal(store.requestReview('acme/api', 1, 150), 'queued')
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['queued'],
    )
    // The pull request moves on: the watcher finds the new head and would normally file it as backlog again.
    store.saveCheck(check({ checkedAt: 300 }), job({ headSha: HEAD2, state: 'backlog' }))
    assert.deepEqual(
      store.listJobs().map((j) => `${j.headSha.slice(0, 1)} ${j.state}`),
      ['a superseded', 'c queued'],
    )
    store.close()
  })

  it('keeps it asked-for when the head moves after the claim found it stale', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ baseline: true }), job({ state: 'backlog' }))
    store.requestReview('acme/api', 1, 150)
    const claimed = claim(store)
    store.retire(claimed.id, 'superseded', null, 250) // the claim saw a newer head
    store.saveCheck(check({ checkedAt: 300 }), job({ headSha: HEAD2, state: 'backlog' }))
    assert.deepEqual(
      store.listJobs().map((j) => `${j.headSha.slice(0, 1)} ${j.state}`),
      ['a superseded', 'c queued'],
    )
    store.close()
  })

  it('does not carry a request over once that job has been reviewed, nor onto a plain backlog job', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ baseline: true }), job({ state: 'backlog' }))
    store.requestReview('acme/api', 1, 150)
    store.finish(claim(store).id, 'done', 250, 2)
    store.saveCheck(check({ checkedAt: 300 }), job({ headSha: HEAD2, state: 'backlog' }))
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['done', 'backlog'],
    )
    store.close()
  })

  it('re-queues a failed or dropped job with its attempts reset and its reason cleared', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(accepted(), job())
    const first = claim(store)
    store.releaseClaim(first.id, 210, 'engine:timeout', 1)
    assert.equal(store.listJobs()[0]?.state, 'failed')
    assert.equal(store.listJobs()[0]?.attempts, 1)
    assert.equal(store.requestReview('acme/api', 1, 220), 'queued')
    const again = store.listJobs()[0]
    assert.deepEqual([again?.state, again?.attempts, again?.failure], ['queued', 0, null])

    store.saveCheck(accepted(2), job({ number: 2 }))
    store.saveCheck(check({ number: 2, verdict: 'skipped', reason: 'draft' }))
    assert.equal(store.listJobs().find((j) => j.number === 2)?.state, 'dropped')
    assert.equal(store.requestReview('acme/api', 2, 230), 'queued')
    store.close()
  })

  it('resets the attempts of a dropped job that is revived by the watcher', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(accepted(), job())
    claim(store)
    store.releaseClaim(1, 210, 'engine:timeout', 3) // one attempt counted, back to queued
    store.retire(claim(store).id, 'dropped', 'draft', 220)
    assert.equal(store.listJobs()[0]?.attempts, 1)
    store.saveCheck(accepted(), job()) // the refusal is lifted: the same head is accepted again
    assert.deepEqual(
      store.listJobs().map((j) => [j.state, j.attempts, j.failure]),
      [['queued', 0, null]],
    )
    store.close()
  })

  it('moves a queued job up, and changes nothing for a running or finished job or one it has never seen', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.requestReview('acme/api', 1, 150), 'none')
    store.saveCheck(accepted(), job())
    assert.equal(store.requestReview('acme/api', 1, 150), 'moved-up')
    const claimed = claim(store)
    assert.equal(store.requestReview('acme/api', 1, 160), 'reviewing')
    store.finish(claimed.id, 'done', 170, 0)
    assert.equal(store.requestReview('acme/api', 1, 180), 'again')
    assert.equal(store.listJobs()[0]?.updatedAt, 180)
    store.close()
  })

  it('asking again for a job done live queues the same job: asked-for, attempts 0, claimed ahead of unasked ones, the same head', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    store.saveCheck(check({ number: 2, checkedAt: 2 }), job({ number: 2 }))
    store.finish(store.claimNext(10)!.id, 'done', 11, 1, false)
    const done = store.listJobs().find((j) => j.number === 1)!
    assert.equal(store.requestReview('acme/api', 1, 20), 'again')
    const again = store.listJobs().find((j) => j.number === 1)!
    assert.deepEqual(
      [again.id, again.headSha, again.state, again.promoted, again.attempts, again.lastFailedAt],
      [done.id, done.headSha, 'queued', true, 0, null],
    )
    assert.equal(store.listJobs().length, 2, 'no second job for the head')
    assert.equal(store.claimNext(21)?.number, 1, 'asked for: ahead of the job nobody asked for')
    assert.equal(store.requestReview('acme/api', 1, 22), 'reviewing')
    store.close()
  })

  it('refuses a head that is approved or may have an approval live; a held-back approval does not block it', async () => {
    type Hold = 'holdsApproval' | 'unconfirmedApproval'
    const outcome =
      (kind: 'approved' | 'posted' | 'needs_you', hold?: Hold) =>
      (postedHead: string): NewOutcome => ({
        kind,
        reviewId: 9,
        postedHead,
        repositoryId: 'R_1',
        ...(hold === undefined ? {} : { [hold]: true as const }),
      })
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2, 3, 4, 5, 6]) {
      store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    }
    const finishWith = (
      at: number,
      make: ((head: string) => NewOutcome) | undefined,
      log = false,
    ): QueuedJob => {
      const claimed = store.claimNext(at)!
      if (log) store.logApproval('acme/api', claimed.number, claimed.headSha, at + 1)
      store.finish(claimed.id, 'done', at + 2, 0, false, undefined, make?.(claimed.headSha))
      return claimed
    }
    finishWith(10, outcome('approved'))
    finishWith(20, outcome('posted', 'holdsApproval'))
    finishWith(30, undefined, true)
    finishWith(40, outcome('needs_you', 'unconfirmedApproval'))
    const fifth = finishWith(50, outcome('needs_you', 'unconfirmedApproval'))
    store.settleApprovalHold(fifth.id, 60)
    finishWith(70, outcome('needs_you'))
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6].map((n) => store.requestReview('acme/api', n, 100, asked('gone'))),
      ['done', 'again', 'approval-may-be-live', 'approval-may-be-live', 'again', 'again'],
    )
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['done', 'queued', 'done', 'done', 'queued', 'queued'],
    )
    // the requeue settled the held hold of the job it queued again; the unconfirmed one it refused stays open
    assert.deepEqual(
      store.listApprovalHolds(null, Number.MAX_SAFE_INTEGER).map((h) => [h.jobId, h.kind]),
      [[4, 'unconfirmed']],
    )
    assert.equal(store.hasLiveApprovalHold('acme/api', 2), false)
    assert.equal(store.hasLiveApprovalHold('acme/api', 4), true)
    store.close()
  })

  it('asking again over a held hold settles it, so the hold pass can no longer approve the head on the earlier review', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const claimed = store.claimNext(10)!
    store.finish(claimed.id, 'done', 11, 0, false, undefined, {
      kind: 'posted',
      reviewId: 9,
      postedHead: claimed.headSha,
      repositoryId: 'R_1',
      holdsApproval: true,
    })
    assert.equal(store.listApprovalHolds(null, Number.MAX_SAFE_INTEGER).length, 1)
    assert.equal(store.requestReview('acme/api', 1, 20), 'again')
    assert.deepEqual(store.listApprovalHolds(null, Number.MAX_SAFE_INTEGER), [])
    assert.equal(store.hasLiveApprovalHold('acme/api', 1), false)
    store.close()
  })

  it('lets the ask through once GitHub says the draft is gone, refuses with draft-unknown when it could not be asked, and never changes the job when it refuses', async () => {
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2, 3])
      store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    for (const [at, kind] of [
      [10, 'draft'],
      [20, 'draft'],
      [30, 'needs_you'],
    ] as const) {
      const claimed = store.claimNext(at)!
      store.finish(claimed.id, 'done', at + 1, 0, false, undefined, {
        kind,
        reviewId: 9,
        postedHead: claimed.headSha,
        repositoryId: 'R_1',
      })
    }
    assert.equal(store.doneHeadToCheck('acme/api', 1), 'a'.repeat(40))
    assert.equal(
      store.doneHeadToCheck('acme/api', 3),
      'a'.repeat(40),
      'a needs_you outcome that kept a review id',
    )
    assert.equal(store.requestReview('acme/api', 1, 100, asked('unknown')), 'draft-unknown')
    assert.equal(store.requestReview('acme/api', 3, 100, asked('unknown')), 'draft-unknown')
    assert.equal(store.requestReview('acme/api', 3, 100), 'draft-pending')
    assert.deepEqual(
      store.listJobs().map((j) => [j.state, j.asked, j.updatedAt]),
      [
        ['done', 0, 11],
        ['done', 0, 21],
        ['done', 0, 31],
      ],
    )
    assert.equal(store.requestReview('acme/api', 1, 100, asked('gone')), 'again')
    assert.equal(store.requestReview('acme/api', 3, 100, asked('gone')), 'again')
    assert.deepEqual(
      store.listJobs().map((j) => [j.state, j.asked]),
      [
        ['queued', 1],
        ['done', 0],
        ['queued', 1],
      ],
    )
    store.close()
  })

  it('names the head to ask GitHub about for any finished live job that is not approved, and for no dry run, approval or job that is not done', async () => {
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2, 3, 4])
      store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    const first = store.claimNext(10)!
    store.finish(first.id, 'done', 11, 0, false, undefined, {
      kind: 'needs_you',
      reviewId: null,
      postedHead: first.headSha,
      repositoryId: 'R_1',
    })
    const second = store.claimNext(20)!
    store.finish(second.id, 'done', 21, 0, true)
    const third = store.claimNext(30)!
    store.finish(third.id, 'done', 31, 0, false, undefined, {
      kind: 'approved',
      reviewId: 9,
      postedHead: third.headSha,
      repositoryId: 'R_1',
    })
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((n) => store.doneHeadToCheck('acme/api', n)),
      ['a'.repeat(40), null, null, null, null],
    )
    store.close()
  })

  it('a PRowlet draft GitHub reports pending refuses whatever the outcome says, and an answer about another head is not used', async () => {
    const store = await openWatchStore(':memory:')
    for (const n of [1, 2]) store.saveCheck(check({ number: n, checkedAt: n }), job({ number: n }))
    for (const at of [10, 20]) {
      const claimed = store.claimNext(at)!
      store.finish(claimed.id, 'done', at + 1, 0, false, undefined, {
        kind: 'needs_you',
        reviewId: null,
        postedHead: claimed.headSha,
        repositoryId: 'R_1',
      })
    }
    assert.equal(store.requestReview('acme/api', 1, 100, asked('pending')), 'draft-pending')
    assert.equal(
      store.requestReview('acme/api', 2, 100, { head: 'b'.repeat(40), answer: 'gone' }),
      'draft-unknown',
    )
    assert.deepEqual(
      store.listJobs().map((j) => [j.state, j.asked]),
      [
        ['done', 0],
        ['done', 0],
      ],
    )
    assert.equal(store.requestReview('acme/api', 2, 100, asked('gone')), 'again')
    store.close()
  })

  it('a pending review kept with an approval that may be live answers approval-may-be-live, not draft-pending', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const claimed = store.claimNext(10)!
    store.finish(claimed.id, 'done', 11, 0, false, undefined, {
      kind: 'needs_you',
      reviewId: 9,
      postedHead: claimed.headSha,
      repositoryId: 'R_1',
      unconfirmedApproval: true,
    })
    assert.equal(store.requestReview('acme/api', 1, 20), 'approval-may-be-live')
    assert.equal(store.requestReview('acme/api', 1, 20, asked('gone')), 'approval-may-be-live')
    store.close()
  })

  it('asking again settles a held hold, while an unconfirmed hold on an earlier head of the pull request stays open', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1, headSha: 'a'.repeat(40) }))
    const earlier = store.claimNext(10)!
    store.finish(earlier.id, 'done', 11, 0, false, undefined, {
      kind: 'needs_you',
      reviewId: null,
      postedHead: earlier.headSha,
      repositoryId: 'R_1',
      unconfirmedApproval: true,
    })
    store.saveCheck(
      check({ number: 1, checkedAt: 20 }),
      job({ number: 1, headSha: 'b'.repeat(40) }),
    )
    const newest = store.claimNext(30)!
    store.finish(newest.id, 'done', 31, 0, false, undefined, {
      kind: 'posted',
      reviewId: 9,
      postedHead: newest.headSha,
      repositoryId: 'R_1',
      holdsApproval: true,
    })
    // the ask acts on the newest job: its own hold is settled, the earlier head's unconfirmed hold is not its to settle
    assert.equal(store.requestReview('acme/api', 1, 40), 'again')
    assert.deepEqual(
      store.listApprovalHolds(null, Number.MAX_SAFE_INTEGER).map((h) => [h.jobId, h.kind]),
      [[earlier.id, 'unconfirmed']],
    )
    store.close()
  })

  it('counts an ask once when its job was superseded and the ask carried to the new head', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1, headSha: 'a'.repeat(40) }))
    store.finish(store.claimNext(10)!.id, 'done', 11, 0, false)
    assert.equal(store.requestReview('acme/api', 1, 20), 'again')
    store.saveCheck(
      check({ number: 1, checkedAt: 30 }),
      job({ number: 1, headSha: 'b'.repeat(40), rereview: true, asked: 1 }),
    )
    assert.deepEqual(
      store.listJobs().map((j) => [j.headSha[0], j.state, j.asked]),
      [
        ['a', 'superseded', 1],
        ['b', 'queued', 1],
      ],
    )
    assert.deepEqual(store.listAskedAgain(), [{ repo: 'acme/api', number: 1, count: 1 }])
    // the watcher clears the old job's ask once it is carried: it shows in neither status row again
    store.clearAsk(store.listJobs()[0]!.id)
    assert.deepEqual(store.listRereviews(), [])
    assert.deepEqual(store.listAskedAgain(), [{ repo: 'acme/api', number: 1, count: 1 }])
    store.close()
  })

  it('refuses to ask again while a PRowlet draft is pending at the head, and changes nothing', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    const claimed = store.claimNext(10)!
    store.finish(claimed.id, 'done', 11, 0, false, undefined, {
      kind: 'draft',
      reviewId: 9,
      postedHead: claimed.headSha,
      repositoryId: 'R_1',
    })
    assert.equal(store.requestReview('acme/api', 1, 20), 'draft-pending')
    const [after] = store.listJobs()
    assert.deepEqual(
      [after?.state, after?.asked, after?.rereview, after?.updatedAt],
      ['done', 0, false, 11],
    )
    store.close()
  })

  it('an ask carried to a head that has not run makes its job asked-for and past the requested-reviewer gate', async () => {
    const store = await openWatchStore(':memory:')
    const asked = (head: string, state: 'queued' | 'backlog' = 'queued') =>
      job({ number: 1, headSha: head.repeat(40), state, rereview: true, asked: 1 })
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1, headSha: 'a'.repeat(40) }))
    // no job for the new head yet: one is made
    assert.deepEqual(store.saveCheck(check({ number: 1, checkedAt: 2 }), asked('b')), {
      job: 'inserted',
      dropped: 0,
      told: false,
    })
    // a job of the new head that is waiting takes the ask
    store.saveCheck(
      check({ number: 2, checkedAt: 3 }),
      job({ number: 2, headSha: 'c'.repeat(40), state: 'backlog' }),
    )
    store.saveCheck(check({ number: 2, checkedAt: 4 }), { ...asked('c'), number: 2 })
    assert.deepEqual(
      store
        .listJobs()
        .map((j) => [j.number, j.headSha[0], j.state, j.promoted, j.rereview, j.asked]),
      [
        [1, 'a', 'superseded', false, false, 0],
        [1, 'b', 'queued', true, true, 1],
        [2, 'c', 'queued', true, true, 1],
      ],
    )
    // a job that already ran is left as it is
    const ran = store.claimNext(10)!
    store.finish(ran.id, 'done', 11, 0, false)
    assert.deepEqual(store.saveCheck(check({ number: 1, checkedAt: 12 }), asked('b')), {
      job: 'duplicate',
      dropped: 0,
      told: false,
    })
    assert.deepEqual(store.listAskedAgain(), [
      { repo: 'acme/api', number: 1, count: 1 },
      { repo: 'acme/api', number: 2, count: 1 },
    ])
    assert.deepEqual(store.listRereviews(), [])
    store.close()
  })

  it('asking again passes the requested-reviewer gate like a head-move re-review and counts the ask', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1 }), job({ number: 1 }))
    store.finish(store.claimNext(10)!.id, 'done', 11, 0, false)
    assert.deepEqual(
      store.listJobs().map((j) => [j.rereview, j.asked]),
      [[false, 0]],
    )
    assert.equal(store.requestReview('acme/api', 1, 20), 'again')
    store.finish(store.claimNext(21)!.id, 'done', 22, 0, false)
    assert.equal(store.requestReview('acme/api', 1, 30), 'again')
    assert.deepEqual(
      store.listJobs().map((j) => [j.rereview, j.asked]),
      [[true, 2]],
    )
    store.close()
  })

  it('moves a queued job that failed before ahead of the never-failed ones, attempts untouched', async () => {
    const failedFirst = async () => {
      const s = await openWatchStore(':memory:')
      s.saveCheck(check({ number: 1 }), job({ number: 1 }))
      s.saveCheck(check({ number: 2 }), job({ number: 2 }))
      s.saveCheck(check({ number: 3 }), job({ number: 3 }))
      const first = claim(s)
      s.releaseClaim(first.id, 10, 'engine:timeout', 3) // attempt 1, stamped as failed, back in the queue
      return s
    }
    const control = await failedFirst()
    assert.equal(control.claimNext(40)?.number, 2) // without the ask it waits behind the never-failed ones
    control.close()
    const store = await failedFirst()
    assert.equal(store.listJobs().find((j) => j.number === 1)?.attempts, 1)
    assert.equal(store.requestReview('acme/api', 1, 20), 'moved-up')
    assert.equal(store.requestReview('acme/api', 1, 30), 'moved-up') // a second ask changes nothing more
    const moved = store.listJobs().find((j) => j.number === 1)
    assert.deepEqual([moved?.state, moved?.attempts, moved?.updatedAt], ['queued', 1, 30])
    assert.equal(store.claimNext(40)?.number, 1)
    assert.equal(store.claimNext(41)?.number, 2)
    store.close()
  })

  it('moves a never-failed queued job ahead of older ones nobody asked for, not ahead of an asked-for one filed earlier', async () => {
    const store = await openWatchStore(':memory:')
    const filed: [number, number][] = [
      [1, 100],
      [2, 110],
      [3, 120],
      [4, 90], // filed last by id, but the oldest
    ]
    for (const [number, checkedAt] of filed)
      store.saveCheck(check({ number, checkedAt }), job({ number }))
    // asked in the order 4, 3, 2: neither the asking order, its reverse nor the id order gives 4, 2, 3
    assert.equal(store.requestReview('acme/api', 4, 200), 'moved-up')
    assert.equal(store.requestReview('acme/api', 3, 205), 'moved-up')
    assert.equal(store.requestReview('acme/api', 2, 210), 'moved-up')
    assert.deepEqual(
      [220, 221, 222, 223].map((at) => store.claimNext(at)?.number),
      [4, 2, 3, 1],
    )
    store.close()
  })

  it('a re-ask on a queued job starts its give-back count again, so the next give-back counts no attempt', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1 }))
    const limit = { maxAttempts: 3, reason: 'engine' }
    store.abandonClaim(store.claimNext(110)!.id, 111, '2026-11-25', true, limit)
    store.patchState({ lastReview: { at: 115, dry: false } }) // without the ask, the next give-back would count one
    assert.equal(store.requestReview('acme/api', 1, 120), 'moved-up')
    assert.equal(
      store.abandonClaim(store.claimNext(130)!.id, 131, '2026-11-25', true, limit),
      'requeued',
    )
    assert.equal(store.listJobs()[0]?.attempts, 0)
    store.close()
  })

  it('acts on the pull request’s current head, never on a superseded one', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ baseline: true }), job({ state: 'backlog' }))
    store.saveCheck(check({ checkedAt: 300 }), job({ headSha: HEAD2, state: 'backlog' }))
    assert.equal(store.requestReview('acme/api', 1, 310), 'queued')
    assert.deepEqual(
      store.listJobs().map((j) => `${j.headSha.slice(0, 1)} ${j.state}`),
      ['a superseded', 'c queued'],
    )
    store.close()
  })

  it('stores the findings count with a finished review', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(accepted(), job())
    store.finish(claim(store).id, 'done', 300, 3)
    assert.equal(store.listJobs()[0]?.findings, 3)
    store.close()
  })

  it('puts an abandoned review back without an attempt and takes it off the day’s count', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(accepted(), job())
    store.addReviews('2026-11-25', 1)
    store.abandonClaim(claim(store).id, 300, '2026-11-25')
    const back = store.listJobs()[0]
    assert.deepEqual([back?.state, back?.attempts], ['queued', 0])
    assert.equal(store.reviewsOn('2026-11-25'), 0)
    store.close()
  })

  it('keeps every history row when history_rows_kept is not set', async () => {
    const store = await openWatchStore(':memory:')
    for (let n = 1; n <= 1005; n++) {
      store.addEvent({ kind: 'pass', repo: null, number: null, headSha: null, detail: `${n}` }, n)
    }
    assert.equal(store.listEvents(5000).length, 1005)
    store.close()
  })

  it('keeps the newest history rows only, oldest first, and stores the pause switch', async () => {
    const store = await openWatchStore(':memory:')
    store.setRetention({ historyRowsKept: 1000, notificationsKept: null })
    for (let n = 1; n <= 1005; n++) {
      store.addEvent(
        { kind: 'pass', repo: null, number: null, headSha: null, detail: `row ${n}` },
        n,
      )
    }
    const all = store.listEvents(5000)
    assert.equal(all.length, 1000)
    assert.equal(all[0]?.detail, 'row 6')
    assert.equal(all.at(-1)?.detail, 'row 1005')
    assert.deepEqual(
      store.listEvents(2).map((e) => e.detail),
      ['row 1004', 'row 1005'],
    )
    assert.deepEqual(store.listEvents(0), [])
    store.patchState({ paused: true, pausedAt: 7 })
    assert.deepEqual([store.getState().paused, store.getState().pausedAt], [true, 7])
    store.close()
  })

  it('upgrades a version 3 database, keeping its jobs', async () => {
    const path = join(dir, 'v3.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 3)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 3')
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, failure, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'queued', 'search', 1, NULL, 5, 5)`)
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(
      store.listJobs().map((j) => [j.state, j.attempts, j.findings]),
      [['queued', 1, null]],
    )
    assert.equal(store.getState().paused, false)
    assert.deepEqual(store.listEvents(5), [])
    store.close()
  })
  it('re-reads the version under the write lock, so a second opener of an old file does not migrate twice', async () => {
    const path = join(dir, 'race.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    migrate(raw) // another process got there first
    let reads = 0
    const lagging = {
      exec: (sql: string) => raw.exec(sql),
      prepare: (sql: string) => {
        const statement = raw.prepare(sql)
        // The first look at the version (before the lock) still shows the old file.
        return sql === 'PRAGMA user_version' && reads++ === 0
          ? { get: () => ({ user_version: 3 }) }
          : { get: () => statement.get() }
      },
    }
    assert.doesNotThrow(() => migrate(lagging))
    assert.equal(
      (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    raw.close()
  })
})

describe('openWatchStateReadOnly', () => {
  it('reads the state without changing the file mode, the journal mode or the schema', async () => {
    const path = join(dir, 'state.db')
    const writer = await openWatchStore(path)
    writer.patchState({ lastPassAt: 42 })
    writer.close()
    const { chmod } = await import('node:fs/promises')
    await chmod(path, 0o644)
    const reader = await openWatchStateReadOnly(path)
    assert.equal(reader.getState().lastPassAt, 42)
    reader.close()
    assert.equal((await stat(path)).mode & 0o777, 0o644)
  })

  it('does not migrate an older file, and refuses a newer one', async () => {
    const { DatabaseSync } = await loadSqlite()
    const old = join(dir, 'old.db')
    const raw = new DatabaseSync(old)
    raw.exec(
      'CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); PRAGMA user_version = 1;',
    )
    raw.close()
    const reader = await openWatchStateReadOnly(old)
    assert.deepEqual(reader.getState(), INITIAL_WATCH_STATE)
    reader.close()
    const again = new DatabaseSync(old)
    assert.equal(
      (again.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      1,
    )
    again.close()

    const newer = join(dir, 'newer.db')
    const db = new DatabaseSync(newer)
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
    db.close()
    await assert.rejects(openWatchStateReadOnly(newer), StoreError)
  })

  it('leaves the database file untouched; SQLite may add only the -shm and -wal files beside it', async () => {
    const path = join(dir, 'state.db')
    const writer = await openWatchStore(path)
    writer.patchState({ lastPassAt: 7 })
    writer.close()
    const before = await stat(path)
    const { readFile } = await import('node:fs/promises')
    const bytes = await readFile(path)
    const reader = await openWatchStateReadOnly(path)
    assert.equal(reader.getState().lastPassAt, 7)
    reader.close()
    const after = await stat(path)
    assert.equal(after.mtimeMs, before.mtimeMs)
    assert.deepEqual(await readFile(path), bytes)
    const extra = (await readdir(dir)).filter((name) => name !== 'state.db')
    assert.ok(
      extra.every((name) => name === 'state.db-shm' || name === 'state.db-wal'),
      extra.join(),
    )
  })

  it('fails with a code, and a StoreError, when the folder cannot be written', async (t) => {
    if (process.getuid?.() === 0) return t.skip('root can write anywhere')
    const path = join(dir, 'state.db')
    const writer = await openWatchStore(path)
    writer.close()
    const { chmod } = await import('node:fs/promises')
    await chmod(dir, 0o500)
    try {
      await assert.rejects(openWatchStateReadOnly(path), (error: unknown) => {
        assert.ok(error instanceof StoreError)
        assert.match(error.code ?? '', /^sqlite-\d+$/)
        return true
      })
    } finally {
      await chmod(dir, 0o700)
    }
  })

  it('does not create a missing file', async () => {
    await assert.rejects(openWatchStateReadOnly(join(dir, 'none.db')), StoreError)
    assert.deepEqual(await readdir(dir), [])
  })
})

describe('the notification outbox', () => {
  const note = (over: Partial<NewNotification> = {}): NewNotification => ({
    kind: 'failed',
    jobId: 1,
    repo: 'acme/api',
    number: 1,
    headSha: 'a'.repeat(40),
    title: 't',
    summary: 's',
    counts: { major: 1 },
    reviewId: null,
    condition: null,
    episode: null,
    dry: false,
    createdAt: 100,
    ...over,
  })
  const queueOne = async (): Promise<{
    store: Awaited<ReturnType<typeof openWatchStore>>
    id: number
  }> => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(), job())
    const claimed = store.claimNext(200)
    assert.ok(claimed)
    return { store, id: claimed.id }
  }

  it('finish writes the notification with the outcome, and not when the job was no longer being reviewed', async () => {
    const { store, id } = await queueOne()
    store.finish(id, 'done', 300, 0, false, note({ kind: 'no_findings' }))
    assert.deepEqual(
      store.listRecent(5).map((n) => [n.kind, n.counts, n.dry]),
      [['no_findings', { major: 1 }, false]],
    )
    store.finish(id, 'done', 301, 0, false, note({ kind: 'no_findings' }))
    assert.equal(store.listRecent(5).length, 1)
    store.close()
  })

  it('releaseClaim writes it only when the attempts run out; abandonClaim only when the give-back limit ends the job', async () => {
    const { store, id } = await queueOne()
    assert.equal(store.releaseClaim(id, 300, 'r', 2, note()), 'requeued')
    assert.equal(store.listRecent(5).length, 0)
    store.claimNext(400)
    assert.equal(store.releaseClaim(id, 400, 'r', 2, note()), 'failed')
    assert.equal(store.listRecent(5).length, 1)
    store.close()

    const second = await queueOne()
    const limit = { maxAttempts: 1, reason: 'r', notification: note() }
    assert.equal(second.store.abandonClaim(second.id, 300, '2026-11-25', true, limit), 'requeued')
    second.store.claimNext(400)
    // the second give-back in a row counts an attempt once a review of some job finished in between
    second.store.patchState({ lastReview: { at: 350, dry: false } })
    assert.equal(second.store.abandonClaim(second.id, 400, '2026-11-25', true, limit), 'failed')
    assert.equal(second.store.listRecent(5).length, 1)
    second.store.close()
  })

  it('lists the touch sweep never-looked-at first, then the longest due, up to the limit', async () => {
    const store = await openWatchStore(':memory:')
    const handled = (number: number, retryAt: number | null): number => {
      const id = store.raiseNotification(
        note({ kind: 'draft_ready', number, episode: `t${number}` }),
      )
      assert.ok(id)
      store.markHandled(id, 200)
      if (retryAt !== null) store.deferTouchCheck(id, retryAt)
      return id
    }
    const later = handled(1, 900)
    const never = handled(2, null)
    const sooner = handled(3, 500)
    handled(4, 5_000)
    assert.deepEqual(
      store.listTouchSweep(1_000, 10, 0).map((n) => n.id),
      [never, sooner, later],
      'not due yet is left out',
    )
    assert.deepEqual(
      store.listTouchSweep(1_000, 2, 0).map((n) => n.id),
      [never, sooner],
    )
    assert.deepEqual(
      store.listTouchSweep(1_000, 10, 900).map((n) => n.id),
      [sooner, later],
      'a never-checked row waits firstLookAfterMs after it was sent (at 200)',
    )
    store.close()
  })

  it('raises no reminder for an item touched since it was sent, though it was due', async () => {
    const store = await openWatchStore(':memory:')
    const id = store.raiseNotification(note({ kind: 'draft_ready', episode: 'x' }))
    assert.ok(id)
    store.markSent(id, 200)
    const row = store.listRecent(5).find((n) => n.id === id)
    assert.ok(row)
    store.markTouched(id, 250)
    assert.equal(
      store.raiseReminder(id, { ...row, kind: 'reminder', episode: 'r', createdAt: 300 }),
      false,
    )
    assert.equal(
      store.listRecent(10).filter((n) => n.kind === 'reminder').length,
      0,
      'no reminder row written',
    )
    store.close()
  })

  it('lists inbox candidates newest first up to the limit, reminded rows included, dry and touched out', async () => {
    const store = await openWatchStore(':memory:')
    const raise = (over: Partial<NewNotification>): number => {
      const id = store.raiseNotification(note({ kind: 'draft_ready', ...over }))
      assert.ok(id)
      store.markSent(id, 200)
      return id
    }
    const reminded = raise({ number: 1, episode: 'a' })
    const first = store.listRecent(5).find((n) => n.id === reminded)
    assert.ok(first)
    assert.equal(
      store.raiseReminder(reminded, { ...first, kind: 'reminder', episode: 'r', createdAt: 300 }),
      true,
    )
    const touched = raise({ number: 2, episode: 'b' })
    store.markTouched(touched, 300)
    raise({ number: 3, episode: 'c', dry: true })
    raise({ number: 4, episode: 'd', kind: 'approved' })
    const newest = raise({ number: 5, episode: 'e', kind: 'needs_you' })
    assert.deepEqual(
      store.listInboxCandidates(10).map((n) => n.id),
      [newest, reminded],
    )
    assert.deepEqual(
      store.listInboxCandidates(1).map((n) => n.id),
      [newest],
    )
    store.close()
  })

  it('lists what can supersede candidates: newer, not dry, not a reminder, same pull request only', async () => {
    const store = await openWatchStore(':memory:')
    const raise = (over: Partial<NewNotification>): number => {
      const id = store.raiseNotification(note({ kind: 'draft_ready', ...over }))
      assert.ok(id)
      return id
    }
    const older = raise({ number: 1, episode: 'o', kind: 'approved' })
    const candidate = raise({ number: 1, episode: 'c' })
    const other = raise({ number: 2, episode: 'x' })
    const later = raise({ number: 1, episode: 'l', kind: 'no_findings', headSha: 'b'.repeat(40) })
    raise({ number: 1, episode: 'd', kind: 'no_findings', dry: true })
    raise({ number: 1, episode: 'r', kind: 'reminder' })
    raise({ number: 3, episode: 'z' })
    for (let i = 0; i < 520; i++) raise({ number: 100 + i, episode: `n${i}`, kind: 'approved' })
    const found = store.listSupersedingNotifications(
      store.listRecent(2000).filter((n) => n.id === candidate || n.id === other),
    )
    assert.deepEqual(
      found.map((n) => n.id).sort((a, b) => a - b),
      [later],
    )
    assert.ok(!found.some((n) => n.id === older))
    assert.deepEqual(store.listSupersedingNotifications([]), [])
    store.close()
  })

  it('reads supersede facts from the oldest candidate of each pull request, for that repository only, past one batch', async () => {
    const store = await openWatchStore(':memory:')
    const raise = (over: Partial<NewNotification>): number => {
      const id = store.raiseNotification(note({ kind: 'draft_ready', ...over }))
      assert.ok(id)
      return id
    }
    const first = raise({ number: 1, episode: 'c1' })
    const between = raise({ number: 1, episode: 'b', kind: 'no_findings', headSha: 'b'.repeat(40) })
    const second = raise({ number: 1, episode: 'c2' })
    raise({ repo: 'acme/web', number: 1, episode: 'w', kind: 'no_findings' })
    const pick = (ids: number[]) => store.listRecent(5000).filter((n) => ids.includes(n.id))
    assert.deepEqual(
      store
        .listSupersedingNotifications(pick([first, second]))
        .map((n) => n.id)
        .sort((a, b) => a - b),
      [between, second],
      'newer than the oldest candidate of the pull request, and not another repository',
    )
    const candidates: number[] = []
    const later: number[] = []
    for (let i = 0; i < 650; i++) candidates.push(raise({ number: 2000 + i, episode: `k${i}` }))
    for (let i = 0; i < 650; i++) {
      later.push(
        raise({ number: 2000 + i, episode: `m${i}`, kind: 'no_findings', headSha: 'c'.repeat(40) }),
      )
    }
    const found = new Set(store.listSupersedingNotifications(pick(candidates)).map((n) => n.id))
    assert.ok(
      later.every((id) => found.has(id)),
      'every pull request across three batches',
    )
    store.close()
  })

  it('keeps every handled notification when notifications_kept is not set', async () => {
    const store = await openWatchStore(':memory:')
    for (let n = 0; n < 1005; n++) {
      const id = store.raiseNotification(note({ episode: `e${n}` }))
      assert.ok(id)
      store.markSent(id, 200)
    }
    assert.equal(store.listRecent(5000).length, 1005)
    store.close()
  })

  it('keeps the newest rows past the limit by removing handled ones, never a row still waiting', async () => {
    const store = await openWatchStore(':memory:')
    store.setRetention({ historyRowsKept: null, notificationsKept: 1000 })
    const first = store.raiseNotification(note({ kind: 'needs_you', episode: 'waiting' }))
    assert.ok(first)
    for (let n = 0; n < 1005; n++) {
      const id = store.raiseNotification(note({ episode: `e${n}` }))
      assert.ok(id)
      store.markSent(id, 200)
    }
    assert.ok(store.listRecent(1050).length <= 1001)
    assert.equal(store.listUnsent(200, 5)[0]?.id, first)
    store.close()
  })

  it('upgrades a version 6 database in place and keeps its jobs', async () => {
    const path = join(dir, 'v6.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 6)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 6')
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(store.listRecent(5), [])
    assert.equal(store.countUnsent(), 0)
    store.close()
  })
})

describe('the outcome columns', () => {
  type Store = Awaited<ReturnType<typeof openWatchStore>>
  const HEAD = 'c'.repeat(40)
  const outcome = (over: Partial<NewOutcome> = {}): NewOutcome => ({
    kind: 'draft',
    reviewId: 77,
    postedHead: HEAD,
    repositoryId: 'R_kgDOabc',
    ...over,
  })
  const claim = (
    store: Store,
    number: number,
    at: number,
    headSha = 'a'.repeat(40),
    repo = 'acme/api',
  ): number => {
    store.saveCheck(check({ repo, number }), job({ repo, number, headSha }))
    const claimed = store.claimNext(at)
    assert.ok(claimed)
    return claimed.id
  }
  const outcomeColumns = async (path: string, id: number): Promise<unknown> => {
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const row = raw
      .prepare(
        'SELECT state, outcome, review_id, posted_head, repository_id, outcome_at, outcome_forgotten_at FROM jobs WHERE id = ?',
      )
      .get(id)
    raw.close()
    return { ...(row as object) }
  }

  it('upgrades a version 7 database keeping every column and leaving the outcome columns empty', async () => {
    const path = join(dir, 'v7.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 7)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 7')
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'done', 'search', 1, 3, 1, 5, 6)`)
    const before = { ...(raw.prepare('SELECT * FROM jobs').get() as object) }
    raw.close()

    const store = await openWatchStore(path)
    assert.deepEqual(store.listOutcomes('acme/api', 2), [])
    store.close()
    const after = new DatabaseSync(path)
    const row = { ...(after.prepare('SELECT * FROM jobs').get() as Record<string, unknown>) }
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    after.close()
    for (const column of [
      'outcome',
      'review_id',
      'posted_head',
      'repository_id',
      'outcome_at',
      'outcome_forgotten_at',
    ]) {
      assert.equal(row[column], null, column)
      delete row[column]
    }
    assert.equal(row['rereview'], 0)
    delete row['rereview']
    assert.equal(row['asked'], 0)
    delete row['asked']
    assert.equal(
      row['owner_requested'],
      1,
      'a job that is not a re-review passed the gate before it was saved',
    )
    delete row['owner_requested']
    assert.equal(row['request_spent'], 0)
    delete row['request_spent']
    assert.equal(row['entered_backlog'], 0)
    delete row['entered_backlog']
    assert.equal(row['revived_at'], null)
    delete row['revived_at']
    assert.equal(row['approval_settled_at'], null)
    delete row['approval_settled_at']
    assert.deepEqual(row, before)
  })

  it('reaches the current version on a fresh file, and a file from a newer version is still refused', async () => {
    assert.equal(MIGRATIONS.length, 30)
    const path = join(dir, 'fresh.db')
    ;(await openWatchStore(path)).close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    assert.equal(
      (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      30,
    )
    raw.close()
    const newer = join(dir, 'newer31.db')
    const other = new DatabaseSync(newer)
    other.exec('PRAGMA user_version = 31')
    other.close()
    await assert.rejects(
      openWatchStore(newer),
      (e: unknown) => e instanceof StoreError && /newer PRowlet/.test(e.message),
    )
  })

  it('upgrades a version 10 database that holds jobs to 11 with an empty usage table and keeps every job', async () => {
    const path = join(dir, 'v10.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 10)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 10')
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'done', 'search', 1, 3, 0, 5, 6)`)
    raw.close()

    const store = await openWatchStore(path)
    assert.deepEqual(store.listUsage(null), [])
    assert.equal(store.listJobs().length, 1)
    const attempt = store.recordUsage(
      { jobId: 1, repo: 'acme/api', number: 2, outcome: 'done' },
      [{ pass: 'correctness', usage: usageOf(10) }],
      700,
    )
    assert.equal(attempt, 1)
    store.close()
    const after = new DatabaseSync(path)
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    after.close()
    // opening again is a no-op and keeps the row
    const again = await openWatchStore(path)
    assert.equal(again.listUsage(null).length, 1)
    again.close()
  })

  it('upgrades a version 11 database to 12: notifications keep every row and column, and the new posted kind is accepted', async () => {
    const path = join(dir, 'v11.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 11)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 11')
    raw.exec(`INSERT INTO notifications (job_id, kind, repo, number, head_sha, title, summary, counts, review_id, episode, dry, created_at, notified_at, attempts, reminded)
              VALUES (1, 'draft_ready', 'acme/api', 2, '${'a'.repeat(40)}', 't', 's', '{"major":1}', '77', 'ep', 0, 5, 6, 2, 1)`)
    raw.exec(`INSERT INTO notifications (kind, title, created_at) VALUES ('needs_you', 'u', 9)`)
    raw.exec(`INSERT INTO notifications (kind, title, created_at) VALUES ('failed', 'gone', 9)`)
    // the newest row is removed, so the id counter is above every id left
    raw.exec('DELETE FROM notifications WHERE id = 3')
    const before = raw.prepare('SELECT * FROM notifications ORDER BY id').all()
    assert.throws(() =>
      raw.exec(`INSERT INTO notifications (kind, title, created_at) VALUES ('posted', 'p', 1)`),
    )
    raw.close()

    const store = await openWatchStore(path)
    store.close()
    const after = new DatabaseSync(path)
    assert.deepEqual(after.prepare('SELECT * FROM notifications ORDER BY id').all(), before)
    after.exec(`INSERT INTO notifications (kind, title, created_at) VALUES ('posted', 'p', 1)`)
    assert.equal(
      (after.prepare(`SELECT MAX(id) AS id FROM notifications`).get() as { id: number }).id,
      4,
      'the id counter carries on above the id that was removed',
    )
    assert.throws(() =>
      after.exec(
        `INSERT INTO notifications (kind, title, created_at) VALUES ('approvedd', 'p', 1)`,
      ),
    )
    assert.throws(() =>
      after.exec(
        `INSERT INTO notifications (kind, title, created_at, condition) VALUES ('needs_you', 'p', 1, 'other')`,
      ),
    )
    after.exec(
      `INSERT INTO notifications (kind, title, created_at, condition) VALUES ('needs_you', 'p', 1, 'breaker')`,
    )
    assert.throws(() =>
      after.exec(
        `INSERT INTO notifications (kind, title, created_at, episode) VALUES ('posted', 'p', 1, 'ep')`,
      ),
    )
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    assert.equal(
      after.prepare(`SELECT name FROM sqlite_master WHERE name = 'notifications_unsent'`).all()
        .length,
      1,
    )
    after.close()
  })

  it('upgrades a version 11 database to 12: a job keeps its outcome, and a posted outcome is accepted', async () => {
    const path = join(dir, 'v11-jobs.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 11)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 11')
    const job = (n: number, outcome: string | null, forgotten: number | null) =>
      raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at, outcome, review_id, posted_head, repository_id, outcome_at, outcome_forgotten_at)
                VALUES ('acme/api', ${n}, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'done', 'search', 1, 3, 0, 5, 6, ${outcome === null ? 'NULL' : `'${outcome}'`}, 77, '${'a'.repeat(40)}', '5001', 9, ${forgotten === null ? 'NULL' : forgotten})`)
    job(1, 'needs_you', null)
    job(2, 'draft', null)
    job(3, 'approved', 12)
    job(4, null, null)
    const before = raw.prepare('SELECT * FROM jobs ORDER BY id').all()
    assert.throws(() => raw.exec(`UPDATE jobs SET outcome = 'posted' WHERE id = 1`))
    raw.close()

    const store = await openWatchStore(path)
    assert.deepEqual(
      store.listOutcomes('acme/api', 1).map((o) => o.kind),
      ['needs_you'],
    )
    store.close()
    const after = new DatabaseSync(path)
    const rows = after.prepare('SELECT * FROM jobs ORDER BY id').all() as Record<string, unknown>[]
    assert.deepEqual(
      rows.map((r) => [r['id'], r['outcome'], r['outcome_forgotten_at']]),
      (before as Record<string, unknown>[]).map((r) => [
        r['id'],
        r['outcome'],
        r['outcome_forgotten_at'],
      ]),
    )
    for (const [i, row] of rows.entries()) {
      for (const [key, value] of Object.entries(before[i] as Record<string, unknown>)) {
        assert.equal(row[key], value, `${key} of job ${i + 1}`)
      }
    }
    after.exec(`UPDATE jobs SET outcome = 'posted' WHERE id = 4`)
    assert.throws(() => after.exec(`UPDATE jobs SET outcome = 'dismissed' WHERE id = 4`))
    assert.ok(
      after.prepare(`SELECT name FROM sqlite_master WHERE name = 'jobs_by_outcome'`).all()
        .length === 1,
      'the outcome index is made again',
    )
    after.close()
  })

  it('records a posted outcome and lists it like the others', async () => {
    const store = await openWatchStore(':memory:')
    const id = claim(store, 1, 200)
    store.finish(id, 'done', 300, 1, false, undefined, {
      kind: 'posted',
      reviewId: 4242,
      postedHead: 'a'.repeat(40),
      repositoryId: '5001',
    })
    assert.deepEqual(
      store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
      [['posted', 4242]],
    )
    const id2 = claim(store, 2, 400)
    assert.throws(
      () =>
        store.finish(id2, 'done', 500, 1, false, undefined, {
          kind: 'posted',
          reviewId: null,
          postedHead: 'a'.repeat(40),
          repositoryId: '5001',
        }),
      /only a needs_you outcome may have no review id/,
    )
    store.close()
  })

  it('adds up the two runs of a pass that ran twice in one attempt', async () => {
    const store = await openWatchStore(':memory:')
    const id = claim(store, 1, 200)
    store.recordUsage(
      { jobId: id, repo: 'acme/api', number: 1, outcome: 'done' },
      [
        { pass: 'verifier', usage: usageOf(100, 1.5) },
        { pass: 'verifier', usage: usageOf(50, 0.5) },
      ],
      1000,
    )
    const rows = store.listUsage(null)
    assert.deepEqual(
      rows.map((r) => [r.pass, r.outputTokens, r.costUsd]),
      [['verifier', 150, 2]],
    )
    const [model] = usageOf(100, 1.5).models
    assert.equal(rows[0]?.models.length, 1)
    assert.equal(rows[0]?.models[0]?.model, model?.model)
    assert.equal(rows[0]?.models[0]?.costUsd, 2)
    store.close()
  })

  it('stores the usage of an attempt that failed, numbers attempts of one job 1, 2, 3 and keeps each pass', async () => {
    const store = await openWatchStore(':memory:')
    const id = claim(store, 1, 200)
    const meta = { jobId: id, repo: 'acme/api', number: 1 }
    const passes = [
      { pass: 'correctness' as const, usage: usageOf(100, 1.5) },
      { pass: 'intent' as const, usage: usageOf(50, 0.5) },
    ]
    assert.equal(store.recordUsage({ ...meta, outcome: 'failed' }, passes, 1000), 1)
    assert.equal(store.recordUsage({ ...meta, outcome: 'stopped' }, passes.slice(0, 1), 2000), 2)
    assert.equal(store.recordUsage({ ...meta, outcome: 'done' }, passes, 3000), 3)
    assert.equal(store.recordUsage({ ...meta, outcome: 'done' }, [], 4000), 0, 'no passes, no row')

    const rows = store.listUsage(null)
    assert.deepEqual(
      rows.map((r) => [r.attempt, r.pass, r.outcome, r.outputTokens, r.costUsd, r.at]),
      [
        [1, 'correctness', 'failed', 100, 1.5, 1000],
        [1, 'intent', 'failed', 50, 0.5, 1000],
        [2, 'correctness', 'stopped', 100, 1.5, 2000],
        [3, 'correctness', 'done', 100, 1.5, 3000],
        [3, 'intent', 'done', 50, 0.5, 3000],
      ],
    )
    assert.deepEqual(rows[0]?.models, usageOf(100, 1.5).models)
    assert.deepEqual(store.listJobUsage(id), rows, 'one job reads every attempt of its own')
    assert.deepEqual(store.listJobUsage(id + 100), [])
    assert.deepEqual(
      store.listUsage(2000).map((r) => r.attempt),
      [2, 3, 3],
    )
    // another job counts from 1
    const other = claim(store, 2, 300)
    assert.equal(
      store.recordUsage(
        { jobId: other, repo: 'acme/api', number: 2, outcome: 'failed' },
        passes,
        5000,
      ),
      1,
    )
    assert.throws(
      () => store.recordUsage({ ...meta, jobId: 0, outcome: 'done' }, passes, 1),
      StoreError,
    )
    store.close()
  })

  it('finish writes the outcome with the state, and writes neither when the job was not being reviewed', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    store.finish(id, 'done', 300, 2, false, undefined, outcome())
    assert.deepEqual(await outcomeColumns(path, id), {
      state: 'done',
      outcome: 'draft',
      review_id: 77,
      posted_head: HEAD,
      repository_id: 'R_kgDOabc',
      outcome_at: 300,
      outcome_forgotten_at: null,
    })
    store.finish(id, 'done', 400, 0, false, undefined, outcome({ kind: 'approved', reviewId: 5 }))
    assert.deepEqual(await outcomeColumns(path, id), {
      state: 'done',
      outcome: 'draft',
      review_id: 77,
      posted_head: HEAD,
      repository_id: 'R_kgDOabc',
      outcome_at: 300,
      outcome_forgotten_at: null,
    })
    const queued =
      (store.saveCheck(check({ number: 2 }), job({ number: 2 })), store.listJobs(['queued'])[0])
    assert.ok(queued)
    store.finish(queued.id, 'done', 500, 0, false, undefined, outcome())
    assert.deepEqual(store.listOutcomes('acme/api', 2), [])
    store.close()
  })

  it('finish without an outcome leaves the columns empty', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    store.finish(id, 'done', 300, 1)
    assert.deepEqual(await outcomeColumns(path, id), {
      state: 'done',
      outcome: null,
      review_id: null,
      posted_head: null,
      repository_id: null,
      outcome_at: null,
      outcome_forgotten_at: null,
    })
    store.close()
  })

  it('refuses an invalid outcome and leaves the job exactly as it was', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    const bad: [string, NewOutcome, RegExp][] = [
      [
        'kind',
        outcome({ kind: 'merged' as unknown as OutcomeKind }),
        /approved, needs_you, draft or posted/,
      ],
      ['a draft without a review id', outcome({ reviewId: null }), /no review id/],
      [
        'an approval without a review id',
        outcome({ kind: 'approved', reviewId: null }),
        /no review id/,
      ],
      ['a zero review id', outcome({ reviewId: 0 }), /positive integer/],
      ['a negative review id', outcome({ reviewId: -3 }), /positive integer/],
      ['a fractional review id', outcome({ reviewId: 1.5 }), /positive integer/],
      ['an unsafe review id', outcome({ reviewId: 2 ** 53 }), /positive integer/],
      ['an upper-case head', outcome({ postedHead: 'C'.repeat(40) }), /40 lower-case hex/],
      ['a short head', outcome({ postedHead: 'c'.repeat(39) }), /40 lower-case hex/],
      [
        'a head with a newline',
        outcome({ postedHead: `${'c'.repeat(40)}\n` }),
        /40 lower-case hex/,
      ],
      ['an empty repository id', outcome({ repositoryId: '' }), /repository id/],
    ]
    for (const [name, value, message] of bad) {
      assert.throws(
        () => store.finish(id, 'done', 300, 1, false, undefined, value),
        (e: unknown) => e instanceof StoreError && message.test(e.message),
        name,
      )
    }
    assert.deepEqual(await outcomeColumns(path, id), {
      state: 'reviewing',
      outcome: null,
      review_id: null,
      posted_head: null,
      repository_id: null,
      outcome_at: null,
      outcome_forgotten_at: null,
    })
    // the legitimate look-alikes are accepted
    store.finish(
      id,
      'done',
      300,
      1,
      false,
      undefined,
      outcome({ kind: 'needs_you', reviewId: null }),
    )
    assert.equal(store.listOutcomes('acme/api', 1)[0]?.reviewId, null)
    store.close()
  })

  it("lists a pull request's outcomes oldest first, without forgotten rows or rows with no outcome", async () => {
    const store = await openWatchStore(':memory:')
    const a = claim(store, 1, 100, '1'.repeat(40))
    store.finish(a, 'done', 500, 0, false, undefined, outcome({ reviewId: 11 }))
    const b = claim(store, 1, 110, '2'.repeat(40))
    store.finish(b, 'done', 300, 0, false, undefined, outcome({ kind: 'approved', reviewId: 12 }))
    const c = claim(store, 1, 120, '3'.repeat(40))
    store.finish(
      c,
      'done',
      300,
      0,
      false,
      undefined,
      outcome({ kind: 'needs_you', reviewId: null }),
    )
    const d = claim(store, 1, 130, '4'.repeat(40))
    store.finish(d, 'done', 600) // no outcome
    claim(store, 2, 140) // another pull request
    assert.deepEqual(
      store.listOutcomes('acme/api', 1).map((o) => [o.jobId, o.kind, o.reviewId, o.outcomeAt]),
      [
        [b, 'approved', 12, 300],
        [c, 'needs_you', null, 300],
        [a, 'draft', 11, 500],
      ],
    )
    assert.deepEqual(store.listOutcomes('acme/api', 1)[0], {
      jobId: b,
      repo: 'acme/api',
      number: 1,
      kind: 'approved',
      reviewId: 12,
      postedHead: HEAD,
      repositoryId: 'R_kgDOabc',
      baseRef: 'main',
      baseEnded: false,
      outcomeAt: 300,
      approvalSettled: false,
    })
    assert.equal(store.forgetOutcomes('acme/api', 1, 700), 3)
    assert.deepEqual(store.listOutcomes('acme/api', 1), [])
    store.close()
  })

  it('keeps places for needs-you pull requests when approvals alone would fill the list', async () => {
    const store = await openWatchStore(':memory:')
    let at = 100
    const add = (number: number, kind: OutcomeKind): void => {
      const id = claim(store, number, at, String(number % 10).repeat(40))
      store.finish(
        id,
        'done',
        at,
        0,
        false,
        undefined,
        outcome({ kind, reviewId: kind === 'needs_you' ? null : at }),
      )
      at++
    }
    for (let n = 1; n <= 6; n++) add(n, 'approved')
    add(7, 'needs_you')
    add(8, 'needs_you')
    const numbers = (limit: number, reserve?: number): number[] =>
      store.listOutcomePulls(limit, reserve).map((p) => p.number)
    assert.deepEqual(numbers(4), [6, 5, 4, 3], 'without a reserve approvals starve the rest')
    assert.deepEqual(numbers(4, 2), [6, 5, 8, 7], 'two places go to the others')
    assert.deepEqual(
      numbers(4, 3),
      [6, 8, 7, 5],
      'unused places are not wasted: never more than the limit',
    )
    assert.deepEqual(numbers(20, 2), [6, 5, 4, 3, 2, 1, 8, 7], 'a short list is whole')
    store.close()
  })

  it('lists each pull request once for approved and needs_you outcomes, a standing approval first and then newest first, up to the limit', async () => {
    const store = await openWatchStore(':memory:')
    const finishWith = (
      number: number,
      head: string,
      at: number,
      kind: OutcomeKind,
      repo = 'acme/api',
    ): void => {
      const id = claim(store, number, at, head, repo)
      store.finish(
        id,
        'done',
        at,
        0,
        false,
        undefined,
        outcome({ kind, reviewId: kind === 'needs_you' ? null : at }),
      )
    }
    finishWith(1, '1'.repeat(40), 100, 'approved')
    finishWith(1, '2'.repeat(40), 150, 'needs_you') // same pull request, again
    finishWith(2, '1'.repeat(40), 300, 'draft') // drafts are not listed
    finishWith(3, '1'.repeat(40), 200, 'needs_you', 'acme/web')
    finishWith(4, '1'.repeat(40), 250, 'approved')
    // a pull request with an approval that has not been withdrawn comes first, so a busy queue cannot starve it of its withdrawal
    assert.deepEqual(store.listOutcomePulls(10), [
      { repo: 'acme/api', number: 4 },
      { repo: 'acme/api', number: 1 },
      { repo: 'acme/web', number: 3 },
    ])
    assert.deepEqual(store.listOutcomePulls(2), [
      { repo: 'acme/api', number: 4 },
      { repo: 'acme/api', number: 1 },
    ])
    // once an approval is recorded as withdrawn it loses the priority: newest outcome first again
    const first = store.listOutcomes('acme/api', 1).find((o) => o.kind === 'approved')
    assert.ok(first)
    store.markApprovalSettled(first.jobId, 300)
    assert.deepEqual(store.listOutcomePulls(10), [
      { repo: 'acme/api', number: 4 },
      { repo: 'acme/web', number: 3 },
      { repo: 'acme/api', number: 1 },
    ])
    store.forgetOutcomes('acme/api', 4, 400)
    assert.deepEqual(store.listOutcomePulls(1), [{ repo: 'acme/web', number: 3 }])
    assert.deepEqual(
      store.listOutcomePulls(null, 3).map((p) => p.number),
      store.listOutcomePulls(1000).map((p) => p.number),
      'no limit lists every pull, and a reserve means nothing then',
    )
    assert.throws(() => store.listOutcomePulls(2, 3), /reserve/)
    assert.throws(() => store.listOutcomePulls(2, -1), /reserve/)
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => store.listOutcomePulls(limit),
        (e: unknown) => e instanceof StoreError && /positive integer/.test(e.message),
        String(limit),
      )
    }
    store.close()
  })

  it('posting a draft turns only a draft outcome with a review id into posted and touches its notices', async () => {
    const store = await openWatchStore(':memory:')
    const draft = claim(store, 1, 100, '1'.repeat(40))
    store.finish(draft, 'done', 200, 1, false, undefined, outcome({ kind: 'draft', reviewId: 11 }))
    const approved = claim(store, 2, 110, '2'.repeat(40))
    store.finish(approved, 'done', 210, 1, false, undefined, outcome({ kind: 'approved' }))
    const bare = claim(store, 3, 120, '3'.repeat(40))
    store.finish(
      bare,
      'done',
      220,
      1,
      false,
      undefined,
      outcome({ kind: 'needs_you', reviewId: null }),
    )
    const none = claim(store, 4, 130, '4'.repeat(40))
    store.finish(none, 'done', 230)
    assert.equal(store.markDraftPosted(approved, 900), false)
    assert.equal(store.markDraftPosted(bare, 900), false)
    assert.equal(store.markDraftPosted(none, 900), false)
    assert.equal(store.markDraftPosted(999, 900), false)
    assert.equal(store.listOutcomes('acme/api', 2)[0]?.kind, 'approved')
    assert.equal(store.markDraftPosted(draft, 900), true)
    const [posted] = store.listOutcomes('acme/api', 1)
    assert.deepEqual([posted?.kind, posted?.reviewId, posted?.outcomeAt], ['posted', 11, 900])
    // a second call finds a posted outcome, not a draft
    assert.equal(store.markDraftPosted(draft, 950), false)
    assert.throws(() => store.markDraftPosted(draft, Number.NaN))
    store.close()
  })

  it('posting a draft whose notice was never sent marks it handled so it is not sent or inboxed later', async () => {
    const store = await openWatchStore(':memory:')
    const draft = claim(store, 1, 100, '1'.repeat(40))
    store.finish(draft, 'done', 200, 1, false, undefined, outcome({ kind: 'draft', reviewId: 11 }))
    const id = store.raiseNotification({
      kind: 'draft_ready',
      jobId: draft,
      repo: 'acme/api',
      number: 1,
      headSha: '1'.repeat(40),
      title: 't',
      summary: 's',
      counts: { major: 1 },
      reviewId: '11',
      condition: null,
      episode: null,
      dry: false,
      createdAt: 210,
    })
    assert.ok(id)
    assert.equal(store.listUnsent(300, 5).length, 1)
    assert.equal(store.markDraftPosted(draft, 900), true)
    assert.deepEqual(store.listUnsent(1000, 5), [])
    assert.equal(
      store.listInboxCandidates(10).filter((n) => n.id === id).length,
      0,
      'the posted draft is not back in Needs you',
    )
    store.close()
  })

  it('forgetting counts the rows it hid, is idempotent and never deletes a row', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const a = claim(store, 1, 100, '1'.repeat(40))
    store.finish(a, 'done', 200, 0, false, undefined, outcome())
    const b = claim(store, 1, 110, '2'.repeat(40))
    store.finish(b, 'done', 210, 0, false, undefined, outcome())
    const c = claim(store, 1, 120, '3'.repeat(40))
    store.finish(c, 'done', 220) // no outcome: not counted, not touched
    const { DatabaseSync } = await loadSqlite()
    const count = (): number => {
      const raw = new DatabaseSync(path)
      const n = (raw.prepare('SELECT COUNT(*) AS n FROM jobs').get() as { n: number }).n
      raw.close()
      return n
    }
    assert.equal(count(), 3)
    assert.equal(store.forgetOutcomes('acme/api', 1, 900), 2)
    assert.equal(store.forgetOutcomes('acme/api', 1, 950), 0)
    assert.equal(store.forgetOutcomes('acme/api', 99, 950), 0)
    assert.equal(count(), 3)
    assert.equal(
      ((await outcomeColumns(path, a)) as { outcome_forgotten_at: number }).outcome_forgotten_at,
      900,
    )
    assert.equal(
      ((await outcomeColumns(path, c)) as { outcome_forgotten_at: number | null })
        .outcome_forgotten_at,
      null,
    )
    store.close()
  })

  const dumpJobs = async (path: string): Promise<string> => {
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const rows = raw.prepare('SELECT * FROM jobs ORDER BY id').all()
    raw.close()
    return JSON.stringify(rows)
  }

  it('refuses a wrongly typed argument to every outcome entry point and changes nothing', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    const done = claim(store, 2, 210, 'b'.repeat(40))
    store.finish(done, 'done', 220, 0, false, undefined, outcome())
    const before = await dumpJobs(path)
    const common = [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1, {}, []]
    const badStrings = [...common, 0, 7]
    const badNumbers = [...common, 0, '1', '5']
    const badTimes = [...common, '5']
    const typeError = (e: unknown): boolean => e instanceof StoreError
    for (const value of badStrings) {
      const name = `repo ${JSON.stringify(value)}`
      assert.throws(() => store.listOutcomes(value as string, 1), typeError, name)
      assert.throws(() => store.forgetOutcomes(value as string, 1, 5), typeError, name)
    }
    for (const value of badNumbers) {
      const name = `number ${JSON.stringify(value)}`
      assert.throws(() => store.listOutcomes('acme/api', value as number), typeError, name)
      assert.throws(() => store.forgetOutcomes('acme/api', value as number, 5), typeError, name)
    }
    for (const value of [...badTimes, -1]) {
      assert.throws(
        () => store.forgetOutcomes('acme/api', 2, value as number),
        typeError,
        `now ${String(value)}`,
      )
      assert.throws(
        () => store.finish(id, 'done', value as number, 0, false, undefined, outcome()),
        typeError,
        `finish now ${String(value)}`,
      )
    }
    // null is the no-limit value, so it is not a wrong type here
    for (const value of [...badNumbers.filter((v) => v !== null), '']) {
      assert.throws(
        () => store.listOutcomePulls(value as number),
        typeError,
        `limit ${String(value)}`,
      )
    }
    for (const value of [null, 7, 'x', [], Number.NaN] as unknown[]) {
      assert.throws(
        () => store.finish(id, 'done', 300, 0, false, undefined, value as NewOutcome),
        (e: unknown) => typeError(e) && /an outcome must be an object/.test((e as Error).message),
        `outcome ${JSON.stringify(value)}`,
      )
    }
    for (const value of [null, 7, {}, [], ' ', '\t\n', Number.NaN]) {
      assert.throws(
        () =>
          store.finish(
            id,
            'done',
            300,
            0,
            false,
            undefined,
            outcome({ repositoryId: value as string }),
          ),
        (e: unknown) =>
          typeError(e) && /an outcome repository id must not be empty/.test((e as Error).message),
        `repository id ${JSON.stringify(value)}`,
      )
    }
    for (const value of ['  ', '\t']) {
      assert.throws(() => store.listOutcomes(value, 1), typeError, `repo ${JSON.stringify(value)}`)
      assert.throws(
        () => store.forgetOutcomes(value, 1, 5),
        typeError,
        `repo ${JSON.stringify(value)}`,
      )
    }
    for (const value of [...common, 0, '1', '', ' ']) {
      assert.throws(
        () => store.finish(value as number, 'done', 300, 0, false, undefined, outcome()),
        typeError,
        `finish id ${String(value)}`,
      )
    }
    for (const value of [null, Number.NaN, Number.POSITIVE_INFINITY, 1.5, -1, '1', {}, [], '']) {
      assert.throws(
        () => store.finish(id, 'done', 300, value as number, false, undefined, outcome()),
        typeError,
        `finish findings ${String(value)}`,
      )
    }
    for (const value of [null, 0, 1, '1', 'true', {}, [], '']) {
      assert.throws(
        () => store.finish(id, 'done', 300, 0, value as boolean, undefined, outcome()),
        typeError,
        `finish dry ${String(value)}`,
      )
    }
    for (const value of [null, 0, 7, '1', '', {}, [], Number.NaN]) {
      assert.throws(
        () => store.finish(id, 'done', 300, 0, false, value as NewNotification, outcome()),
        (e: unknown) => typeError(e) && /notification object/.test((e as Error).message),
        `finish notification ${String(value)}`,
      )
    }
    assert.equal(await dumpJobs(path), before)
    assert.equal(store.listOutcomes('acme/api', 2).length, 1)
    store.close()
  })

  it('forgetting with a bad time stores nothing and leaves the outcome visible', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    store.finish(id, 'done', 300, 0, false, undefined, outcome())
    for (const value of [null, Number.NaN, undefined, Number.POSITIVE_INFINITY, 1.5, -1, '5']) {
      assert.throws(
        () => store.forgetOutcomes('acme/api', 1, value as number),
        StoreError,
        String(value),
      )
      assert.equal(store.listOutcomes('acme/api', 1).length, 1)
    }
    assert.equal(store.forgetOutcomes('acme/api', 1, 0), 1)
    assert.deepEqual(store.listOutcomes('acme/api', 1), [])
    store.close()
  })

  it('refuses an outcome for any state but done, and a done outcome survives a request for a review', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    const before = await dumpJobs(path)
    assert.throws(
      () => store.finish(id, 'failed', 300, 0, false, undefined, outcome()),
      (e: unknown) => e instanceof StoreError && /done state/.test(e.message),
    )
    assert.equal(await dumpJobs(path), before)
    store.finish(id, 'done', 300, 2, false, undefined, outcome({ kind: 'approved', reviewId: 9 }))
    assert.equal(store.requestReview('acme/api', 1, 400), 'done')
    assert.deepEqual(await outcomeColumns(path, id), {
      state: 'done',
      outcome: 'approved',
      review_id: 9,
      posted_head: HEAD,
      repository_id: 'R_kgDOabc',
      outcome_at: 300,
      outcome_forgotten_at: null,
    })
    store.close()
  })

  it('refuses an outcome for a dry run', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    const before = await dumpJobs(path)
    assert.throws(
      () => store.finish(id, 'done', 300, 0, true, undefined, outcome()),
      (e: unknown) => e instanceof StoreError && /dry run/.test(e.message),
    )
    assert.equal(await dumpJobs(path), before)
    store.close()
  })

  it('writes the outcome and the notification together, or neither', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const note = (over: Partial<NewNotification> = {}): NewNotification => ({
      kind: 'no_findings',
      jobId: 1,
      repo: 'acme/api',
      number: 1,
      headSha: 'a'.repeat(40),
      title: 't',
      summary: 's',
      counts: {},
      reviewId: null,
      condition: null,
      episode: null,
      dry: false,
      createdAt: 100,
      ...over,
    })
    const a = claim(store, 1, 200)
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(
      `CREATE TRIGGER refuse_note BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    )
    assert.throws(
      () => store.finish(a, 'done', 300, 0, false, note({ jobId: a }), outcome()),
      /refused/,
    )
    raw.exec('DROP TRIGGER refuse_note')
    raw.close()
    assert.deepEqual(await outcomeColumns(path, a), {
      state: 'reviewing',
      outcome: null,
      review_id: null,
      posted_head: null,
      repository_id: null,
      outcome_at: null,
      outcome_forgotten_at: null,
    })
    assert.equal(store.listRecent(5).length, 0)
    store.finish(a, 'done', 310, 0, false, note({ jobId: a }), outcome())
    assert.equal(store.listRecent(5).length, 1)
    assert.equal(store.listOutcomes('acme/api', 1).length, 1)
    store.close()
  })

  it('accepts the notifications the real builders make and writes them with the outcome', async () => {
    const store = await openWatchStore(':memory:')
    const a = claim(store, 1, 200)
    const b = claim(store, 2, 210)
    const job = (jobId: number, number: number) => ({
      jobId,
      repo: 'acme/api',
      number,
      headSha: 'a'.repeat(40),
      title: 'A change',
    })
    const draft = publisherNotification(
      { kind: 'draft_ready', job: job(a, 1), reviewId: '77', counts: { major: 1 }, dry: false },
      300,
    )
    store.finish(a, 'done', 300, 1, false, draft, outcome())
    const clean = noFindingsNotification(job(b, 2), 310, false)
    store.finish(b, 'done', 310, 0, false, clean, outcome({ kind: 'approved' }))
    const kinds = store.listRecent(5).map((n) => n.kind)
    assert.deepEqual(kinds.sort(), ['draft_ready', 'no_findings'])
    assert.equal(store.listOutcomes('acme/api', 1).length, 1)
    assert.equal(store.listOutcomes('acme/api', 2).length, 1)
    store.close()
  })

  it('refuses a notification with any field missing or wrongly typed, and writes nothing', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    const valid = noFindingsNotification(
      { jobId: id, repo: 'acme/api', number: 1, headSha: 'a'.repeat(40), title: 'A change' },
      300,
      false,
    )
    const wrong: Record<keyof NewNotification, unknown[]> = {
      kind: [1, null, 'bogus', 'toString'],
      jobId: ['1', true, Number.NaN, 1.5, 0, -1],
      repo: [1, true],
      number: ['1', true, Number.NaN, 1.5, 0, -1],
      headSha: [1, true],
      title: [1, null],
      summary: [1, true],
      counts: ['x', 1, [], { major: 'x' }, { major: -1 }, { major: 1.5 }],
      reviewId: [77, true],
      condition: [1, 'bogus', 'constructor'],
      episode: [1, true],
      dry: [1, 'true', null],
      createdAt: ['300', 1.5, null, Number.NaN, -1],
    }
    const before = await dumpJobs(path)
    for (const [field, values] of Object.entries(wrong)) {
      const missing = Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field))
      const cases: Record<string, unknown>[] = [
        missing,
        ...values.map((value) => ({ ...valid, [field]: value })),
      ]
      for (const n of cases) {
        assert.throws(
          () => store.finish(id, 'done', 300, 0, false, n as NewNotification, outcome()),
          (e: unknown) => e instanceof StoreError && /notification object/.test(e.message),
          `${field} ${JSON.stringify(n[field]) ?? 'missing'}`,
        )
      }
    }
    assert.equal(await dumpJobs(path), before)
    assert.equal(store.listRecent(5).length, 0)
    store.close()
  })

  it('refuses a dry notification with a recorded outcome and writes nothing, and takes a non-dry one', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    const note = (dry: boolean): NewNotification =>
      noFindingsNotification(
        { jobId: id, repo: 'acme/api', number: 1, headSha: 'a'.repeat(40), title: 'A change' },
        300,
        dry,
      )
    const before = await dumpJobs(path)
    assert.throws(
      () => store.finish(id, 'done', 300, 0, false, note(true), outcome()),
      (e: unknown) => e instanceof StoreError && /dry notification cannot go with/.test(e.message),
    )
    assert.equal(await dumpJobs(path), before)
    assert.equal(store.listRecent(5).length, 0)
    store.finish(id, 'done', 300, 0, false, note(false), outcome())
    assert.equal(store.listRecent(5).length, 1)
    assert.equal(store.listOutcomes('acme/api', 1).length, 1)
    store.close()
  })

  it('breaks equal outcome times by job id for one pull request and by repo then number across pull requests', async () => {
    const store = await openWatchStore(':memory:')
    const first = claim(store, 5, 100, '1'.repeat(40))
    const second = claim(store, 5, 110, '2'.repeat(40))
    store.finish(second, 'done', 500, 0, false, undefined, outcome())
    store.finish(first, 'done', 500, 0, false, undefined, outcome())
    assert.deepEqual(
      store.listOutcomes('acme/api', 5).map((o) => o.jobId),
      [first, second],
    )
    const finishAt = (repo: string, number: number): void => {
      const id = claim(store, number, 120, 'a'.repeat(40), repo)
      store.finish(id, 'done', 900, 0, false, undefined, outcome({ kind: 'approved' }))
    }
    finishAt('acme/web', 3)
    finishAt('acme/api', 9)
    finishAt('acme/api', 2)
    assert.deepEqual(store.listOutcomePulls(10), [
      { repo: 'acme/api', number: 2 },
      { repo: 'acme/api', number: 9 },
      { repo: 'acme/web', number: 3 },
    ])
    store.close()
  })

  it('breaks equal outcome times by job id even when the outcome index is not used', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    // The heads sort against the job ids, so a plan through the (repo, number, head_sha) key reads them reversed.
    const first = claim(store, 5, 100, '2'.repeat(40))
    const second = claim(store, 5, 110, '1'.repeat(40))
    store.finish(second, 'done', 500, 0, false, undefined, outcome())
    store.finish(first, 'done', 500, 0, false, undefined, outcome())
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec('DROP INDEX jobs_by_outcome')
    raw.close()
    assert.deepEqual(
      store.listOutcomes('acme/api', 5).map((o) => o.jobId),
      [first, second],
    )
    store.close()
  })

  it('refuses an unknown outcome value in raw SQL through the CHECK constraint', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = claim(store, 1, 200)
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    assert.throws(
      () => raw.prepare("UPDATE jobs SET outcome = 'bogus' WHERE id = ?").run(id),
      /CHECK constraint/,
    )
    raw.close()
  })

  it('seeks through jobs_by_outcome for the lists of one pull request and for forgetting', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const plan = (sql: string, ...args: (string | number)[]): string =>
      JSON.stringify(raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args))
    const list = plan(LIST_OUTCOMES_SQL, 'a', 1)
    const forget = plan(FORGET_OUTCOMES_SQL, 5, 'a', 1)
    const stored = raw
      .prepare(`SELECT sql FROM sqlite_master WHERE name = 'jobs_by_outcome'`)
      .get() as { sql: string }
    raw.close()
    assert.match(stored.sql, /WHERE outcome IS NOT NULL AND outcome_forgotten_at IS NULL/)
    assert.match(list, /USING (COVERING )?INDEX jobs_by_outcome \(repo=\? AND number=\?\)/)
    assert.match(forget, /USING (COVERING )?INDEX jobs_by_outcome \(repo=\? AND number=\?\)/)
  })
})

describe('listPullJobs', () => {
  const head = (n: number): string => String(n).repeat(40).slice(0, 40)

  it("lists one pull request's jobs newest first, cut to the limit, and never another one's", async () => {
    const store = await openWatchStore(':memory:')
    const add = (number: number, n: number): void => {
      store.saveCheck(check({ number }), job({ number, headSha: head(n) }))
    }
    add(1, 1)
    add(2, 2)
    add(1, 3)
    add(3, 4)
    add(1, 5)
    const ids = (number: number, limit: number): number[] =>
      store.listPullJobs('acme/api', number, limit).map((j) => j.id)
    const all = ids(1, 100)
    assert.equal(all.length, 3)
    assert.deepEqual(
      all,
      [...all].sort((a, b) => b - a),
      'newest first',
    )
    assert.deepEqual(
      store.listPullJobs('acme/api', 1, 100).map((j) => j.headSha),
      [head(5), head(3), head(1)],
    )
    assert.deepEqual(ids(1, 2), all.slice(0, 2), 'cut to the limit, keeping the newest')
    assert.deepEqual(ids(1, 1), all.slice(0, 1))
    assert.equal(ids(2, 100).length, 1)
    assert.equal(ids(3, 100).length, 1)
    for (const number of [1, 2, 3]) {
      assert.ok(store.listPullJobs('acme/api', number, 100).every((j) => j.number === number))
    }
    assert.deepEqual(ids(4, 100), [])
    assert.deepEqual(store.listPullJobs('other/api', 1, 100), [])
    store.close()
  })

  it('answers nothing for a limit of 0 or less, and rounds a fraction down', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(), job({ headSha: head(1) }))
    store.saveCheck(check(), job({ headSha: head(2) }))
    assert.deepEqual(store.listPullJobs('acme/api', 1, 0), [])
    assert.deepEqual(store.listPullJobs('acme/api', 1, -5), [])
    assert.equal(store.listPullJobs('acme/api', 1, 1.9).length, 1)
    store.close()
  })

  it("reads one job's pass rows through the unique key on the job, not a table walk", async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const plan = JSON.stringify(raw.prepare(`EXPLAIN QUERY PLAN ${LIST_JOB_USAGE_SQL}`).all(1))
    raw.close()
    assert.match(plan, /USING (COVERING )?INDEX sqlite_autoindex_pass_usage_1 \(job_id=\?/)
    assert.doesNotMatch(plan, /SCAN pass_usage/)
  })

  it('seeks through an index on (repo, number) instead of scanning the table', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const plan = JSON.stringify(
      raw.prepare(`EXPLAIN QUERY PLAN ${LIST_PULL_JOBS_SQL}`).all('a', 1, 100),
    )
    raw.close()
    assert.match(plan, /USING (COVERING )?INDEX \w+ \(repo=\? AND number=\?/)
    assert.doesNotMatch(plan, /SCAN jobs/)
  })

  it("reads one pull request's notifications and history through their own indexes, not a table walk", async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const plan = (sql: string): string =>
      JSON.stringify(raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('a', 1, 100))
    const notifications = plan(LIST_PULL_NOTIFICATIONS_SQL)
    const events = plan(LIST_PULL_EVENTS_SQL)
    raw.close()
    assert.match(
      notifications,
      /USING (COVERING )?INDEX notifications_by_pull \(repo=\? AND number=\?/,
    )
    assert.doesNotMatch(notifications, /SCAN notifications/)
    assert.match(events, /USING (COVERING )?INDEX events_by_pull \(repo=\? AND number=\?/)
    assert.doesNotMatch(events, /SCAN events/)
  })
})

describe('changeMark', () => {
  it("changes with this connection's writes and another process's, and holds still when nothing is written", async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const other = await openWatchStore(path)
    const first = store.changeMark()
    assert.equal(store.changeMark(), first, 'reading changes nothing')
    store.saveCheck(check(), job())
    const afterOwn = store.changeMark()
    assert.notEqual(afterOwn, first, "this connection's own write")
    assert.equal(store.changeMark(), afterOwn)
    other.saveCheck(check({ number: 2 }), job({ number: 2 }))
    const afterOther = store.changeMark()
    assert.notEqual(afterOther, afterOwn, "another connection's write")
    assert.equal(store.changeMark(), afterOther)
    store.close()
    other.close()
  })
})

describe('the repository pins', () => {
  it('upgrades a version 8 database with its data intact and no pins', async () => {
    const path = join(dir, 'v8.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 8)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 8')
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'done', 'search', 1, 3, 1, 5, 6)`)
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(
      store.listJobs().map((j) => [j.state, j.findings, j.dry]),
      [['done', 3, true]],
    )
    assert.deepEqual(store.listPins(), [])
    assert.equal(store.getPin('acme/api'), null)
    store.close()
    const after = new DatabaseSync(path)
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    after.close()
  })

  it('upgrades a version 9 database: its jobs read as no re-review, and a flagged job is stored, counted and revived with its flag', async () => {
    const path = join(dir, 'v9.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 9)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 9')
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'queued', 'search', 0, NULL, 0, 5, 6)`)
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(
      store.listJobs().map((j) => j.rereview),
      [false],
    )
    assert.deepEqual(store.listRereviews(), [])
    const check = {
      repo: 'acme/api',
      number: 2,
      seenUpdatedAt: null,
      verdict: 'accepted' as const,
      reason: null,
      baseline: false,
      checkedAt: 9,
      fingerprint: null,
      detail: null,
    }
    const flagged = (head: string, rereview?: boolean) => ({
      repo: 'acme/api',
      number: 2,
      headSha: head.repeat(40),
      baseSha: 'b'.repeat(40),
      baseRef: 'main',
      title: 't',
      author: 'sam',
      via: 'user' as const,
      state: 'queued' as const,
      source: 'search' as const,
      ...(rereview === undefined ? {} : { rereview }),
    })
    store.saveCheck(check, flagged('c', true))
    store.saveCheck({ ...check, checkedAt: 10 }, flagged('d'))
    assert.deepEqual(
      store.listJobs().map((j) => [j.headSha[0], j.rereview]),
      [
        ['a', false],
        ['c', true],
        ['d', false],
      ],
    )
    assert.deepEqual(store.listRereviews(), [{ repo: 'acme/api', number: 2, count: 1 }])
    // the head comes back after being superseded: the job is revived and its flag follows the request
    store.saveCheck({ ...check, checkedAt: 11 }, flagged('c'))
    assert.deepEqual(store.listRereviews(), [])
    store.close()
  })

  it('a skip the watcher records after the owner reviewed (not requested) spares a queued re-review and drops an ordinary job', async () => {
    const store = await openWatchStore(':memory:')
    const check = (n: number, reason: 'not_requested' | 'teams_unreadable' | 'draft') => ({
      repo: 'acme/api',
      number: n,
      seenUpdatedAt: null,
      verdict: 'skipped' as const,
      reason,
      baseline: false,
      checkedAt: 9,
      fingerprint: null,
      detail: null,
    })
    const accept = (n: number, rereview: boolean) =>
      store.saveCheck(
        { ...check(n, 'draft'), verdict: 'accepted', reason: null },
        {
          repo: 'acme/api',
          number: n,
          headSha: String(n).repeat(40).slice(0, 40),
          baseSha: 'b'.repeat(40),
          baseRef: 'main',
          title: 't',
          author: 'sam',
          via: 'user',
          state: 'queued',
          source: 'search',
          rereview,
        },
      )
    accept(1, true)
    accept(2, true)
    accept(3, true)
    accept(4, false)
    store.saveCheck(check(1, 'not_requested'))
    store.saveCheck(check(2, 'teams_unreadable'))
    store.saveCheck(check(3, 'draft'))
    store.saveCheck(check(4, 'not_requested'))
    assert.deepEqual(
      store.listJobs().map((j) => [j.number, j.rereview, j.state, j.failure]),
      [
        [1, true, 'queued', null],
        [2, true, 'queued', null],
        [3, true, 'dropped', 'draft'],
        [4, false, 'dropped', 'not_requested'],
      ],
    )
    store.close()
  })

  it('keeps the first id: a later one, whatever it is, does not overwrite it', async () => {
    const store = await openWatchStore(':memory:')
    store.pinRepository('acme/api', '1234567', 100)
    store.pinRepository('acme/api', '7654321', 200)
    assert.equal(store.getPin('acme/api'), '1234567')
    assert.deepEqual(store.listPins(), [
      { repo: 'acme/api', repositoryId: '1234567', pinnedAt: 100 },
    ])
    store.pinRepository('acme/web', '42', 300)
    assert.deepEqual(
      store.listPins().map((p) => [p.repo, p.repositoryId]),
      [
        ['acme/api', '1234567'],
        ['acme/web', '42'],
      ],
    )
    store.close()
  })

  it('refuses an id that is not 1 to 20 digits and an empty name, writing nothing', async () => {
    const store = await openWatchStore(':memory:')
    for (const bad of ['', 'R_kgDOabc', '12 3', '1'.repeat(21), '-5']) {
      assert.throws(() => store.pinRepository('acme/api', bad, 1), StoreError, bad)
    }
    assert.throws(() => store.pinRepository('', '5', 1), StoreError)
    assert.deepEqual(store.listPins(), [])
    store.close()
  })

  it('reads a stored value that is not digits as unpinned, and never throws for what the file holds', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(
      `INSERT INTO repo_pins (repo, repository_id, pinned_at) VALUES ('acme/odd', 'oops', 5)`,
    )
    raw.close()
    assert.equal(store.getPin('acme/odd'), null)
    assert.deepEqual(store.listPins(), [{ repo: 'acme/odd', repositoryId: null, pinnedAt: 5 }])
    store.close()
  })

  it('shows pins through the read-only reader, and shows none for a file from before version 9', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.pinRepository('acme/api', '99', 1)
    store.close()
    const reader = await openWatchStateReadOnly(path)
    assert.deepEqual(reader.listPins(), [{ repo: 'acme/api', repositoryId: '99', pinnedAt: 1 }])
    reader.close()

    const { DatabaseSync } = await loadSqlite()
    const old = join(dir, 'v8.db')
    const raw = new DatabaseSync(old)
    for (const migration of MIGRATIONS.slice(0, 8)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 8')
    raw.close()
    const older = await openWatchStateReadOnly(old)
    assert.deepEqual(older.listPins(), [])
    older.close()
    const still = new DatabaseSync(old)
    assert.equal(
      (still.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      8,
    )
    still.close()
  })
})

describe('the approval record and the holds', () => {
  type Store = Awaited<ReturnType<typeof openWatchStore>>
  const HEAD = 'c'.repeat(40)
  const finished = (store: Store, number: number, hold: boolean | undefined): number => {
    store.saveCheck(check({ number }), job({ number, headSha: HEAD }))
    const claimed = store.claimNext(100)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', 200, 0, false, undefined, {
      kind: 'posted',
      reviewId: 4242,
      postedHead: HEAD,
      repositoryId: '5001',
      ...(hold === true ? { holdsApproval: true as const } : {}),
    })
    return claimed.id
  }

  it('is its own migration 13: migration 12 is as it was, and 15 only adds the unread column', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(MIGRATIONS.length, 30)
    assert.ok(!(MIGRATIONS[11] ?? '').includes('approval_'), 'the approval tables are not in 12')
    assert.ok((MIGRATIONS[12] ?? '').includes('approval_log'))
    assert.ok((MIGRATIONS[14] ?? '').includes('ADD COLUMN unread'))
    assert.ok(!(MIGRATIONS[13] ?? '').includes('unread'), 'the unread column is not in 14')
    store.close()
  })

  it('logs a head once: the first call logs, every later one says already, for exactly that head', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.logApproval('acme/api', 1, HEAD, 10), 'logged')
    assert.equal(store.logApproval('acme/api', 1, HEAD, 20), 'already')
    assert.equal(store.logApproval('acme/api', 1, 'd'.repeat(40), 20), 'logged', 'another head')
    assert.equal(store.logApproval('acme/api', 2, HEAD, 20), 'logged', 'another pull request')
    assert.equal(store.logApproval('acme/web', 1, HEAD, 20), 'logged', 'another repository')
    store.close()
  })

  it('keeps the record across a close and reopen, so a restart never approves a head twice', async () => {
    const path = join(dir, 'approvals.db')
    const first = await openWatchStore(path)
    assert.equal(first.logApproval('acme/api', 1, HEAD, 10), 'logged')
    first.close()
    const second = await openWatchStore(path)
    assert.equal(second.logApproval('acme/api', 1, HEAD, 20), 'already')
    second.close()
  })

  it('refuses a bad head, repository, number or time before writing anything', async () => {
    const store = await openWatchStore(':memory:')
    for (const [repo, number, head, at] of [
      ['acme/api', 1, 'abc', 10],
      ['acme/api', 1, HEAD.toUpperCase(), 10],
      ['', 1, HEAD, 10],
      ['acme/api', 0, HEAD, 10],
      ['acme/api', 1, HEAD, -1],
    ] as [string, number, string, number][]) {
      assert.throws(() => store.logApproval(repo, number, head, at))
    }
    assert.equal(
      store.logApproval('acme/api', 1, HEAD, 10),
      'logged',
      'nothing was written by the refusals',
    )
    store.close()
  })

  it('writes a hold with a posted outcome, in the same transaction, and only when asked', async () => {
    const store = await openWatchStore(':memory:')
    const held = finished(store, 1, true)
    finished(store, 2, undefined)
    assert.deepEqual(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER), [
      {
        jobId: held,
        kind: 'held',
        repo: 'acme/api',
        number: 1,
        headSha: HEAD,
        baseRef: 'main',
        repositoryId: '5001',
        heldAt: 200,
        nextCheckAt: 200,
        unread: false,
        minors: null,
        reviewId: 4242,
      },
    ])
    store.close()
  })

  it('remembers that a held review left files unread', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1, headSha: HEAD }))
    const claimed = store.claimNext(100)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', 200, 0, false, undefined, {
      kind: 'posted',
      reviewId: 4242,
      postedHead: HEAD,
      repositoryId: '5001',
      holdsApproval: true,
      heldUnread: true,
    })
    assert.equal(store.listApprovalHolds(null, 1000)[0]?.unread, true)
    store.close()
  })

  it('refuses a hold on any other outcome kind, and a hold that is not true', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1, headSha: HEAD }))
    const claimed = store.claimNext(100)
    assert.ok(claimed)
    for (const bad of [
      { kind: 'draft', holdsApproval: true },
      { kind: 'approved', holdsApproval: true },
      { kind: 'needs_you', holdsApproval: true },
      { kind: 'posted', holdsApproval: false },
    ] as const) {
      assert.throws(() =>
        store.finish(claimed.id, 'done', 200, 0, false, undefined, {
          reviewId: 1,
          postedHead: HEAD,
          repositoryId: '5001',
          ...bad,
        } as never),
      )
    }
    assert.deepEqual(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER), [])
    store.close()
  })

  it('lists open holds oldest first with a bound, and settles one for good', async () => {
    const store = await openWatchStore(':memory:')
    const a = finished(store, 1, true)
    const b = finished(store, 2, true)
    assert.deepEqual(
      store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).map((h) => h.jobId),
      [a, b],
    )
    assert.equal(store.listApprovalHolds(1, Number.MAX_SAFE_INTEGER).length, 1)
    assert.equal(
      store.listApprovalHolds(null, Number.MAX_SAFE_INTEGER).length,
      store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length,
      'no limit lists every due hold',
    )
    assert.throws(() => store.listApprovalHolds(0, Number.MAX_SAFE_INTEGER))
    store.settleApprovalHold(a, 300)
    store.settleApprovalHold(a, 400)
    assert.deepEqual(
      store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).map((h) => h.jobId),
      [b],
    )
    store.close()
  })

  it('records an approval over a held outcome: the kind, the review, the time and the notice, and settles the hold', async () => {
    const store = await openWatchStore(':memory:')
    const id = finished(store, 1, true)
    const notice: NewNotification = {
      kind: 'approved',
      jobId: id,
      repo: 'acme/api',
      number: 1,
      headSha: HEAD,
      title: 't',
      summary: null,
      counts: null,
      reviewId: '9001',
      condition: null,
      episode: null,
      dry: false,
      createdAt: 300,
    }
    assert.equal(store.recordApproval(id, 9001, 300, notice), true)
    const [o] = store.listOutcomes('acme/api', 1)
    assert.deepEqual(
      [o?.kind, o?.reviewId, o?.outcomeAt, o?.postedHead],
      ['approved', 9001, 300, HEAD],
    )
    assert.deepEqual(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER), [])
    assert.equal(store.listRecent(10).filter((n) => n.kind === 'approved').length, 1)
    assert.deepEqual(
      store.listOutcomePulls(10),
      [{ repo: 'acme/api', number: 1 }],
      'an approved outcome is listed for the head-move pass',
    )
    assert.equal(
      store.recordApproval(id, 9002, 400),
      false,
      'only a live posted outcome is promoted',
    )
    assert.equal(store.listOutcomes('acme/api', 1)[0]?.reviewId, 9001)
    store.close()
  })

  it('never claims the review the outcome already names (the kept draft) as the approval, but still settles the hold', async () => {
    const store = await openWatchStore(':memory:')
    const id = finished(store, 1, true)
    assert.equal(store.recordApproval(id, 4242, 300), false)
    assert.equal(store.listOutcomes('acme/api', 1)[0]?.kind, 'posted')
    assert.deepEqual(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER), [])
    const other = finished(store, 2, true)
    assert.equal(store.recordApproval(other, 4243, 300), true, 'another review id is promoted')
    store.close()
  })

  it('does not promote a forgotten or another kind of outcome, but still settles the hold', async () => {
    const store = await openWatchStore(':memory:')
    const id = finished(store, 1, true)
    store.forgetOutcomes('acme/api', 1, 250)
    assert.equal(store.recordApproval(id, 9001, 300), false)
    assert.deepEqual(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER), [])
    assert.deepEqual(store.listOutcomes('acme/api', 1), [])
    assert.throws(() => store.recordApproval(id, 0, 300))
    assert.throws(() => store.recordApproval(id, 1.5, 300))
    store.close()
  })

  it('a database at version 12, as main has it, gains the approval tables and keeps every job', async () => {
    const path = join(dir, 'v12-approval.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 12)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 12')
    raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at, outcome, review_id, posted_head, repository_id, outcome_at)
              VALUES ('acme/api', 1, '${HEAD}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'done', 'search', 1, 0, 0, 5, 6, 'posted', 77, '${HEAD}', '5001', 9)`)
    const before = raw.prepare('SELECT * FROM jobs').all()
    const tables = (db: InstanceType<typeof DatabaseSync>): string[] =>
      (
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE name IN ('approval_log', 'approval_holds')`,
          )
          .all() as { name: string }[]
      ).map((r) => r.name)
    assert.deepEqual(tables(raw), [])
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(
      store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId, o.approvalSettled]),
      [['posted', 77, false]],
    )
    assert.equal(store.logApproval('acme/api', 1, HEAD, 10), 'logged')
    store.close()
    const after = new DatabaseSync(path)
    assert.deepEqual(tables(after).sort(), ['approval_holds', 'approval_log'])
    const row = after.prepare('SELECT * FROM jobs').all()[0] as Record<string, unknown>
    assert.equal(row['approval_settled_at'], null)
    delete row['approval_settled_at']
    assert.equal(row['asked'], 0)
    delete row['asked']
    assert.equal(
      row['owner_requested'],
      1,
      'a job that is not a re-review passed the gate before it was saved',
    )
    delete row['owner_requested']
    assert.equal(row['request_spent'], 0)
    delete row['request_spent']
    assert.equal(row['entered_backlog'], 0)
    delete row['entered_backlog']
    assert.equal(row['revived_at'], null)
    delete row['revived_at']
    assert.deepEqual(row, before[0])
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    after.close()
  })

  it('writes an unconfirmed approval with a needs_you outcome, and refuses it on any other kind or beside a hold', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1 }), job({ number: 1, headSha: HEAD }))
    const claimed = store.claimNext(100)
    assert.ok(claimed)
    const base = { reviewId: 5, postedHead: HEAD, repositoryId: '5001' }
    for (const bad of [
      { kind: 'posted', unconfirmedApproval: true },
      { kind: 'draft', unconfirmedApproval: true },
      { kind: 'needs_you', unconfirmedApproval: false },
      { kind: 'needs_you', unconfirmedApproval: true, holdsApproval: true },
    ] as const) {
      assert.throws(() =>
        store.finish(claimed.id, 'done', 200, 0, false, undefined, { ...base, ...bad } as never),
      )
    }
    store.finish(claimed.id, 'done', 200, 0, false, undefined, {
      ...base,
      kind: 'needs_you',
      unconfirmedApproval: true,
    })
    assert.deepEqual(
      store.listApprovalHolds(10, 200).map((h) => [h.jobId, h.kind]),
      [[claimed.id, 'unconfirmed']],
    )
    // a needs_you outcome can be promoted by a found approval
    assert.equal(store.recordApproval(claimed.id, 6, 300), true)
    assert.deepEqual(
      store.listOutcomes('acme/api', 1).map((o) => [o.kind, o.reviewId]),
      [['approved', 6]],
    )
    store.close()
  })

  it('lists only the holds that are due, in due order, and a deferred one comes back when its time does', async () => {
    const store = await openWatchStore(':memory:')
    const a = finished(store, 1, true)
    const b = finished(store, 2, true)
    assert.deepEqual(
      store.listApprovalHolds(10, 199),
      [],
      'nothing is due before the hold was made',
    )
    assert.deepEqual(
      store.listApprovalHolds(10, 200).map((h) => h.jobId),
      [a, b],
    )
    store.deferApprovalHold(a, 900)
    assert.deepEqual(
      store.listApprovalHolds(10, 500).map((h) => h.jobId),
      [b],
    )
    assert.deepEqual(
      store.listApprovalHolds(10, 900).map((h) => h.jobId),
      [b, a],
      'due order: the one deferred is later',
    )
    assert.throws(() => store.listApprovalHolds(10, -1))
    assert.throws(() => store.deferApprovalHold(a, -5))
    store.close()
  })

  it('turns a held approval into an unconfirmed one, which stays open', async () => {
    const store = await openWatchStore(':memory:')
    const id = finished(store, 1, true)
    store.deferApprovalHold(id, 5_000)
    store.leaveApprovalUnconfirmed(id, 300)
    assert.deepEqual(
      store.listApprovalHolds(10, 300).map((h) => [h.jobId, h.kind, h.nextCheckAt]),
      [[id, 'unconfirmed', 300]],
    )
    store.settleApprovalHold(id, 400)
    store.leaveApprovalUnconfirmed(id, 500)
    assert.deepEqual(store.listApprovalHolds(10, 600), [], 'a settled hold is not reopened')
    store.close()
  })

  it('knows when a pull request has a hold whose approval may be live, due or not', async () => {
    const store = await openWatchStore(':memory:')
    const held = finished(store, 1, true)
    store.deferApprovalHold(held, 99_000)
    assert.equal(
      store.hasLiveApprovalHold('acme/api', 1),
      false,
      'held with no record: nothing posted yet',
    )
    store.logApproval('acme/api', 1, HEAD, 10)
    assert.equal(
      store.hasLiveApprovalHold('acme/api', 1),
      true,
      'held with its record, though not due',
    )
    assert.equal(store.hasLiveApprovalHold('ACME/API', 1), true, 'the repository in any case')
    assert.equal(store.hasLiveApprovalHold('acme/api', 2), false)
    const other = finished(store, 2, true)
    store.leaveApprovalUnconfirmed(other, 300)
    assert.equal(store.hasLiveApprovalHold('acme/api', 2), true, 'unconfirmed')
    store.settleApprovalHold(held, 400)
    store.settleApprovalHold(other, 400)
    assert.equal(store.hasLiveApprovalHold('acme/api', 1), false, 'settled')
    assert.equal(store.hasLiveApprovalHold('acme/api', 2), false, 'settled')
    store.close()
  })

  it('knows which heads have an approval record, and keeps a withdrawn approval marked', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.approvalLogged('acme/api', 1, HEAD), false)
    store.logApproval('acme/api', 1, HEAD, 10)
    assert.equal(store.approvalLogged('acme/api', 1, HEAD), true)
    assert.equal(store.approvalLogged('acme/api', 1, 'd'.repeat(40)), false)
    assert.equal(store.approvalLogged('acme/api', 2, HEAD), false)
    assert.throws(() => store.approvalLogged('acme/api', 1, 'abc'))
    const id = finished(store, 3, undefined)
    assert.equal(store.listOutcomes('acme/api', 3)[0]?.approvalSettled, false)
    store.markApprovalSettled(id, 50)
    store.markApprovalSettled(id, 60)
    assert.equal(store.listOutcomes('acme/api', 3)[0]?.approvalSettled, true)
    store.close()
  })

  it('the owner’s switch is a stored value: unset is on, off is kept, and a damaged value is not on', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.getState().approvalsOff, false)
    store.patchState({ approvalsOff: true })
    assert.equal(store.getState().approvalsOff, true)
    store.patchState({ approvalsOff: false })
    assert.equal(store.getState().approvalsOff, false)
    store.close()
  })
})

describe('review records, questions and retention rows (migration 14)', () => {
  const HEAD14 = 'a'.repeat(40)
  const record = (over: Partial<NewReviewRecord> = {}): NewReviewRecord => ({
    jobId: 1,
    repo: 'acme/api',
    number: 7,
    headSha: HEAD14,
    baseSha: 'b'.repeat(40),
    gate: 'REVISE',
    reasons: ['surviving_finding'],
    findingsText: '[major] src/a.ts:11\ntitle f0\nbody f0',
    findings: [
      {
        id: 'f0',
        severity: 'major',
        category: 'correctness',
        file: 'src/a.ts',
        line: 11,
        endLine: null,
        text: 'title f0\nbody f0',
        kept: true,
        lens: 'correctness',
        verdict: 'confirmed',
      },
    ],
    draftText: 'the draft',
    coverage: { readInFull: ['src/a.ts'], diffOnly: ['src/b.ts'], deleted: [], binary: [] },
    lenses: [{ lens: 'correctness', ran: true, findings: 1, why: null }],
    postedKind: 'draft',
    reviewId: 4242,
    model: 'claude-opus-5-5',
    costUsd: 0.5,
    costPartial: true,
    inputTokens: 3,
    outputTokens: 4,
    cacheReadTokens: 5,
    cacheWriteTokens: 6,
    createdAt: 1000,
    ...over,
  })
  const tableNames = (raw: { prepare(sql: string): { all(): unknown[] } }): string[] =>
    (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
      .map((r) => r.name)
      .sort()

  it('is migration 14 and the three tables are in it alone', () => {
    assert.equal(MIGRATIONS.length, 30)
    for (const name of ['review_records', 'chat_turns', 'pull_retention']) {
      assert.ok((MIGRATIONS[13] ?? '').includes(`CREATE TABLE ${name}`))
      assert.ok(!MIGRATIONS.slice(0, 13).join('\n').includes(name))
      assert.ok(!MIGRATIONS.slice(14, 21).join('\n').includes(name))
    }
    assert.match(
      MIGRATIONS[21] ?? '',
      /^\s*CREATE UNIQUE INDEX chat_turns_one_pending ON chat_turns \(repo, number\)/,
    )
  })

  it('upgrades a version 13 database to the current version, keeping its rows, with the three tables empty and indexed', async () => {
    const path = join(dir, 'v13.db')
    const { DatabaseSync } = await loadSqlite()
    const old = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 13)) old.exec(migration)
    old.exec('PRAGMA user_version = 13')
    old.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at)
              VALUES ('acme/api', 2, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'done', 'search', 1, 3, 0, 5, 6)`)
    assert.ok(!tableNames(old).includes('review_records'))
    old.close()

    const store = await openWatchStore(path)
    assert.equal(store.listJobs()[0]?.findings, 3)
    assert.equal(store.listReviewRecords('acme/api', 2).length, 0)
    assert.deepEqual(store.listPullRetention(), [])
    store.close()

    const raw = new DatabaseSync(path)
    assert.equal(
      (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    assert.ok(
      ['chat_turns', 'pull_retention', 'review_records'].every((t) => tableNames(raw).includes(t)),
    )
    const indexes = (
      raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as { name: string }[]
    ).map((r) => r.name)
    for (const name of ['review_records_by_pull', 'chat_turns_by_pull', 'chat_turns_by_state']) {
      assert.ok(indexes.includes(name), name)
    }
    assert.deepEqual(
      (raw.prepare('SELECT COUNT(*) AS n FROM chat_turns').get() as { n: number }).n,
      0,
    )
    raw.close()
    ;(await openWatchStore(path)).close() // a second open runs nothing and does not fail
    const again = new DatabaseSync(path)
    assert.equal(
      (again.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    again.close()
  })

  it('chat_turns holds only the five states, and the (state, id) read uses its index', async () => {
    const path = join(dir, 'turns.db')
    ;(await openWatchStore(path)).close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const insert = (state: string, number: number): void =>
      raw.exec(`INSERT INTO chat_turns (repo, number, head_sha, state, question, asked_at, asked_from)
                VALUES ('acme/api', ${number}, '${HEAD14}', '${state}', 'q', 1, 'command')`)
    // a pull request may hold one pending turn, so each pending state gets its own
    for (const [at, state] of ['asked', 'running', 'answered', 'failed', 'cancelled'].entries()) {
      insert(state, at + 1)
    }
    assert.throws(() => insert('lost', 9))
    const plan = (
      raw
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM chat_turns WHERE state = 'asked' ORDER BY id LIMIT 1`,
        )
        .all() as {
        detail: string
      }[]
    )
      .map((r) => r.detail)
      .join(' ')
    assert.match(plan, /chat_turns_by_state/)
    raw.close()
  })

  it('saves a record and its retention row in one step, and reads every field back', async () => {
    const store = await openWatchStore(':memory:')
    store.saveReviewRecord(record())
    assert.deepEqual(store.getLatestReviewRecord('acme/api', 7), record())
    assert.deepEqual(store.listPullRetention(), [
      { repo: 'acme/api', number: 7, closedAt: null, checkedAt: null },
    ])
    store.close()
  })

  it('says so when the stored findings cannot be read, and not when there are none', async () => {
    const path = join(dir, 'findings.db')
    const store = await openWatchStore(path)
    store.saveReviewRecord(record({ jobId: 1, findings: [] }))
    store.saveReviewRecord(record({ jobId: 2, number: 8 }))
    store.saveReviewRecord(record({ jobId: 3, number: 9 }))
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(`UPDATE review_records SET findings = '{not json' WHERE job_id = 2`)
    raw.exec(`UPDATE review_records SET findings = '{"a":1}' WHERE job_id = 3`)
    raw.close()
    assert.equal(store.getLatestReviewRecord('acme/api', 7)?.findingsUnreadable, undefined)
    for (const n of [8, 9]) {
      const damaged = store.getLatestReviewRecord('acme/api', n)
      assert.equal(damaged?.findingsUnreadable, true)
      assert.deepEqual(damaged?.findings, [])
    }
    store.close()
  })

  it('keeps one retention row per pull request, and a second record does not reset it', async () => {
    const path = join(dir, 'retention.db')
    const store = await openWatchStore(path)
    store.saveReviewRecord(record({ jobId: 1 }))
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(
      `UPDATE pull_retention SET closed_at = 50, checked_at = 60 WHERE repo = 'acme/api' AND number = 7`,
    )
    store.saveReviewRecord(record({ jobId: 2, createdAt: 2000 }))
    assert.deepEqual(store.listPullRetention(), [
      { repo: 'acme/api', number: 7, closedAt: 50, checkedAt: 60 },
    ])
    raw.close()
    store.close()
  })

  it('returns the newest record, lists newest first, and keeps pull requests apart', async () => {
    const store = await openWatchStore(':memory:')
    store.saveReviewRecord(record({ jobId: 1, createdAt: 1000, headSha: 'a'.repeat(40) }))
    store.saveReviewRecord(record({ jobId: 2, createdAt: 3000, headSha: 'c'.repeat(40) }))
    store.saveReviewRecord(record({ jobId: 3, createdAt: 2000, headSha: 'd'.repeat(40) }))
    store.saveReviewRecord(record({ jobId: 4, number: 8, createdAt: 9000 }))
    assert.equal(store.getLatestReviewRecord('acme/api', 7)?.jobId, 2)
    assert.deepEqual(
      store.listReviewRecords('acme/api', 7).map((r) => r.jobId),
      [2, 3, 1],
    )
    assert.equal(store.getLatestReviewRecord('acme/api', 99), null)
    assert.deepEqual(store.listReviewRecords('acme/web', 7), [])
    store.close()
  })

  it('reads the job and findings of the newest record only, and null when a pull request has none', async () => {
    const store = await openWatchStore(':memory:')
    const finding = (id: string, kept: boolean) => ({ ...record().findings[0]!, id, kept })
    store.saveReviewRecord(
      record({
        jobId: 1,
        createdAt: 1000,
        findings: [finding('old', true)],
        draftText: 'old draft',
      }),
    )
    store.saveReviewRecord(
      record({
        jobId: 2,
        createdAt: 3000,
        findings: [finding('new', true), finding('refuted', false)],
        draftText: 'x'.repeat(10_000),
      }),
    )
    store.saveReviewRecord(record({ jobId: 3, createdAt: 2000, findings: [finding('mid', true)] }))
    store.saveReviewRecord(record({ jobId: 4, number: 8, createdAt: 9000 }))
    const found = store.getLatestRecordFindings('acme/api', 7)
    assert.deepEqual(Object.keys(found ?? {}).sort(), ['findings', 'jobId'])
    assert.equal(found?.jobId, 2)
    assert.deepEqual(
      found?.findings.map((f) => [f.id, f.kept]),
      [
        ['new', true],
        ['refuted', false],
      ],
    )
    assert.equal(found?.jobId, store.getLatestReviewRecord('acme/api', 7)?.jobId)
    assert.equal(store.getLatestRecordFindings('acme/api', 99), null)
    store.close()
  })

  it('reads the newest record by its pull request index, selecting two columns and sorting nothing', async () => {
    assert.match(LATEST_RECORD_FINDINGS_SQL, /^SELECT job_id, findings FROM review_records/)
    const path = join(dir, 'latest.db')
    ;(await openWatchStore(path)).close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const plan = (
      raw.prepare(`EXPLAIN QUERY PLAN ${LATEST_RECORD_FINDINGS_SQL}`).all('acme/api', 7) as {
        detail: string
      }[]
    )
      .map((r) => r.detail)
      .join(' ')
    assert.match(plan, /SEARCH review_records USING INDEX review_records_by_pull/)
    assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/)
    raw.close()
  })

  it("reads the newest record of any pull request of a repository for the files its review read: it seeks by the repository's index and accepts a sort of that repository's records", async () => {
    const store = await openWatchStore(':memory:')
    const memory = {
      tip: 'a'.repeat(40),
      files: [{ kind: 'agents' as const, status: 'used' as const }],
    }
    const coverage = { readInFull: [], diffOnly: [], deleted: [], binary: [] }
    store.saveReviewRecord(
      record({
        jobId: 1,
        number: 7,
        createdAt: 1000,
        coverage: { ...coverage, repoMemory: memory },
      }),
    )
    store.saveReviewRecord(record({ jobId: 2, number: 8, createdAt: 3000, coverage }))
    store.saveReviewRecord(
      record({
        jobId: 3,
        number: 9,
        createdAt: 2000,
        coverage: { ...coverage, repoMemory: memory },
      }),
    )
    assert.deepEqual(store.getLatestRepoMemory('acme/api'), {
      number: 8,
      createdAt: 3000,
      repoMemory: undefined,
    })
    store.saveReviewRecord(
      record({
        jobId: 4,
        number: 9,
        createdAt: 4000,
        coverage: { ...coverage, repoMemory: memory },
      }),
    )
    assert.deepEqual(store.getLatestRepoMemory('acme/api'), {
      number: 9,
      createdAt: 4000,
      repoMemory: memory,
    })
    assert.equal(store.getLatestRepoMemory('acme/web'), null)
    store.close()
    const path = join(dir, 'repo-memory.db')
    ;(await openWatchStore(path)).close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const plan = (
      raw.prepare(`EXPLAIN QUERY PLAN ${LATEST_REPO_MEMORY_SQL}`).all('acme/api') as {
        detail: string
      }[]
    )
      .map((r) => r.detail)
      .join(' ')
    assert.match(plan, /SEARCH review_records USING INDEX review_records_by_pull \(repo=\?\)/)
    raw.close()
  })

  it('replaces the record of a job reviewed again, and refuses a second record of any other job', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 7 }), job({ number: 7 }))
    const first = store.claimNext(10)!
    store.finish(first.id, 'done', 11, 0, false)
    store.saveReviewRecord(record({ jobId: first.id }))
    assert.throws(() => store.saveReviewRecord(record({ jobId: first.id, draftText: 'other' })))
    assert.equal(store.getLatestReviewRecord('acme/api', 7)?.draftText, 'the draft')
    assert.equal(store.requestReview('acme/api', 7, 20), 'again')
    store.saveReviewRecord(record({ jobId: first.id, draftText: 'other' }))
    assert.equal(store.listReviewRecords('acme/api', 7).length, 1)
    assert.equal(store.getLatestReviewRecord('acme/api', 7)?.draftText, 'other')
    store.close()
  })

  it('refuses a second record for a head-move re-review job that was never asked for again', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 7, checkedAt: 1 }), job({ number: 7, headSha: 'a'.repeat(40) }))
    store.saveCheck(
      check({ number: 7, checkedAt: 2 }),
      job({ number: 7, headSha: 'b'.repeat(40), rereview: true }),
    )
    const rereview = store.listJobs().find((j) => j.headSha[0] === 'b')!
    assert.deepEqual([rereview.rereview, rereview.asked], [true, 0])
    store.saveReviewRecord(record({ jobId: rereview.id, number: 7, headSha: 'b'.repeat(40) }))
    assert.throws(() =>
      store.saveReviewRecord(
        record({ jobId: rereview.id, number: 7, headSha: 'b'.repeat(40), draftText: 'other' }),
      ),
    )
    assert.equal(store.listReviewRecords('acme/api', 7).length, 1)
    store.close()
  })

  it('writes nothing for an invalid record', async () => {
    const store = await openWatchStore(':memory:')
    store.saveReviewRecord(record())
    assert.throws(() => store.saveReviewRecord(record({ jobId: 5, headSha: 'abc' })))
    assert.throws(() => store.saveReviewRecord(record({ jobId: 6, gate: 'MAYBE' as 'PASS' })))
    assert.throws(() => store.saveReviewRecord(record({ jobId: 7, number: 0 })))
    assert.equal(store.listReviewRecords('acme/api', 7).length, 1)
    assert.equal(store.listPullRetention().length, 1)
    store.close()
  })

  it('writes the record and the retention row together: when the second fails the first is not kept', async () => {
    const path = join(dir, 'atomic.db')
    const store = await openWatchStore(path)
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec('DROP TABLE pull_retention')
    assert.throws(() => store.saveReviewRecord(record()))
    assert.deepEqual(store.listReviewRecords('acme/api', 7), [])
    raw.close()
    store.close()
  })

  it('keeps when a pull request’s head was first seen, and a different head restarts it', async () => {
    const store = await openWatchStore(':memory:')
    const HEAD = 'c'.repeat(40)
    const other = 'd'.repeat(40)
    assert.equal(store.headSeenAt('acme/api', 1, HEAD), null)
    assert.equal(store.noteHeadSeen('acme/api', 1, HEAD, 100), 100)
    assert.equal(store.noteHeadSeen('acme/api', 1, HEAD, 900), 100)
    assert.equal(store.headSeenAt('acme/api', 1, HEAD), 100)
    assert.equal(store.headSeenAt('acme/api', 1, other), null)
    assert.equal(store.noteHeadSeen('acme/api', 1, other, 900), 900)
    assert.equal(store.headSeenAt('acme/api', 1, HEAD), null)
    assert.equal(store.noteHeadSeen('acme/api', 2, HEAD, 50), 50)
    store.close()
  })
})

describe('what Home reads of the last day (migration 20)', () => {
  const seed = async (): Promise<{
    store: Awaited<ReturnType<typeof openWatchStore>>
    raw: InstanceType<Awaited<ReturnType<typeof loadSqlite>>['DatabaseSync']>
  }> => {
    const path = join(dir, 'home.db')
    const store = await openWatchStore(path)
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    const job = (
      id: number,
      created: number,
      asked: number,
      updated: number,
      extra: { state?: string; dry?: number; promoted?: number; backlog?: number } = {},
    ): void =>
      raw.exec(`INSERT INTO jobs (id, repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, dry, asked, promoted, entered_backlog, created_at, updated_at)
        VALUES (${id}, 'acme/api', ${id}, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', '${extra.state ?? 'done'}', 'search', 1, ${extra.dry ?? 0}, ${asked}, ${extra.promoted ?? 0}, ${extra.backlog ?? 0}, ${created}, ${updated})`)
    job(1, 1000, 0, 4000)
    job(2, 5000, 0, 8000)
    job(3, 9000, 0, 9100, { state: 'failed' })
    job(4, 9500, 1, 9900)
    // Found at the first start, promoted by the owner and reviewed since: not a request found, and not a wait.
    job(5, 6000, 0, 9950, { promoted: 1, backlog: 1 })
    // A dry run is not a review.
    job(6, 7000, 0, 9960, { dry: 1 })
    return { store, raw }
  }

  it('lists when jobs were created in the window, leaving out every job that entered as backlog', async () => {
    const { store, raw } = await seed()
    assert.deepEqual(store.listArrivals(5000), [5000, 7000, 9000, 9500])
    assert.deepEqual(store.listArrivals(20000), [])
    raw.close()
    store.close()
  })

  it('marks a job still in the backlog when an older database is upgraded, and no other', async () => {
    const path = join(dir, 'v19.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 19)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 19')
    for (const [id, state] of [
      [1, 'backlog'],
      [2, 'queued'],
    ] as const) {
      raw.exec(`INSERT INTO jobs (id, repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, dry, created_at, updated_at)
        VALUES (${id}, 'acme/api', ${id}, '${'a'.repeat(40)}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', '${state}', 'search', 0, 0, 5, 5)`)
    }
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(store.listArrivals(0), [5])
    store.close()
  })

  it('lists jobs finished done, dry runs left out, with the wait from each job being created to its start and none for a job asked for or promoted', async () => {
    const { store, raw } = await seed()
    // jobs 1 and 2 recorded their start; a job with none has no known wait
    for (const [id, at] of [
      [1, 1500],
      [2, 7000],
    ])
      raw.exec(`INSERT INTO events (at, kind, repo, number, head_sha, detail)
        SELECT ${at}, 'review_started', repo, number, head_sha, '${REVIEW_STARTED}' FROM jobs WHERE id = ${id}`)
    assert.deepEqual(store.listFinishedReviews(0), [
      { at: 4000, waitMs: 500 },
      { at: 8000, waitMs: 2000 },
      { at: 9900, waitMs: null },
      { at: 9950, waitMs: null },
    ])
    assert.deepEqual(store.listFinishedReviews(8001), [
      { at: 9900, waitMs: null },
      { at: 9950, waitMs: null },
    ])
    raw.close()
    store.close()
  })

  it('counts the wait of a dry-run job queued again from its revival, not from the day it was found', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check({ number: 1, checkedAt: 1000 }), job({ number: 1 }))
    const claimed = store.claimNext(1100)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', 1200, 1, true)
    assert.equal(store.requeueDryReviews(50_000), 1)
    assert.equal(store.claimNext(50_100)?.id, claimed.id)
    const { repo, number, headSha } = claimed
    store.addEvent(
      { kind: 'review_started', repo, number, headSha, detail: REVIEW_STARTED },
      53_000 - 100,
    )
    store.finish(claimed.id, 'done', 53_000, 1, false)
    const [review] = store.listFinishedReviews(0)
    assert.deepEqual(review, { at: 53_000, waitMs: 2900 })
    store.close()
  })

  it('counts notifications about pull requests by kind, leaving out dry runs, reminders and notices about PRowlet', async () => {
    const store = await openWatchStore(':memory:')
    const raise = (over: Partial<NewNotification>, n: number): void => {
      store.raiseNotification({
        kind: 'approved',
        jobId: null,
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
        createdAt: 5000,
        ...over,
      })
    }
    raise({ kind: 'approved' }, 1)
    raise({ kind: 'approved', createdAt: 100 }, 2)
    raise({ kind: 'posted' }, 3)
    raise({ kind: 'failed', summary: 'x' }, 4)
    raise({ kind: 'approved', dry: true }, 5)
    raise({ kind: 'needs_you', repo: null, number: null, title: 'PRowlet', episode: 'e1' }, 6)
    raise({ kind: 'reminder' }, 7)
    assert.deepEqual(store.countNotificationsSince(1000), {
      draft_ready: 0,
      needs_you: 0,
      no_findings: 0,
      approved: 1,
      posted: 1,
      requested: 0,
      failed: 1,
    })
    assert.equal(store.countNotificationsSince(0).approved, 2)
    store.close()
  })

  it('lists the notifications of one kind newest first, with the same rows the count counts and none a count leaves out', async () => {
    const store = await openWatchStore(':memory:')
    const raise = (over: Partial<NewNotification>, n: number): void => {
      store.raiseNotification({
        kind: 'posted',
        jobId: null,
        repo: 'acme/api',
        number: n,
        headSha: null,
        title: `t${n}`,
        summary: null,
        counts: null,
        reviewId: null,
        condition: null,
        episode: null,
        dry: false,
        createdAt: 5000 + n,
        ...over,
      })
    }
    raise({}, 1)
    raise({}, 2)
    raise({}, 3)
    raise({ createdAt: 100 }, 4)
    raise({ dry: true }, 5)
    raise({ kind: 'approved' }, 6)
    raise({ repo: null, number: null, title: 'PRowlet', episode: 'e1' }, 7)
    raise({ kind: 'reminder' }, 8)
    const posted = store.listNotificationsOfKindSince('posted', 1000, 10)
    assert.deepEqual(
      posted.map((n) => n.number),
      [3, 2, 1],
    )
    assert.equal(posted.length, store.countNotificationsSince(1000).posted)
    assert.deepEqual(
      store.listNotificationsOfKindSince('posted', 1000, 2).map((n) => n.number),
      [3, 2],
    )
    assert.deepEqual(
      store.listNotificationsOfKindSince('approved', 1000, 10).map((n) => n.number),
      [6],
    )
    assert.deepEqual(store.listNotificationsOfKindSince('failed', 1000, 10), [])
    store.close()
  })

  it('reads each of the three by an index, not by walking the table', async () => {
    const { store, raw } = await seed()
    const plan = (sql: string, ...args: (number | string)[]): string =>
      (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[])
        .map((r) => r.detail)
        .join(' ')
    const arrivals = plan(LIST_ARRIVALS_SQL, 0)
    assert.match(arrivals, /SEARCH jobs USING INDEX jobs_by_created/)
    assert.doesNotMatch(arrivals, /TEMP B-TREE|SCAN/)
    const finished = plan(LIST_FINISHED_REVIEWS_SQL, 0)
    assert.match(finished, /SEARCH j USING INDEX jobs_by_finish/)
    assert.doesNotMatch(finished, /TEMP B-TREE|SCAN/)
    // The count groups by kind, so its one temporary tree is the GROUP BY's; the rows are found by the index.
    const counted = plan(COUNT_NOTIFICATIONS_SQL, 0)
    assert.match(counted, /SEARCH notifications USING INDEX notifications_by_time/)
    assert.doesNotMatch(counted, /SCAN/)
    assert.equal((counted.match(/TEMP B-TREE/g) ?? []).length, 1)
    // A list of one kind follows the same index, in the order it is read, so no sort is made.
    const listed = plan(LIST_KIND_SINCE_SQL, 0, 'posted', 0, 10)
    assert.match(listed, /SEARCH notifications USING INDEX notifications_by_time/)
    assert.doesNotMatch(listed, /SCAN|TEMP B-TREE/)
    // Finished rows by repository: the rows are found by the time index; the GROUP BY's own tree is the only one.
    const byRepo = plan(COUNT_FINISHED_BY_REPO_SQL, 0)
    assert.match(byRepo, /SEARCH notifications USING INDEX notifications_by_time/)
    assert.doesNotMatch(byRepo, /SCAN/)
    assert.equal((byRepo.match(/TEMP B-TREE/g) ?? []).length, 1)
    raw.close()
    store.close()
  })
})
