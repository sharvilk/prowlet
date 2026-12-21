import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { recordGithubDate } from '../../src/core/githubDate.js'
import { SWEEP_EVERY_MS } from '../../src/core/retention.js'
import { createRetentionSweeper } from '../../src/core/retentionSweeper.js'
import type { GithubHttp } from '../../src/core/watch-ports.js'
import { fixedClock } from '../fakes.js'

const DAY = 86_400_000
const T0 = Date.parse('2026-12-20T12:00:00Z')

type Skew = { skewMs: number; readAt: number } | null

const rig = () => {
  const clock = fixedClock(T0)
  const calls: { at: number; days: number; trusted: boolean | undefined }[] = []
  const said: string[] = []
  const fault = {
    fails: false,
    skipped: false,
    deleted: {} as Record<string, number>,
  }
  const state = { clockSkew: null as Skew }
  let days = 7
  const store = {
    getState: () => state as never,
    patchState: (patch: { clockSkew?: Skew }) => {
      if (patch.clockSkew !== undefined) state.clockSkew = patch.clockSkew
    },
    sweepRetention: (at: number, keep: number, trusted?: boolean) => {
      calls.push({ at, days: keep, trusted })
      if (fault.fails) throw new Error('the database is locked')
      return { deleted: fault.deleted, skipped: fault.skipped }
    },
  }
  const sweeper = createRetentionSweeper({
    store,
    clock,
    keepReviewDays: () => days,
    say: (line) => said.push(line),
  })
  const tick = (): void => clock.set(clock.now() + SWEEP_EVERY_MS)
  return {
    tick,
    clock,
    calls,
    said,
    fault,
    sweeper,
    state,
    store,
    setDays: (n: number) => (days = n),
  }
}

/** A GitHub whose clock reads `at()`: every response carries its date header. */
const github = (at: () => number): GithubHttp => ({
  get: () =>
    Promise.resolve({
      status: 200,
      headers: { date: new Date(at()).toUTCString() },
      body: [],
    }),
})

describe('the retention sweeper', () => {
  it('sweeps on the first call, then at most once an hour, with the setting as it reads then', () => {
    const r = rig()
    r.sweeper.run()
    r.sweeper.run()
    assert.deepEqual(r.calls, [{ at: T0, days: 7, trusted: false }])
    r.clock.set(T0 + SWEEP_EVERY_MS - 1)
    r.sweeper.run()
    assert.equal(r.calls.length, 1)
    r.setDays(30)
    r.clock.set(T0 + SWEEP_EVERY_MS)
    r.sweeper.run()
    assert.deepEqual(r.calls[1], { at: T0 + SWEEP_EVERY_MS, days: 30, trusted: false })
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

  it('says once that the store skipped a sweep for the newest row, and again after one that was not', () => {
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

describe('the sweeper against GitHub’s clock', () => {
  it('skips every sweep while the clock is 400 days off GitHub’s, tells once, and sweeps again once it is right', async () => {
    const r = rig()
    const real = T0 + 10 * SWEEP_EVERY_MS
    const http = recordGithubDate(
      github(() => real),
      { clock: r.clock, store: r.store },
    )
    await http.get('/user')
    r.sweeper.run()
    assert.equal(r.calls.length, 1, 'with the clocks agreeing it sweeps')
    r.clock.set(real + 400 * DAY)
    await http.get('/user')
    for (let i = 0; i < 4; i++) {
      r.tick()
      await http.get('/user')
      r.sweeper.run()
    }
    assert.equal(r.calls.length, 1, 'no sweep at the jumped time')
    assert.equal(r.said.length, 1)
    assert.match(r.said[0] as string, /differs from GitHub's by more than a day/)
    r.clock.set(real + 3 * SWEEP_EVERY_MS)
    await http.get('/user')
    r.sweeper.run()
    assert.equal(r.calls.length, 2, 'the clock is right again, a sweep runs at once')
    assert.equal(r.calls[1]?.trusted, true)
  })

  it('sweeps normally after a machine slept three days, though every row is old', async () => {
    const r = rig()
    let github3 = T0
    const http = recordGithubDate(
      github(() => github3),
      { clock: r.clock, store: r.store },
    )
    await http.get('/user')
    r.sweeper.run()
    // asleep: the wall clock and GitHub's date both move three days
    r.clock.set(T0 + 3 * DAY)
    github3 = T0 + 3 * DAY
    await http.get('/user')
    r.sweeper.run()
    assert.deepEqual(r.said, [])
    assert.equal(r.calls.length, 2)
    assert.equal(
      r.calls[1]?.trusted,
      true,
      'the newest-row check is not needed: GitHub agrees with the clock',
    )
  })

  it('also sweeps after the sleep before the first response, on the skew recorded before it', async () => {
    const r = rig()
    const http = recordGithubDate(
      github(() => T0),
      { clock: r.clock, store: r.store },
    )
    await http.get('/user')
    r.clock.set(T0 + 3 * DAY)
    r.sweeper.run()
    assert.deepEqual(r.calls, [{ at: T0 + 3 * DAY, days: 7, trusted: true }])
  })

  it('falls back to the newest-row check with no skew recorded', () => {
    const r = rig()
    r.sweeper.run()
    assert.equal(r.calls[0]?.trusted, false)
  })

  it('counts a skew read more than seven days ago as unknown, even a skewed one', () => {
    const r = rig()
    r.state.clockSkew = { skewMs: 400 * DAY, readAt: T0 - 8 * DAY }
    r.sweeper.run()
    assert.equal(r.calls.length, 1)
    assert.equal(r.calls[0]?.trusted, false)
    const fresh = rig()
    fresh.state.clockSkew = { skewMs: 0, readAt: T0 - 6 * DAY }
    fresh.sweeper.run()
    assert.equal(fresh.calls[0]?.trusted, true)
  })

  it('a response without a date header changes nothing', async () => {
    const r = rig()
    const http = recordGithubDate(
      { get: () => Promise.resolve({ status: 200, headers: {}, body: null }) },
      { clock: r.clock, store: r.store },
    )
    await http.get('/user')
    assert.equal(r.state.clockSkew, null)
  })
})
