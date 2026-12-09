import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_POLL_SECONDS, nextDelayMs, pollSeconds } from '../../src/core/pacing.js'
import type { WatchFailure } from '../../src/core/watch-types.js'
import { scriptedRng } from '../fakes.js'

const middle = scriptedRng(0.5) // jitter factor exactly 1

describe('X-Poll-Interval', () => {
  it('follows what GitHub says, within bounds, and defaults to 60', () => {
    assert.equal(pollSeconds('60'), 60)
    assert.equal(pollSeconds('120'), 120)
    assert.equal(pollSeconds('5'), 30)
    assert.equal(pollSeconds('999999'), 3600)
    assert.equal(pollSeconds(undefined), DEFAULT_POLL_SECONDS)
    assert.equal(pollSeconds('soon'), DEFAULT_POLL_SECONDS)
    assert.equal(pollSeconds('-3'), DEFAULT_POLL_SECONDS)
  })
})

describe('the wait before the next pass', () => {
  const failure = (kind: WatchFailure['kind'], retryAfterMs?: number): WatchFailure => ({
    kind,
    message: 'x',
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  })
  const delay = (n: number, f: WatchFailure, rng = middle): number =>
    nextDelayMs({ pollSeconds: 60, failure: f, consecutiveFailures: n, rng })

  it('is the poll interval after a good pass, spread by 5% either way', () => {
    assert.equal(nextDelayMs({ pollSeconds: 60, consecutiveFailures: 0, rng: middle }), 60_000)
    assert.equal(
      nextDelayMs({ pollSeconds: 60, consecutiveFailures: 0, rng: scriptedRng(0) }),
      57_000,
    )
    assert.equal(
      nextDelayMs({ pollSeconds: 60, consecutiveFailures: 0, rng: scriptedRng(1) }),
      63_000,
    )
  })

  it('doubles after each failure in a row, up to a cap', () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6].map((n) => delay(n, failure('network'))),
      [60_000, 60_000, 120_000, 240_000, 480_000, 900_000],
    )
    assert.equal(delay(40, failure('network')), 900_000)
  })

  it('waits longer for a problem a person must fix', () => {
    assert.equal(delay(1, failure('auth')), 300_000)
    assert.equal(delay(30, failure('token_unavailable')), 3_600_000)
    assert.equal(delay(1, failure('account_unavailable')), 300_000)
    assert.equal(delay(30, failure('account_mismatch')), 3_600_000)
  })

  it('never waits less than GitHub asked, and only adds to it', () => {
    assert.equal(delay(1, failure('rate_limited', 600_000), scriptedRng(0)), 600_000)
    assert.equal(delay(1, failure('rate_limited', 600_000), scriptedRng(1)), 660_000)
    assert.ok(delay(1, failure('rate_limited', 600_000), scriptedRng(0)) >= 600_000)
    assert.equal(delay(1, failure('rate_limited', 5_000)), 60_000)
    assert.equal(delay(1, failure('rate_limited', 10 * 3_600_000), scriptedRng(0)), 7_200_000)
  })

  it('does not overflow after many failures', () => {
    assert.equal(delay(10_000, failure('server')), 900_000)
  })
})
