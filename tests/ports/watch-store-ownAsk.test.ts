// When the owner asks for a review themselves, the store keeps the time under the job that ask started, and under no
// other job: not a later push's, and not one brought back or queued again by something else.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-01T12:00:00Z')
const REPO = 'acme/api'
let store: WatchStore
beforeEach(async () => void (store = await openWatchStore(':memory:')))
afterEach(() => store.close())

const see = (head: string, at = T0, state: 'queued' | 'backlog' = 'queued'): void => {
  const job: NewJob = {
    repo: REPO,
    number: 1,
    headSha: head,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: 'a title',
    author: 'sam',
    via: 'user',
    state,
    source: 'notification',
  }
  store.saveCheck(
    {
      repo: REPO,
      number: 1,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: at,
      fingerprint: null,
      detail: null,
    },
    job,
  )
}
const review = (at: number): number => {
  const job = store.claimNext(at)
  assert.ok(job)
  store.finish(job.id, 'done', at + 1, 0)
  return job.id
}
const claim = (): number => {
  const job = store.claimNext(T0 + 1)
  assert.ok(job)
  return job.id
}
const asks = () => store.getState().ownAsks ?? {}
const ask = (at: number, own = true) => store.requestReview(REPO, 1, at, undefined, own)

describe('the time of the owner’s own ask', () => {
  it('is kept for a review asked for again, and for a queued one moved up', () => {
    see(sha(1))
    assert.equal(ask(T0 + 1), 'moved-up')
    const id = review(T0 + 2)
    assert.deepEqual(asks(), { [id]: T0 + 1 })
    assert.equal(ask(T0 + 10), 'again')
    assert.deepEqual(asks(), { [id]: T0 + 10 })
  })

  it('a later push has a job of its own, with none', () => {
    see(sha(1))
    const first = review(T0 + 1)
    ask(T0 + 2)
    review(T0 + 3)
    see(sha(2), T0 + 4)
    const next = store.claimNext(T0 + 5)
    assert.ok(next && next.id !== first)
    assert.equal(asks()[next.id], undefined)
  })

  it('is not recorded while a review runs, or for an ask that is not the owner’s own', () => {
    see(sha(1))
    const job = store.claimNext(T0 + 1)
    assert.ok(job)
    assert.equal(ask(T0 + 2), 'reviewing')
    assert.deepEqual(asks(), {})
    store.finish(job.id, 'done', T0 + 3, 0)
    assert.equal(ask(T0 + 4, false), 'again')
    assert.deepEqual(asks(), {})
  })

  it('is dropped when something else queues the job again', () => {
    see(sha(1))
    const id = review(T0 + 1)
    ask(T0 + 2)
    review(T0 + 3)
    assert.equal(ask(T0 + 4, false), 'again')
    assert.equal(asks()[id], undefined)
  })

  it('is dropped when a superseded head comes back', () => {
    see(sha(1))
    assert.equal(ask(T0 + 1), 'moved-up')
    see(sha(2), T0 + 2)
    see(sha(1), T0 + 3)
    assert.deepEqual(asks(), {})
  })

  it('is kept for a failed, dropped, backlog or dry job asked for again', () => {
    // the ask looks at the job touched last, so each round starts later than the one before
    const states: readonly (readonly [string, (at: number) => void])[] = [
      ['failed', (at) => void store.finish(claim(), 'failed', at)],
      ['dropped', (at) => void store.retire(claim(), 'dropped', 'closed', at)],
      ['dry', (at) => void store.finish(claim(), 'done', at, 0, true)],
      ['backlog', () => undefined],
    ]
    for (const [i, [name, put]] of states.entries()) {
      const at = T0 + i * 1000
      see(sha(10 + i), at, name === 'backlog' ? 'backlog' : 'queued')
      put(at + 1)
      assert.equal(ask(at + 2), 'queued', name)
      const job = store.claimNext(at + 3)
      assert.ok(job, name)
      assert.equal(asks()[job.id], at + 2, name)
      store.finish(job.id, 'done', at + 4, 0)
    }
  })

  it('a dismissal that queues the job is no ask, and keeps one that waits', () => {
    see(sha(1), T0, 'backlog')
    assert.equal(ask(T0 + 1, false), 'queued')
    assert.deepEqual(asks(), {})
    assert.equal(ask(T0 + 2), 'moved-up')
    assert.equal(ask(T0 + 3, false), 'moved-up')
    assert.deepEqual(Object.values(asks()), [T0 + 2])
  })

  it('is cleared when a dry run’s review is queued again for a live one', () => {
    see(sha(1))
    assert.equal(ask(T0 + 1), 'moved-up')
    store.finish(claim(), 'done', T0 + 2, 0, true)
    assert.equal(store.requeueDryReviews(T0 + 3), 1)
    assert.deepEqual(asks(), {})
  })

  it('stays when a review that ran out of budget is queued again', () => {
    see(sha(1))
    assert.equal(ask(T0 + 1), 'moved-up')
    const id = claim()
    store.finish(id, 'failed', T0 + 2, 0, false, undefined, undefined, 'engine:budget')
    assert.equal(store.requeueBudgetFailures(null, T0 + 3), 1)
    assert.deepEqual(asks(), { [id]: T0 + 1 })
  })
})
