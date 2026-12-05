import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  BREAKER_PAUSES_MS,
  BREAKER_THRESHOLD,
  INITIAL_BREAKER,
  breakerFailure,
  breakerHold,
  readBreaker,
} from '../../src/core/breaker.js'
import type { BreakerState } from '../../src/core/breaker.js'

const NOW = 5_000_000

function fails(state: BreakerState, jobs: number[], now = NOW) {
  let current = state
  let last: ReturnType<typeof breakerFailure> | undefined
  for (const id of jobs) {
    last = breakerFailure(current, id, now)
    current = last.state
  }
  return last as ReturnType<typeof breakerFailure>
}

describe('the circuit breaker', () => {
  it('does not trip below the threshold', () => {
    assert.equal(BREAKER_THRESHOLD, 3)
    assert.equal(fails(INITIAL_BREAKER, [1, 2]).tripped, false)
  })

  it('trips on the third failure in a row when two jobs are among them, and holds 15 minutes', () => {
    const r = fails(INITIAL_BREAKER, [1, 2, 3])
    assert.equal(r.tripped, true)
    assert.equal(r.newEpisode, true)
    assert.equal(r.state.until, NOW + 15 * 60_000)
    assert.equal(r.state.trips, 1)
  })

  it('does not trip on one job failing again and again: that is the job, and its own attempts end it', () => {
    const r = fails(INITIAL_BREAKER, [1, 1, 1, 1, 1])
    assert.equal(r.tripped, false)
    assert.equal(r.state.failures, 5)
  })

  it('trips when a second job fails after a long streak of the first', () => {
    assert.equal(fails(INITIAL_BREAKER, [1, 1, 1, 2]).tripped, true)
  })

  it('stays one short after a trip so the next failure trips again, with the longer waits and the same episode', () => {
    let state = fails(INITIAL_BREAKER, [1, 2, 3]).state
    const waits: number[] = []
    for (let n = 0; n < 4; n++) {
      const r = breakerFailure(state, 9, NOW)
      assert.equal(r.tripped, true)
      assert.equal(r.newEpisode, false)
      waits.push((r.state.until ?? 0) - NOW)
      state = r.state
    }
    assert.deepEqual(waits, [
      BREAKER_PAUSES_MS[1],
      BREAKER_PAUSES_MS[2],
      BREAKER_PAUSES_MS[2],
      BREAKER_PAUSES_MS[2],
    ])
    assert.equal(BREAKER_PAUSES_MS[2], 60 * 60_000)
  })

  it('holds only until its end', () => {
    const state = fails(INITIAL_BREAKER, [1, 2, 3]).state
    assert.equal(breakerHold(state, NOW), NOW + 15 * 60_000)
    assert.equal(breakerHold(state, NOW + 15 * 60_000), null)
    assert.equal(breakerHold(INITIAL_BREAKER, NOW), null)
  })

  it('never reads a hold as longer than the longest hold from now, so a clock set back cannot stretch it', () => {
    const state = fails(INITIAL_BREAKER, [1, 2, 3]).state
    const setBack = NOW - 6 * 60 * 60_000
    assert.equal(breakerHold(state, setBack), setBack + 60 * 60_000)
    assert.equal(breakerHold(state, NOW - 10 * 60_000), NOW + 15 * 60_000)
  })

  it('reads a stored value that is not a whole breaker as the initial state', () => {
    assert.deepEqual(readBreaker(null), INITIAL_BREAKER)
    assert.deepEqual(readBreaker({ failures: 'x' }), INITIAL_BREAKER)
    assert.deepEqual(readBreaker({ ...INITIAL_BREAKER, until: NaN }), INITIAL_BREAKER)
    const good = { failures: 2, firstJobId: 4, mixed: true, trips: 1, until: 9, raised: true }
    assert.deepEqual(readBreaker(good), good)
  })
})
