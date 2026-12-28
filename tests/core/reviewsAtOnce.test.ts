// `[schedule] reviews_at_once`: how many reviews may be under way at once.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { resolveUnpinnedConfig } from '../../src/core/config.js'
import { reviewPlaces } from '../../src/core/scheduler.js'
import { settingsDocument } from '../../src/core/views.js'
import { claimReviewJob } from '../../src/core/watcher.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { OWNER, sha } from '../fixtures/github.js'
import { T0, put, rig } from '../reviewsAtOnceRig.js'

function read(text: string) {
  const result = resolveUnpinnedConfig(text, 'UTC')
  assert.ok(result.ok, JSON.stringify(result))
  return result.config
}

describe('the reviews_at_once setting', () => {
  it('is 1 when it is not set, and takes a whole number from 1 to 4', () => {
    assert.equal(reviewPlaces(read('').schedule), 1)
    for (const n of [1, 2, 3, 4]) {
      assert.equal(read(`[schedule]\nreviews_at_once = ${n}\n`).schedule.reviewsAtOnce, n)
    }
  })

  it('refuses anything else, in the words of its neighbours', () => {
    for (const value of ['0', '5', '-1', '1.5', '"2"', 'true', '["2"]']) {
      const result = resolveUnpinnedConfig(`[schedule]\nreviews_at_once = ${value}\n`, 'UTC')
      assert.ok(!result.ok, value)
      assert.deepEqual(
        result.issues.map((i) => [i.key, i.line, i.message]),
        [['schedule.reviews_at_once', 2, 'must be a whole number from 1 to 4']],
        value,
      )
    }
  })

  it('is in the settings view, and listed as changed only when it is not 1', () => {
    const view = (text: string) =>
      settingsDocument(read(`[github]\naccount = "octo-owner"\n${text}`) as never)
    assert.equal(view('').schedule.reviewsAtOnce, 1)
    assert.ok(!view('').changed.includes('schedule.reviews_at_once'))
    const three = view('[schedule]\nreviews_at_once = 3\n')
    assert.equal(three.schedule.reviewsAtOnce, 3)
    assert.ok(three.changed.includes('schedule.reviews_at_once'))
  })
})

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER, teamIds: [] })
})
afterEach(() => store.close())

const busy = { action: 'wait', until: null, reason: 'already-running' }

describe('the scheduler counts the reviews under way', () => {
  it('starts another until the places are full, and a claim left by a crash holds one', async () => {
    for (const places of [1, 2, 3, 4]) {
      const db = await openWatchStore(':memory:')
      try {
        for (let n = 1; n <= 5; n++) put(db, n)
        const { scheduling } = rig(db, { reviewsAtOnce: places })
        for (let taken = 0; taken < places; taken++) {
          assert.deepEqual(await scheduling.nextAction(), { action: 'run' }, `${places}/${taken}`)
          // nothing but the claim: as a killed service leaves it
          assert.ok(db.claimNext(T0))
        }
        assert.deepEqual(await scheduling.nextAction(), busy, `${places}`)
      } finally {
        db.close()
      }
    }
  })

  it('does not count the big review that stands aside', async () => {
    put(store, 1)
    put(store, 2)
    put(store, 3)
    const { scheduling } = rig(store, { reviewsAtOnce: 2 })
    const big = store.claimNext(T0)
    assert.ok(big && store.claimNext(T0))
    assert.deepEqual(await scheduling.nextAction(), busy)
    assert.deepEqual(await scheduling.nextAction(big.id), { action: 'run' })
  })
})

describe('a pull request under review', () => {
  /** #1 under review, and a newer head of it queued. */
  function pushedWhileReviewed(): void {
    put(store, 1)
    assert.ok(store.claimNext(T0))
    put(store, 1, { headSha: sha(0x1f) })
    assert.deepEqual(
      store.listJobs(['queued', 'reviewing']).map((j) => j.state),
      ['reviewing', 'queued'],
    )
  }

  it('is not claimed again, and is not counted as waiting', async () => {
    pushedWhileReviewed()
    const { scheduling, deps } = rig(store, { reviewsAtOnce: 2 })
    assert.deepEqual(await scheduling.nextAction(), { action: 'idle' })
    assert.equal(await claimReviewJob(deps), undefined)
  })

  it('is passed over for the next one, and claimed once its review has ended', async () => {
    pushedWhileReviewed()
    put(store, 2)
    const { scheduling, deps } = rig(store, { reviewsAtOnce: 2 })
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
    assert.equal((await claimReviewJob(deps))?.number, 2)
    const first = store.listJobs(['reviewing']).find((j) => j.number === 1)
    assert.ok(first)
    store.finish(first.id, 'done', T0)
    assert.equal((await claimReviewJob(deps))?.number, 1)
  })

  it('is left alone by the claim of a large one that waited for nothing', async () => {
    pushedWhileReviewed()
    put(store, 2)
    const { deps } = rig(store, { reviewsAtOnce: 2 })
    // #2 is large, so it is put aside and taken at the end; #1's new head still is not
    deps.big = { minLines: 1, minFiles: 1 }
    deps.limits = { ...deps.limits, claimSweepJobs: 1 }
    assert.equal((await claimReviewJob(deps))?.number, 2)
  })
})
