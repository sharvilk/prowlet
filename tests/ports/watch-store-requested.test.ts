// A request for changes is a posted review of its own kind in every count and list: never a Comment. The store tells
// the two apart by the words the summary starts with, and reads the newest ledger row of a pull request for the screens.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { NewNotification } from '../../src/core/notifications.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStateReadOnly, openWatchStore } from '../../src/ports/watch-store.js'
import { sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-06T20:00:00Z')
const REPO = 'acme/api'
const HEAD = sha(0xa1)

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-requested-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function raise(store: WatchStore, number: number, over: Partial<NewNotification> = {}): void {
  store.raiseNotification({
    kind: 'posted',
    jobId: null,
    repo: REPO,
    number,
    headSha: null,
    title: `t${number}`,
    summary: null,
    counts: null,
    reviewId: null,
    condition: null,
    episode: null,
    dry: false,
    createdAt: T0 + number,
    ...over,
  })
}

function job(store: WatchStore, number: number): number {
  store.saveCheck(
    {
      repo: REPO,
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 60_000,
      fingerprint: null,
      detail: null,
    },
    {
      repo: REPO,
      number,
      headSha: HEAD,
      baseSha: sha(0xb1),
      baseRef: 'main',
      title: 'a title',
      author: 'sam-author',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
  const claimed = store.claimNext(T0 - 50_000)
  assert.ok(claimed)
  store.finish(claimed.id, 'done', T0 - 40_000, 0, false, undefined, undefined)
  return claimed.id
}

describe('requests for changes in the counts and lists', () => {
  async function seeded(): Promise<WatchStore> {
    const store = await openWatchStore(':memory:')
    raise(store, 1)
    raise(store, 2, { summary: 'Not approved because: a conflict.' })
    raise(store, 3, { summary: 'Requested changes: 1 blocker.' })
    raise(store, 4, { summary: 'Requested changes: 2 major.' })
    raise(store, 5, { summary: 'Not requested because: requests for changes are turned off.' })
    raise(store, 6, { summary: 'Requested changes: 1 blocker.', dry: true })
    raise(store, 7, { kind: 'approved', summary: 'Requested changes: not a request' })
    return store
  }

  it('counts a request apart from the Comments, in both counts', async () => {
    const store = await seeded()
    for (const counts of [store.countNotificationsSince(0), store.countReviewsEndedSince(0)]) {
      assert.equal(counts.posted, 3)
      assert.equal(counts.requested, 2)
      assert.equal(counts.approved, 1)
    }
    store.close()
  })

  it('lists the Comments without the requests, and the requests alone, newest first', async () => {
    const store = await seeded()
    assert.deepEqual(
      store.listNotificationsOfKindSince('posted', 0, 10).map((n) => n.number),
      [5, 2, 1],
    )
    assert.deepEqual(
      store.listNotificationsOfKindSince('requested', 0, 10).map((n) => n.number),
      [4, 3],
    )
    // the words only make a request of a posted review
    assert.deepEqual(
      store.listNotificationsOfKindSince('approved', 0, 10).map((n) => n.number),
      [7],
    )
    store.close()
  })

  it('keeps the rows each list holds equal to its count', async () => {
    const store = await seeded()
    const counts = store.countNotificationsSince(0)
    assert.equal(store.listNotificationsOfKindSince('posted', 0, 50).length, counts.posted)
    assert.equal(store.listNotificationsOfKindSince('requested', 0, 50).length, counts.requested)
    store.close()
  })
})

describe('the newest ledger row of a pull request', () => {
  it('is null when PRowlet never requested there, and the newest row whatever its state', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.newestChangeRequest(REPO, 9), null)
    const first = job(store, 9)
    store.logChangeRequest({
      jobId: first,
      repo: REPO,
      number: 9,
      headSha: HEAD,
      repositoryId: '5001',
      now: T0,
    })
    store.recordChangeRequest(first, 77, T0 + 1)
    assert.equal(store.newestChangeRequest(REPO, 9)?.state, 'standing')
    store.settleChangeRequest(first, 'fixed', T0 + 2)
    const settled = store.newestChangeRequest(REPO, 9)
    assert.equal(settled?.state, 'cleared')
    assert.equal(settled?.settledWhy, 'fixed')
    assert.equal(store.liveChangeRequest(REPO, 9), null)
    assert.equal(store.newestChangeRequest(REPO, 10), null)
    store.close()
  })

  it('is read by the read-only reader as the standing list, without writing', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const id = job(store, 4)
    store.logChangeRequest({
      jobId: id,
      repo: REPO,
      number: 4,
      headSha: HEAD,
      repositoryId: '5001',
      now: T0,
    })
    store.recordChangeRequest(id, 5, T0 + 1)
    const reader = await openWatchStateReadOnly(path)
    assert.deepEqual(
      reader.listStandingChangeRequests().map((r) => [r.repo, r.number, r.state]),
      [[REPO, 4, 'standing']],
    )
    store.settleChangeRequest(id, 'closed', T0 + 2)
    assert.deepEqual(reader.listStandingChangeRequests(), [])
    reader.close()
    store.close()
  })
})
