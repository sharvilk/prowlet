// What a review the service died in costs: counted per job, apart from its tries, and only when it ran alone.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { releaseInterruptedReviews } from '../../src/core/command-turn.js'
import type { State } from '../../src/core/command-common.js'
import { claimReviewJob } from '../../src/core/watcher.js'
import type { AtOnce } from '../../src/core/watcher.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { OWNER } from '../fixtures/github.js'
import { T0, put, rig } from '../reviewsAtOnceRig.js'

const stateOf = (store: WatchStore) =>
  ({
    config: { schedule: { timeZone: 'UTC' } },
    store,
    context: { ports: { clock: fixedClock(T0) } },
  }) as unknown as Pick<State, 'store' | 'context'> & {
    config: { schedule: Pick<State['config']['schedule'], 'timeZone'> }
  }

/** The service dies with these running, each with a pass started unless told otherwise, and starts again. */
function die(store: WatchStore, held: readonly number[] = [], passed = true): void {
  if (passed) for (const job of store.listJobs(['reviewing'])) store.passStarted(job.id)
  releaseInterruptedReviews(stateOf(store), held)
}

async function withStore(jobs: number, run: (store: WatchStore) => Promise<void> | void) {
  const store = await openWatchStore(':memory:')
  try {
    for (let number = 1; number <= jobs; number++) put(store, number)
    await run(store)
  } finally {
    store.close()
  }
}

const states = (store: WatchStore) =>
  store.listJobs(['queued', 'reviewing', 'failed', 'done']).map((job) => job.state)

const claim = (store: WatchStore) => {
  const job = store.claimNext(T0)
  assert.ok(job)
  return job
}

describe('a review the service died in', () => {
  it('is given up after three, with a notice that says only that', () =>
    withStore(1, (store) => {
      for (let cut = 0; cut < 3; cut++) {
        claim(store)
        die(store)
      }
      assert.deepEqual(states(store), ['failed'])
      const [told] = store.listRecent(10)
      assert.equal(
        told?.summary,
        'PRowlet stopped three times while it was reviewing this, so it is not started again by itself; run `prowlet review` to ask again',
      )
      assert.deepEqual(store.getState().cuts, {})
    }))

  it('keeps all its tries, whatever was cut: two failures and one cut', () =>
    withStore(1, (store) => {
      for (let tries = 0; tries < 2; tries++) {
        assert.equal(store.releaseClaim(claim(store).id, T0, 'engine:timeout', 3), 'requeued')
      }
      claim(store)
      die(store)
      assert.deepEqual(states(store), ['queued'])
    }))

  it('keeps all its tries, whatever was cut: two cuts and one failure', () =>
    withStore(1, (store) => {
      for (let cut = 0; cut < 2; cut++) {
        claim(store)
        die(store)
      }
      assert.equal(store.releaseClaim(claim(store).id, T0, 'engine:timeout', 3), 'requeued')
    }))

  it('is not counted when no pass of it had started', () =>
    withStore(1, (store) => {
      for (let cut = 0; cut < 3; cut++) {
        claim(store)
        die(store, [], false)
      }
      assert.deepEqual(states(store), ['queued'])
    }))

  it('forgets a pass that started under an earlier claim', () =>
    withStore(1, (store) => {
      for (let cut = 0; cut < 3; cut++) {
        store.passStarted(claim(store).id)
        store.requeue(store.listJobs(['reviewing'])[0]?.id ?? 0, T0)
        claim(store)
        die(store, [], false)
      }
      assert.deepEqual(states(store), ['queued'])
    }))

  it('is not counted when others were cut with it, and each is then read alone', () =>
    withStore(2, (store) => {
      for (let cut = 0; cut < 3; cut++) {
        claim(store)
        claim(store)
        die(store)
      }
      assert.deepEqual(states(store), ['queued', 'queued'])
      assert.equal(store.aloneJobs().length, 2)
    }))

  it('clears its count when the review finishes', () =>
    withStore(1, (store) => {
      for (let cut = 0; cut < 2; cut++) {
        claim(store)
        die(store)
      }
      store.finish(claim(store).id, 'done', T0)
      assert.deepEqual(store.getState().cuts, {})
    }))

  it('is not counted while its run may still be going', () =>
    withStore(1, (store) => {
      const job = claim(store)
      for (let cut = 0; cut < 3; cut++) die(store, [job.id])
      assert.deepEqual(states(store), ['reviewing'])
      assert.deepEqual(store.aloneJobs(), [])
    }))
})

describe('reviews that were cut together', () => {
  const cutTogether = (store: WatchStore): void => {
    claim(store)
    claim(store)
    die(store)
    store.patchState({ login: OWNER })
  }
  const fresh = (): AtOnce => ({ id: null, held: [], passed: new Set(), resting: new Map() })

  it('are claimed one at a time, before anything else, until each has ended', () =>
    withStore(2, async (store) => {
      cutTogether(store)
      put(store, 3)
      const { deps } = rig(store, { reviewsAtOnce: 3 })
      const atOnce = fresh()
      const next = () => claimReviewJob(deps, false, undefined, atOnce)
      const first = await next()
      assert.equal(first?.number, 1)
      assert.equal(await next(), undefined, 'nothing runs beside one that is read alone')
      store.finish(first.jobId, 'done', T0)
      const second = await next()
      assert.equal(second?.number, 2)
      assert.equal(await next(), undefined)
      store.finish(second.jobId, 'done', T0)
      assert.equal((await next())?.number, 3)
    }))

  it('wait for a review already under way to end', () =>
    withStore(2, async (store) => {
      cutTogether(store)
      put(store, 3)
      const { deps } = rig(store, { reviewsAtOnce: 3 })
      const other = store.claimNext(T0, store.aloneJobs())
      assert.equal(other?.number, 3)
      assert.equal(await claimReviewJob(deps, false, undefined, fresh()), undefined)
    }))

  it('do not wait for a run a killed service left', () =>
    withStore(2, async (store) => {
      cutTogether(store)
      put(store, 3)
      const { deps } = rig(store, { reviewsAtOnce: 3 })
      const stuck = store.claimNext(T0, store.aloneJobs())
      assert.ok(stuck)
      const job = await claimReviewJob(deps, false, undefined, { ...fresh(), held: [stuck.id] })
      assert.equal(job?.number, 1)
    }))
})
