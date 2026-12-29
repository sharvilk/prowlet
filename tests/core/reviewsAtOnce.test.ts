// `[schedule] reviews_at_once`: how many reviews may be under way at once.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { resolveUnpinnedConfig } from '../../src/core/config.js'
import { INITIAL_BREAKER, readBreaker } from '../../src/core/breaker.js'
import { INITIAL_REVIEW_ORDER, readReviewOrder } from '../../src/core/reviewOrder.js'
import { reviewPlaces } from '../../src/core/scheduler.js'
import { settingsDocument } from '../../src/core/views.js'
import { claimReviewJob } from '../../src/core/watcher.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { OWNER, sha } from '../fixtures/github.js'
import { T0, adminPause, limited, ordinary, put, rig, throttle } from '../reviewsAtOnceRig.js'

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

describe('the order reviews began in, as stored', () => {
  it('reads a value that is not a whole one as nothing recorded', () => {
    for (const bad of [null, 5, {}, { ...INITIAL_REVIEW_ORDER, begun: 1.5 }, { begun: 3 }]) {
      assert.deepEqual(readReviewOrder(bad), INITIAL_REVIEW_ORDER, JSON.stringify(bad))
    }
  })

  it('never reads something as recorded later than the newest review that began', () => {
    assert.deepEqual(
      readReviewOrder({ begun: 2, usageLimit: 9, throttle: 1, adminPause: 0, breaker: 3 }),
      { begun: 2, usageLimit: 2, throttle: 1, adminPause: 0, breaker: 2 },
    )
  })
})

/** Claims the next job and starts its review, as a turn does. */
function begin(scheduling: ReturnType<typeof rig>['scheduling']) {
  const job = store.claimNext(T0)
  assert.ok(job)
  return { id: job.id, ticket: scheduling.recordStart() }
}

const held = () => {
  const { usageLimit, throttle, adminPause, breaker } = store.getState()
  return { usageLimit, throttle, adminPause, breaker: readBreaker(breaker) }
}

describe('a review that works clears only what was there when it began', () => {
  for (const [name, failure, key] of [
    ['a usage limit', limited, 'usageLimit'],
    ['a throttle', throttle, 'throttle'],
    ['an administrator’s switch-off', adminPause, 'adminPause'],
    ['a breaker failure', ordinary, 'breaker'],
  ] as const) {
    it(`keeps ${name} met after it began, and a later one clears it`, () => {
      for (let n = 1; n <= 3; n++) put(store, n)
      const { scheduling, clock } = rig(store, { reviewsAtOnce: 2 })
      const long = begin(scheduling)
      const short = begin(scheduling)
      scheduling.onFailure(short.id, short.ticket, failure)
      const after = held()[key]
      assert.notDeepEqual(after, key === 'breaker' ? INITIAL_BREAKER : null)
      // the clock set back a day says nothing about the order
      clock.set(clock.now() - 86_400_000)
      scheduling.recordSuccess(long.ticket)
      assert.deepEqual(held()[key], after)
      scheduling.recordSuccess(begin(scheduling).ticket)
      assert.deepEqual(held()[key], key === 'breaker' ? INITIAL_BREAKER : null)
    })
  }

  it('keeps a switch-off seen again after it began', () => {
    for (let n = 1; n <= 4; n++) put(store, n)
    const { scheduling } = rig(store, { reviewsAtOnce: 3 })
    const first = begin(scheduling)
    scheduling.onFailure(first.id, first.ticket, adminPause)
    const long = begin(scheduling)
    const short = begin(scheduling)
    const seen = held().adminPause
    scheduling.onFailure(short.id, short.ticket, adminPause)
    scheduling.recordSuccess(long.ticket)
    // still the one episode, so no second notification
    assert.deepEqual(held().adminPause, seen)
  })

  // the check meets the limit a review already recorded, so its stamp still says after
  it('keeps a usage limit that the check at the end of a wait met', async () => {
    for (let n = 1; n <= 3; n++) put(store, n)
    const answers = ['limited']
    const { scheduling, clock } = rig(store, { reviewsAtOnce: 2 }, () =>
      Promise.resolve(
        answers.shift() === 'limited'
          ? { kind: 'limited', hit: { scope: 'session', reset: null } }
          : { kind: 'answered' },
      ),
    )
    const long = begin(scheduling)
    const short = begin(scheduling)
    scheduling.onFailure(short.id, short.ticket, limited)
    clock.set(scheduling.activePause()?.until ?? 0)
    // the wait is over: the check runs, and meets the limit again
    assert.equal((await scheduling.nextAction(long.id)).action, 'wait')
    const after = held().usageLimit
    assert.equal(after?.relimits, 1)
    scheduling.recordSuccess(long.ticket)
    assert.deepEqual(held().usageLimit, after)
  })

  // With one place the only reviews that overlap are a big one and those run in its gaps.
  it('lifts everything with one place, as before, for a big review that stood aside', () => {
    for (let n = 1; n <= 2; n++) put(store, n)
    const { scheduling } = rig(store)
    const big = begin(scheduling)
    const inGap = begin(scheduling)
    scheduling.onFailure(inGap.id, inGap.ticket, limited)
    scheduling.recordSuccess(big.ticket)
    assert.equal(held().usageLimit, null)
  })
})

describe('one outage counts once', () => {
  function four(places = 4) {
    for (let n = 1; n <= 8; n++) put(store, n)
    const r = rig(store, { reviewsAtOnce: places })
    return { ...r, running: [0, 1, 2, 3].map(() => begin(r.scheduling)) }
  }
  const states = () =>
    store.listJobs(['reviewing', 'queued']).map((j) => [j.number, j.state, j.attempts])

  it('takes one step of the throttle for reviews that ran together, and puts each job back', () => {
    const { scheduling, running } = four()
    const outcomes = running.map((r) => scheduling.onFailure(r.id, r.ticket, throttle))
    assert.deepEqual(outcomes, ['throttled', 'throttled', 'throttled', 'throttled'])
    assert.equal(held().throttle?.streak, 1)
    assert.equal(store.listJobs(['reviewing']).length, 0)
    const later = begin(scheduling)
    scheduling.onFailure(later.id, later.ticket, throttle)
    assert.equal(held().throttle?.streak, 2)
  })

  it('takes one limit for reviews that started together when a wait ended, and costs no job an attempt', async () => {
    const { scheduling, clock, running } = four()
    const outcomes = running.map((r) => scheduling.onFailure(r.id, r.ticket, limited))
    assert.deepEqual(outcomes, ['paused', 'paused', 'paused', 'paused'])
    clock.set(scheduling.activePause()?.until ?? 0)
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
    const again = [0, 1, 2, 3].map(() => begin(scheduling))
    for (const r of again) scheduling.onFailure(r.id, r.ticket, limited)
    assert.equal(held().usageLimit?.relimits, 1)
    assert.ok(store.listJobs(['queued']).every((job) => job.attempts === 0))
  })

  for (const stuck of [0, 1]) {
    it(`starts one review at a time after a pause of the breaker, with ${stuck} left by a restart`, async () => {
      for (let n = 1; n <= 8; n++) put(store, n)
      const left = stuck === 0 ? [] : [store.claimNext(T0)!.id]
      const { scheduling, clock } = rig(store, { reviewsAtOnce: 3 }, undefined, () => left)
      for (let n = 0; n < 3; n++) {
        const one = begin(scheduling)
        if (scheduling.onFailure(one.id, one.ticket, ordinary) === 'ordinary')
          store.releaseClaim(one.id, T0, 'timeout', 3)
      }
      clock.set(scheduling.breakerHold() ?? 0)
      assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
      const test = begin(scheduling)
      assert.deepEqual(await scheduling.nextAction(), busy)
      scheduling.recordSuccess(test.ticket)
      assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
    })
  }

  it('takes one step of the breaker for reviews that ran together, and leaves their claims to the caller', () => {
    const { scheduling, running } = four()
    const outcomes = running.map((r) => scheduling.onFailure(r.id, r.ticket, ordinary))
    assert.deepEqual(outcomes, ['ordinary', 'ordinary', 'ordinary', 'ordinary'])
    assert.equal(held().breaker.failures, 1)
    assert.equal(scheduling.breakerHold(), null)
  })

  it('trips the breaker once, and gives back the job of a review that ran beside the trip', () => {
    for (let n = 1; n <= 6; n++) put(store, n)
    const { scheduling } = rig(store, { reviewsAtOnce: 3 })
    for (let n = 0; n < 2; n++) {
      const one = begin(scheduling)
      scheduling.onFailure(one.id, one.ticket, ordinary)
      store.releaseClaim(one.id, T0, 'timeout', 3)
    }
    const third = begin(scheduling)
    const beside = begin(scheduling)
    assert.equal(scheduling.onFailure(third.id, third.ticket, ordinary), 'tripped')
    const tripped = held().breaker
    assert.equal(tripped.trips, 1)
    assert.equal(scheduling.onFailure(beside.id, beside.ticket, ordinary), 'tripped')
    assert.deepEqual(held().breaker, tripped)
    assert.ok(states().some(([, state]) => state === 'queued'))
    assert.equal(store.listJobs(['reviewing']).length, 0)
    assert.equal(scheduling.takeBreakerAlert(), true)
    assert.equal(scheduling.takeBreakerAlert(), false)
  })

  it('pauses once enough reviews that ran together fail from a second pull request on', () => {
    for (let n = 1; n <= 4; n++) put(store, n)
    const { scheduling } = rig(store, { reviewsAtOnce: 2 })
    const fail = (one: ReturnType<typeof begin>) => {
      const outcome = scheduling.onFailure(one.id, one.ticket, ordinary)
      if (outcome === 'ordinary') store.releaseClaim(one.id, T0, 'timeout', 3)
      return outcome
    }
    const [first, second] = [begin(scheduling), begin(scheduling)]
    assert.equal(fail(first), 'ordinary')
    assert.equal(fail(second), 'ordinary')
    assert.equal(held().breaker.mixed, true)
    const [third, fourth] = [begin(scheduling), begin(scheduling)]
    assert.equal(fail(third), 'ordinary')
    // the fourth ran beside the third and is the threshold plus the other place
    assert.equal(fail(fourth), 'tripped')
    assert.equal(held().breaker.trips, 1)
    assert.equal(held().breaker.beside, undefined)
  })

  it('counts the next failure after a success cleared the count, whenever it began', () => {
    for (let n = 1; n <= 4; n++) put(store, n)
    const { scheduling } = rig(store, { reviewsAtOnce: 3 })
    const slow = begin(scheduling)
    const failed = begin(scheduling)
    scheduling.onFailure(failed.id, failed.ticket, ordinary)
    const works = begin(scheduling)
    scheduling.recordSuccess(works.ticket)
    scheduling.onFailure(slow.id, slow.ticket, ordinary)
    assert.equal(held().breaker.failures, 1)
  })
})

describe('his own pull requests leave one place free', () => {
  const mine = (n: number) => put(store, n, { author: OWNER })

  /** What the scheduler says and the claim takes until neither offers more; they must agree. */
  async function fill(r: ReturnType<typeof rig>): Promise<number[]> {
    const taken: number[] = []
    for (;;) {
      const next = await r.scheduling.nextAction()
      if (next.action !== 'run') return taken
      const job = await claimReviewJob(r.deps)
      assert.ok(job, 'the scheduler said run for something no claim takes')
      taken.push(job.number)
    }
  }

  for (const places of [2, 3, 4]) {
    it(`takes at most ${places - 1} of his own with ${places} places`, async () => {
      for (let n = 1; n <= 5; n++) mine(n)
      const r = rig(store, { reviewsAtOnce: places })
      const taken = await fill(r)
      assert.deepEqual(taken, [1, 2, 3, 4].slice(0, places - 1))
      assert.equal(await claimReviewJob(r.deps), undefined)
      assert.deepEqual(await r.scheduling.nextAction(), { action: 'idle', ownWaiting: true })
      put(store, 9)
      assert.deepEqual(await fill(r), [9])
    })
  }

  it('gives his own the one place there is, as before', async () => {
    mine(1)
    mine(2)
    assert.deepEqual(await fill(rig(store)), [1])
  })

  it('still takes one he asked for by hand, which then holds a place of his', async () => {
    mine(1)
    assert.equal(store.requestReview('acme/api', 1, T0), 'moved-up')
    mine(2)
    const r = rig(store, { reviewsAtOnce: 2 })
    assert.deepEqual(await fill(r), [1])
    mine(3)
    assert.equal(store.requestReview('acme/api', 3, T0), 'moved-up')
    assert.deepEqual(await fill(r), [3])
  })

  it('does not count a colleague’s among his', async () => {
    put(store, 1)
    mine(2)
    mine(3)
    assert.deepEqual(await fill(rig(store, { reviewsAtOnce: 3 })), [1, 2, 3])
  })
})
