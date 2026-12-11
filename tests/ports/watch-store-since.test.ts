// What the window's "Now" column reads from the store: the pull state kept on the `head_seen` row (migration 21) and
// `pullSince`, the row with the pull request's newest jobs.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, StoreError, openWatchStore } from '../../src/ports/watch-store.js'

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

function job(number: number, head: string, over: Partial<NewJob> = {}): NewJob {
  return {
    repo: 'acme/api',
    number,
    headSha: head,
    baseSha: 'c'.repeat(40),
    baseRef: 'main',
    title: 'a title',
    author: 'sam',
    via: 'user',
    state: 'queued',
    source: 'search',
    ...over,
  }
}

function saveJob(number: number, head: string, over: Partial<NewJob> = {}): void {
  store.saveCheck(
    {
      repo: 'acme/api',
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: 1,
      fingerprint: null,
      detail: null,
    },
    job(number, head, over),
  )
}

describe('the pull state on head_seen (migration 21)', () => {
  it('adds the two columns after the last migration, to a database from the version before, keeping its rows', async () => {
    assert.ok(MIGRATIONS[20]?.includes('pull_state'))
    assert.ok(!MIGRATIONS.slice(0, 20).join('\n').includes('pull_state'))
    const { DatabaseSync } = await loadSqlite()
    const old = new DatabaseSync(':memory:')
    for (const migration of MIGRATIONS.slice(0, 20)) old.exec(migration)
    old.exec('PRAGMA user_version = 20')
    old.exec(
      `INSERT INTO head_seen (repo, number, head_sha, first_seen_at, last_read_at) VALUES ('acme/api', 7, '${A}', 100, 200)`,
    )
    old.exec(MIGRATIONS[20] as string)
    const row = old.prepare('SELECT * FROM head_seen').get() as Record<string, unknown>
    assert.deepEqual(
      { ...row },
      {
        repo: 'acme/api',
        number: 7,
        head_sha: A,
        first_seen_at: 100,
        last_read_at: 200,
        pull_state: null,
        state_at: null,
      },
    )
    assert.throws(() => old.exec(`UPDATE head_seen SET pull_state = 'draft'`))
    old.close()
  })

  it('keeps the state with the time of the read, and a call without a state leaves it alone', () => {
    store.noteHeadSeen('Acme/Api', 1, A, 100, 'open')
    assert.deepEqual(store.pullSince('acme/api', 1).seen, {
      head: A,
      lastReadAt: 100,
      state: 'open',
      stateAt: 100,
    })
    store.noteHeadSeen('acme/api', 1, A, 200)
    assert.deepEqual(
      [store.pullSince('acme/api', 1).seen?.state, store.pullSince('acme/api', 1).seen?.stateAt],
      ['open', 100],
    )
    store.noteHeadSeen('acme/api', 1, A, 300, 'merged')
    assert.deepEqual(
      [store.pullSince('acme/api', 1).seen?.state, store.pullSince('acme/api', 1).seen?.stateAt],
      ['merged', 300],
    )
  })

  it('a different head replaces the head and takes the new state; without one it keeps the old state', () => {
    store.noteHeadSeen('acme/api', 2, A, 100, 'open')
    store.noteHeadSeen('acme/api', 2, B, 200)
    assert.deepEqual(
      [
        store.pullSince('acme/api', 2).seen?.head,
        store.pullSince('acme/api', 2).seen?.state,
        store.pullSince('acme/api', 2).seen?.stateAt,
      ],
      [B, 'open', 100],
    )
    store.noteHeadSeen('acme/api', 2, A, 300, 'closed')
    assert.equal(store.pullSince('acme/api', 2).seen?.state, 'closed')
  })

  it('a pull request first noted by a read that failed has the empty head and no state', () => {
    store.noteRead('acme/api', 3, 50)
    assert.deepEqual(store.pullSince('acme/api', 3).seen, {
      head: '',
      lastReadAt: 50,
      state: null,
      stateAt: null,
    })
  })

  it('refuses a state that is not open, closed or merged, and stores nothing', () => {
    assert.throws(
      () => store.noteHeadSeen('acme/api', 4, A, 100, 'draft' as never),
      (e: unknown) => e instanceof StoreError,
    )
    assert.equal(store.pullSince('acme/api', 4).seen, null)
  })

  it('has no row, and no jobs, for a pull request it never saw', () => {
    assert.deepEqual(store.pullSince('acme/api', 99), { seen: null, jobs: [] })
  })
})

describe('pullSince: the pull request’s newest jobs', () => {
  it('lists them newest first with the outcome, whether it is a re-review and whether its approval was settled', () => {
    saveJob(5, A)
    const first = store.claimNext(10)
    assert.ok(first)
    store.finish(first.id, 'done', 20, 1, false, undefined, {
      kind: 'approved',
      reviewId: 4,
      postedHead: A,
      repositoryId: '1',
    })
    store.markApprovalSettled(first.id, 30)
    saveJob(5, B, { rereview: true })
    const jobs = store.pullSince('acme/api', 5).jobs
    assert.deepEqual(
      jobs.map((j) => [j.id, j.headSha, j.rereview, j.dry, j.state, j.outcome, j.approvalSettled]),
      [
        [first.id + 1, B, true, false, 'queued', null, false],
        [first.id, A, false, false, 'done', 'approved', true],
      ],
    )
  })

  it('still shows an outcome that was forgotten (the pull request closed)', () => {
    saveJob(6, A)
    const claimed = store.claimNext(10)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', 20, 1, false, undefined, {
      kind: 'posted',
      reviewId: 4,
      postedHead: A,
      repositoryId: '1',
    })
    store.forgetOutcomes('acme/api', 6, 40)
    assert.deepEqual(store.listOutcomes('acme/api', 6), [])
    assert.equal(store.pullSince('acme/api', 6).jobs[0]?.outcome, 'posted')
  })

  it('reads one pull request only, and at most 20 jobs', () => {
    for (let i = 0; i < 22; i++) saveJob(7, i.toString(16).padStart(40, '0'))
    saveJob(8, A)
    assert.equal(store.pullSince('acme/api', 7).jobs.length, 20)
    assert.equal(store.pullSince('acme/api', 8).jobs.length, 1)
  })

  it('tells a dry run from a live job', () => {
    saveJob(9, A)
    const claimed = store.claimNext(10)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', 20, 0, true)
    assert.equal(store.pullSince('acme/api', 9).jobs[0]?.dry, true)
    saveJob(12, A)
    assert.equal(store.pullSince('acme/api', 12).jobs[0]?.dry, false)
  })

  it('always carries the row’s own job, even with more than 20 newer jobs, and never another pull request’s', () => {
    saveJob(10, A)
    const own = store.pullSince('acme/api', 10).jobs[0]?.id as number
    store.markApprovalSettled(own, 5)
    for (let i = 1; i <= 25; i++) saveJob(10, i.toString(16).padStart(40, 'c'))
    const plain = store.pullSince('acme/api', 10)
    assert.equal(plain.jobs.length, 20)
    assert.ok(!plain.jobs.some((j) => j.id === own), 'the newest 20 do not reach it')
    const withOwn = store.pullSince('acme/api', 10, own)
    assert.equal(withOwn.jobs.length, 21)
    assert.equal(withOwn.jobs.find((j) => j.id === own)?.approvalSettled, true)
    saveJob(11, A)
    assert.equal(
      store.pullSince('acme/api', 11, own).jobs.some((j) => j.id === own),
      false,
    )
    assert.equal(store.pullSince('acme/api', 10, 999_999).jobs.length, 20)
  })
})
