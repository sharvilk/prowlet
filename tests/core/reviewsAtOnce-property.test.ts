// Random runs of reviews that start, work and fail, with 1 to 4 places and a clock that moves both ways. With one
// place the stored state is what the one-review-at-a-time rule gives after every step. With more, a success never
// removes something recorded after its review began, and reviews that ran together take one step between them, unless
// there are so many of them that reviews pause.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { INITIAL_BREAKER, breakerFailure, readBreaker } from '../../src/core/breaker.js'
import type { BreakerState } from '../../src/core/breaker.js'
import type { EngineFailure } from '../../src/core/engineTypes.js'
import type { StartTicket } from '../../src/core/scheduling.js'
import {
  THROTTLE_HOLD_MS,
  pauseAfterLimit,
  readThrottle,
  readUsagePause,
  throttleFailure,
} from '../../src/core/usageLimit.js'
import type { Throttle, UsagePause } from '../../src/core/usageLimit.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { scriptedRng } from '../fakes.js'
import { adminPause, limited, ordinary, put, rig, throttle } from '../reviewsAtOnceRig.js'

const MIN = 60_000
const FAILURES: readonly EngineFailure[] = [limited, throttle, ordinary, adminPause]

type State = {
  usageLimit: UsagePause | null
  throttle: Throttle | null
  adminPause: { at: number } | null
  breaker: BreakerState
}
const EMPTY: State = {
  usageLimit: null,
  throttle: null,
  adminPause: null,
  breaker: INITIAL_BREAKER,
}

/** The rule for one review at a time: a success clears everything and every failure counts. */
function oneAtATime(state: State, jobId: number, now: number, failure?: EngineFailure): State {
  if (failure === undefined) return EMPTY
  if (failure.limit !== undefined) {
    const pause = pauseAfterLimit({
      hit: failure.limit,
      now,
      ownerTimeZone: 'UTC',
      previous: readUsagePause(state.usageLimit, now).pause,
      rng: scriptedRng(0.5),
    })
    return { ...state, usageLimit: pause }
  }
  let next = state
  if (failure.kind === 'throttle') {
    const step = throttleFailure(readThrottle(state.throttle, now), now)
    if (step.hold) return { ...state, throttle: step.throttle }
    next = { ...state, throttle: { streak: step.streak, until: now } }
  }
  if (failure.kind === 'admin-pause') {
    next = { ...next, adminPause: next.adminPause ?? { at: now } }
  }
  return { ...next, breaker: breakerFailure(next.breaker, jobId, now).state }
}

/** A small seeded generator. */
function random(seed: number): (n: number) => number {
  let x = seed * 2654435761
  return (n) => {
    x = (Math.imul(x >>> 0, 1664525) + 1013904223) >>> 0
    return Math.floor((x / 2 ** 32) * n)
  }
}

type Open = { id: number; ticket: StartTicket; began: number }

const seen = { kept: 0, cleared: 0, together: 0, counted: 0, overlapping: 0 }

async function run(seed: number, places: number): Promise<void> {
  const roll = random(seed * 10 + places)
  const store = await openWatchStore(':memory:')
  try {
    const { scheduling, clock } = rig(store, { reviewsAtOnce: places })
    const stored = (): State => {
      const s = store.getState()
      return {
        usageLimit: s.usageLimit,
        throttle: s.throttle,
        adminPause: s.adminPause,
        breaker: readBreaker(s.breaker),
      }
    }
    const open: Open[] = []
    let number = 0
    let expected = EMPTY
    /** The step at which each was last recorded, as this test saw it; 0 for never, or cleared since. */
    const at = { usageLimit: 0, throttle: 0, adminPause: 0, breaker: 0 }
    // with one place, two more than the place: a big review that stands aside and one in its gap
    const most = places === 1 ? 2 : places
    for (let step = 1; step <= 80; step++) {
      const what = roll(10)
      const where = `seed ${seed}, ${places} places, step ${step}`
      if (what === 0) clock.set(clock.now() + roll(60) * MIN)
      else if (what === 1) clock.set(clock.now() - roll(2 * 24 * 60) * MIN)
      else if (what < 6 && open.length < most) {
        if (store.listJobs(['queued']).length === 0) put(store, ++number)
        const job = store.claimNext(clock.now())
        assert.ok(job)
        if (open.length > 0) seen.overlapping++
        open.push({ id: job.id, ticket: scheduling.recordStart(), began: step })
      } else if (open.length > 0) {
        const [done] = open.splice(roll(open.length), 1) as [Open]
        const failure = roll(3) === 0 ? undefined : FAILURES[roll(FAILURES.length)]
        const before = stored()
        const now = clock.now()
        const most = Math.min(places, store.listJobs(['queued', 'reviewing']).length)
        if (failure === undefined) {
          scheduling.recordSuccess(done.ticket)
          store.finish(done.id, 'done', now)
        } else if (scheduling.onFailure(done.id, done.ticket, failure) === 'ordinary') {
          store.releaseClaim(done.id, now, failure.kind, 1000)
        }
        const after = stored()
        if (places === 1) {
          expected = oneAtATime(expected, done.id, now, failure)
          assert.deepEqual(after, JSON.parse(JSON.stringify(expected)), where)
        } else if (failure === undefined) {
          for (const key of Object.keys(at) as (keyof State)[]) {
            if (at[key] > done.began) {
              seen.kept++
              assert.deepEqual(after[key], before[key], `${where}: ${key} was lifted`)
            } else {
              seen.cleared++
              at[key] = 0
              assert.deepEqual(after[key], EMPTY[key], `${where}: ${key} stayed`)
            }
          }
        } else if (failure.limit !== undefined) {
          at.usageLimit = step
        } else {
          let toBreaker = true
          if (failure.kind === 'throttle') {
            const ranBeside = at.throttle > done.began && before.throttle !== null
            if (ranBeside) {
              assert.deepEqual(after.throttle, before.throttle, `${where}: a second step`)
              toBreaker = (before.throttle?.streak ?? 0) > THROTTLE_HOLD_MS.length
              seen.together++
            } else {
              assert.notDeepEqual(after.throttle, null, where)
              toBreaker = (after.throttle?.streak ?? 0) > THROTTLE_HOLD_MS.length
              at.throttle = step
            }
          }
          if (failure.kind === 'admin-pause') at.adminPause = step
          if (!toBreaker) assert.deepEqual(after.breaker, before.breaker, where)
          else if (at.breaker > done.began) {
            seen.together++
            if (before.breaker.until !== null) {
              assert.deepEqual(after.breaker, before.breaker, `${where}: a second trip`)
            } else {
              const together = { beside: true, most }
              const expect = breakerFailure(before.breaker, done.id, now, together)
              assert.deepEqual(after.breaker, expect.state, `${where}: not noted`)
              if (expect.tripped) at.breaker = step
              else assert.equal(after.breaker.failures, before.breaker.failures, `${where}: a step`)
            }
          } else {
            seen.counted++
            at.breaker = step
            const together = { beside: false, most }
            assert.deepEqual(
              after.breaker,
              breakerFailure(before.breaker, done.id, now, together).state,
              `${where}: not counted`,
            )
          }
        }
      }
    }
  } finally {
    store.close()
  }
}

describe('random runs of reviews', () => {
  for (const places of [1, 2, 3, 4]) {
    it(`hold the rules with ${places} ${places === 1 ? 'place' : 'places'}`, async () => {
      for (let seed = 1; seed <= 150; seed++) await run(seed, places)
    })
  }

  it('met the cases they are about', () => {
    for (const [what, count] of Object.entries(seen)) assert.ok(count > 100, `${what}: ${count}`)
  })
})
