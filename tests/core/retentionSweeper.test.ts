import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SWEEP_EVERY_MS } from '../../src/core/retention.js'
import { createRetentionSweeper } from '../../src/core/retentionSweeper.js'
import { fixedClock } from '../fakes.js'

const rig = () => {
  const clock = fixedClock(1_000_000)
  const calls: { at: number; days: number }[] = []
  const said: string[] = []
  const fault = {
    fails: false,
    skipped: false,
    deleted: {} as Record<string, number>,
  }
  let days = 7
  const sweeper = createRetentionSweeper({
    store: {
      sweepRetention: (at, keep) => {
        calls.push({ at, days: keep })
        if (fault.fails) throw new Error('the database is locked')
        return { deleted: fault.deleted, skipped: fault.skipped }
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

  it('tells once what the first sweep that removed anything removed, and not the later ones', () => {
    const r = rig()
    r.sweeper.run()
    assert.deepEqual(r.said, [], 'a sweep that removed nothing says nothing')
    r.fault.deleted = { review_records: 120, jobs: 30 }
    r.tick()
    r.sweeper.run()
    assert.deepEqual(r.said, [
      'the retention sweep removed rows past their time: review_records 120, jobs 30',
    ])
    r.tick()
    r.sweeper.run()
    assert.equal(r.said.length, 1)
  })

  it('says once that a sweep was skipped for a jumped clock, and again after one that was not', () => {
    const r = rig()
    r.fault.skipped = true
    r.sweeper.run()
    r.tick()
    r.sweeper.run()
    assert.equal(r.said.length, 1)
    assert.match(r.said[0] as string, /skipped: the clock reads more than a day past/)
    r.fault.skipped = false
    r.tick()
    r.sweeper.run()
    r.fault.skipped = true
    r.tick()
    r.sweeper.run()
    assert.equal(r.said.length, 2)
  })
})
