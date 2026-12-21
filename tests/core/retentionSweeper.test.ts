import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SWEEP_EVERY_MS } from '../../src/core/retention.js'
import { createRetentionSweeper } from '../../src/core/retentionSweeper.js'
import { fixedClock } from '../fakes.js'

const rig = () => {
  const clock = fixedClock(1_000_000)
  const calls: { at: number; days: number }[] = []
  const said: string[] = []
  const fault = { fails: false }
  let days = 7
  const sweeper = createRetentionSweeper({
    store: {
      sweepRetention: (at, keep) => {
        calls.push({ at, days: keep })
        if (fault.fails) throw new Error('the database is locked')
        return { deleted: {} }
      },
    },
    clock,
    keepReviewDays: () => days,
    say: (line) => said.push(line),
  })
  const tick = (): void => clock.set(clock.now() + SWEEP_EVERY_MS)
  return { tick, clock, calls, said, fault, sweeper, setDays: (n: number) => (days = n) }
}

describe('the retention sweeper', () => {
  it('sweeps on the first call, then at most once an hour, with the setting as it reads then', () => {
    const r = rig()
    r.sweeper.run()
    r.sweeper.run()
    assert.deepEqual(r.calls, [{ at: 1_000_000, days: 7 }])
    r.clock.set(1_000_000 + SWEEP_EVERY_MS - 1)
    r.sweeper.run()
    assert.equal(r.calls.length, 1)
    r.setDays(30)
    r.clock.set(1_000_000 + SWEEP_EVERY_MS)
    r.sweeper.run()
    assert.deepEqual(r.calls[1], { at: 1_000_000 + SWEEP_EVERY_MS, days: 30 })
  })

  it('never throws, tells a failure once, and tells it again only after a sweep worked in between', () => {
    const r = rig()
    r.fault.fails = true
    r.sweeper.run()
    r.tick()
    r.sweeper.run()
    assert.equal(r.said.length, 1)
    assert.match(
      r.said[0] as string,
      /removed nothing: the database is locked; it tries again in an hour/,
    )
    r.fault.fails = false
    r.tick()
    r.sweeper.run()
    r.fault.fails = true
    r.tick()
    r.sweeper.run()
    assert.equal(r.said.length, 2)
    assert.equal(r.calls.length, 4, 'a failure does not stop the later sweeps')
  })
})
