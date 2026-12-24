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

const see = (head: string, at = T0): void => {
  const job: NewJob = {
    repo: REPO,
    number: 1,
    headSha: head,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: 'a title',
    author: 'sam',
    via: 'user',
    state: 'queued',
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
})
