// The store's part of the push follow-up: the first-seen and last-read times of a head, the order the head-move pass
// reads pull requests in, the proof that the owner's request stands behind a job, and what a database from before that
// proof reads as.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { NewJob, OutcomeKind, WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, openWatchStore } from '../../src/ports/watch-store.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-followup-store-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const A = 'a'.repeat(40)
const B = 'b'.repeat(40)

const check = (number: number, at: number) => ({
  repo: 'acme/api',
  number,
  seenUpdatedAt: null,
  verdict: 'accepted' as const,
  reason: null,
  baseline: false,
  checkedAt: at,
  fingerprint: null,
  detail: null,
})
const job = (number: number, head: string, over: Partial<NewJob> = {}): NewJob => ({
  repo: 'acme/api',
  number,
  headSha: head,
  baseSha: 'd'.repeat(40),
  baseRef: 'main',
  title: 't',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
  ...over,
})

/** A finished review with an outcome of `kind` at time `at`. */
function finish(
  store: WatchStore,
  number: number,
  head: string,
  at: number,
  kind: OutcomeKind,
): number {
  store.saveCheck(check(number, at), job(number, head))
  const claimed = store.claimNext(at)
  assert.ok(claimed)
  store.finish(claimed.id, 'done', at, 0, false, undefined, {
    kind,
    reviewId: kind === 'needs_you' ? null : at,
    postedHead: head,
    repositoryId: '5001',
  })
  return claimed.id
}

describe('when a head was first seen', () => {
  it('a head that goes A, B, A is a new sighting at the return: the third call answers with the return time', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.noteHeadSeen('acme/api', 1, A, 100), 100)
    assert.equal(store.noteHeadSeen('acme/api', 1, B, 200), 200)
    assert.equal(store.noteHeadSeen('acme/api', 1, A, 300), 300)
    assert.equal(store.noteHeadSeen('acme/api', 1, A, 400), 300)
    assert.equal(store.headSeenAt('acme/api', 1, B), null)
    store.close()
  })
})

describe('the order the head-move pass reads pull requests in', () => {
  it('reads each pull request in turn: the one read longest ago first, a never-read one before them all', async () => {
    const store = await openWatchStore(':memory:')
    finish(store, 1, A, 100, 'needs_you')
    finish(store, 2, A, 200, 'needs_you')
    finish(store, 3, A, 300, 'needs_you')
    const first = (): number[] => store.listOutcomePulls(1).map((p) => p.number)
    assert.deepEqual(first(), [3], 'nothing read yet: the newest outcome first')
    store.noteHeadSeen('acme/api', 3, A, 1000)
    assert.deepEqual(first(), [2])
    store.noteHeadSeen('acme/api', 2, A, 1100)
    assert.deepEqual(first(), [1])
    store.noteHeadSeen('acme/api', 1, A, 1200)
    assert.deepEqual(first(), [3], 'everyone was read: the one read longest ago comes round again')
    // a repeat read of the same head still counts as a read
    store.noteHeadSeen('acme/api', 3, A, 1300)
    assert.deepEqual(first(), [2])
    store.close()
  })

  it('an old outcome that gets a push is read in turn, not starved behind newer outcomes', async () => {
    const store = await openWatchStore(':memory:')
    finish(store, 1, A, 100, 'posted')
    for (let n = 2; n <= 5; n++) finish(store, n, A, 100 + n * 10, 'posted')
    let now = 1000
    const seen: number[] = []
    for (let pass = 0; pass < 5; pass++) {
      for (const p of store.listOutcomePulls(2, 0, true)) {
        store.noteHeadSeen(p.repo, p.number, A, now++)
        seen.push(p.number)
      }
    }
    assert.ok(seen.includes(1), 'the pull request with the oldest outcome was read')
    assert.deepEqual([...new Set(seen)].sort(), [1, 2, 3, 4, 5])
    store.close()
  })

  it('keeps an unsettled approval ahead of the rotation', async () => {
    const store = await openWatchStore(':memory:')
    finish(store, 1, A, 100, 'needs_you')
    finish(store, 2, A, 200, 'approved')
    store.noteHeadSeen('acme/api', 2, A, 5000)
    assert.deepEqual(
      store.listOutcomePulls(2).map((p) => p.number),
      [2, 1],
    )
    store.close()
  })
})

describe('the proof that the owner asked for the review', () => {
  it('a job the watcher queued reads as requested; a re-review reads what the pass gave it', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(1, 1), job(1, A))
    store.saveCheck(check(2, 1), job(2, A, { rereview: true }))
    store.saveCheck(
      check(3, 1),
      job(3, A, { rereview: true, ownerRequested: true, requestSpent: true }),
    )
    const by = (n: number) => store.listJobs().find((j) => j.number === n)
    assert.deepEqual([by(1)?.ownerRequested, by(1)?.requestSpent], [true, false])
    assert.deepEqual([by(2)?.ownerRequested, by(2)?.requestSpent], [false, false])
    assert.deepEqual([by(3)?.ownerRequested, by(3)?.requestSpent], [true, true])
    store.close()
  })

  it('the owner asking for a follow-up that is still waiting makes it requested and spent', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(1, 1), job(1, A, { rereview: true }))
    const waiting = store.listJobs()[0]
    assert.deepEqual([waiting?.ownerRequested, waiting?.requestSpent], [false, false])
    assert.equal(store.requestReview('acme/api', 1, 5), 'moved-up')
    const asked = store.listJobs()[0]
    assert.deepEqual(
      [asked?.ownerRequested, asked?.requestSpent, asked?.promoted],
      [true, true, true],
    )
    store.close()
  })

  it('a refusal that is lifted revives the old row with the strongest proof either row had', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(
      check(1, 1),
      job(1, A, { rereview: true, ownerRequested: true, requestSpent: true }),
    )
    const id = store.listJobs()[0]?.id ?? 0
    store.retire(id, 'dropped', 'not_requested', 2)
    store.saveCheck(check(1, 3), job(1, A, { rereview: true }))
    const revived = store.listJobs()[0]
    assert.deepEqual(
      [revived?.state, revived?.ownerRequested, revived?.requestSpent],
      ['queued', true, true],
    )
    store.close()
  })

  it('the head’s own job is promoted with the owner’s ask: it counts as requested', async () => {
    const store = await openWatchStore(':memory:')
    store.saveCheck(check(1, 1), job(1, A, { rereview: true }))
    store.saveCheck(check(1, 2), job(1, A, { rereview: true, asked: 1 }))
    const promoted = store.listJobs()[0]
    assert.deepEqual([promoted?.ownerRequested, promoted?.asked], [true, 1])
    store.close()
  })
})

describe('a database from before the proof was stored', () => {
  it('back-fills the jobs that passed the requested-reviewer gate, and no re-review that cannot prove it', async () => {
    const path = join(dir, 'v16.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 16)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 16')
    const insert = (n: number, state: string, rereview: number, asked: number): void => {
      raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, rereview, asked, created_at, updated_at)
                VALUES ('acme/api', ${n}, '${A}', '${B}', 'main', 't', 'sam', 'user', '${state}', 'search', ${rereview}, ${asked}, 5, 6)`)
    }
    insert(1, 'done', 0, 0) // queued by the watcher after the gate
    insert(2, 'backlog', 0, 0) // a backlog row passed the same gate
    insert(3, 'done', 1, 0) // a head-move re-review: nothing shows the request
    insert(4, 'done', 1, 2) // the owner asked for it
    insert(5, 'superseded', 0, 0)
    raw.close()

    const store = await openWatchStore(path)
    const by = (n: number) => store.listJobs().find((j) => j.number === n)
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((n) => by(n)?.ownerRequested),
      [true, true, false, true, true],
    )
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((n) => by(n)?.requestSpent),
      [false, false, false, false, false],
    )
    store.close()
    assert.ok((MIGRATIONS[16] ?? '').includes('UPDATE jobs SET owner_requested = 1'))
  })
})
