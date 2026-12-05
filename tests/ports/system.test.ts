import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { systemClock } from '../../src/ports/clock.js'
import { systemRng } from '../../src/ports/random.js'

describe('system clock and randomness', () => {
  it('the clock reads the current time', () => {
    const before = Date.now()
    const now = systemClock.now()
    assert.ok(now >= before && now <= Date.now())
  })

  it('the Rng returns numbers in [0, 1) that vary', () => {
    const draws = Array.from({ length: 200 }, () => systemRng.next())
    assert.ok(draws.every((draw) => draw >= 0 && draw < 1))
    assert.ok(new Set(draws).size > 100)
  })
})
