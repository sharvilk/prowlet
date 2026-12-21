import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SKEW_FRESH_MS, createClockWatch, recordGithubDate } from '../../src/core/githubDate.js'
import { SWEEP_EVERY_MS } from '../../src/core/retention.js'
import { createRetentionSweeper } from '../../src/core/retentionSweeper.js'
import type { GithubHttp } from '../../src/core/watch-ports.js'
import { fixedClock } from '../fakes.js'

const DAY = 86_400_000
const T0 = Date.parse('2026-12-20T12:00:00Z')

/** A sweeper, a clock, and a GitHub whose own clock is `github.at` (every answer carries it as its date). */
const rig = () => {
  const clock = fixedClock(T0)
  const calls: { at: number; days: number }[] = []
  const said: string[] = []
  const fault = { fails: false, deleted: {} as Record<string, number> }
  const watch = createClockWatch()
  const github = { at: T0, online: true }
  const http: GithubHttp = recordGithubDate(
    {
      get: () =>
        github.online
          ? Promise.resolve({
              status: 200,
              headers: { date: new Date(github.at).toUTCString() },
              body: [],
            })
          : Promise.reject(new Error('offline')),
    },
    { clock, watch },
  )
  let days = 7
  const sweeper = createRetentionSweeper({
    store: {
      sweepRetention: (at, keep) => {
        calls.push({ at, days: keep })
        if (fault.fails) throw new Error('the database is locked')
        return { deleted: fault.deleted }
      },
    },
    clock,
    keepReviewDays: () => days,
    say: (line) => said.push(line),
    watch,
  })
  /** One GitHub read, then the clock and GitHub move together by `by`. */
  const answer = async (): Promise<void> => {
    await http.get('/user')
  }
  const move = (by: number): void => {
    clock.set(clock.now() + by)
    github.at += by
  }
  return {
    clock,
    calls,
    said,
    fault,
    sweeper,
    github,
    answer,
    move,
    setDays: (n: number) => (days = n),
  }
}

describe('the retention sweeper', () => {
  it('waits, silently, until GitHub has answered and agrees, then sweeps at once', async () => {
    const r = rig()
    r.sweeper.run()
    r.sweeper.run()
    assert.deepEqual([r.calls, r.said], [[], []])
    await r.answer()
    r.sweeper.run()
    assert.deepEqual(r.calls, [{ at: T0, days: 7 }])
  })

  it('then sweeps at most once an hour, with the setting as it reads then', async () => {
    const r = rig()
    await r.answer()
    r.sweeper.run()
    r.sweeper.run()
    r.move(SWEEP_EVERY_MS - 60_000)
    await r.answer()
    r.sweeper.run()
    assert.equal(r.calls.length, 1)
    r.setDays(30)
    r.move(60_000)
    await r.answer()
    r.sweeper.run()
    assert.deepEqual(r.calls[1], { at: T0 + SWEEP_EVERY_MS, days: 30 })
  })

  it('never throws, tells a failure once, and tells it again only after a sweep worked in between', async () => {
    const r = rig()
    const next = async (): Promise<void> => {
      r.move(SWEEP_EVERY_MS)
      await r.answer()
      r.sweeper.run()
    }
    await r.answer()
    r.fault.fails = true
    r.sweeper.run()
    await next()
    assert.equal(r.said.length, 1)
    assert.match(
      r.said[0] as string,
      /removed nothing: the database is locked; it tries again in an hour/,
    )
    r.fault.fails = false
    await next()
    r.fault.fails = true
    await next()
    assert.equal(r.said.length, 2)
    assert.equal(r.calls.length, 4, 'a failure does not stop the later sweeps')
  })

  it('tells once what the first sweep that removed anything removed, and not the later ones', async () => {
    const r = rig()
    await r.answer()
    r.sweeper.run()
    assert.deepEqual(r.said, [], 'a sweep that removed nothing says nothing')
    r.fault.deleted = { review_records: 120, jobs: 30 }
    r.move(SWEEP_EVERY_MS)
    await r.answer()
    r.sweeper.run()
    assert.deepEqual(r.said, [
      'the retention sweep removed rows past their time: review_records 120, jobs 30',
    ])
    r.move(SWEEP_EVERY_MS)
    await r.answer()
    r.sweeper.run()
    assert.equal(r.said.length, 1)
  })
})

describe('the sweeper against GitHub’s clock', () => {
  it('after a forward jump and a restart, waits for an answer that agrees (the start’s own writes at the jumped time are not evidence)', async () => {
    // a new process: no skew yet, the clock 400 days ahead of GitHub's
    const r = rig()
    r.clock.set(T0 + 400 * DAY)
    r.sweeper.run()
    assert.equal(r.calls.length, 0)
    await r.answer()
    r.sweeper.run()
    r.sweeper.run()
    assert.equal(r.calls.length, 0, 'the first answer shows the clock 400 days off')
    assert.equal(r.said.length, 1)
    assert.match(r.said[0] as string, /differs from GitHub's by more than a day/)
    // the clock is put right
    r.clock.set(T0 + 3 * SWEEP_EVERY_MS)
    r.github.at = T0 + 3 * SWEEP_EVERY_MS
    await r.answer()
    r.sweeper.run()
    assert.equal(r.calls.length, 1)
  })

  it('does not sweep on an old skew after a forward jump of six days, before a response is read', async () => {
    const r = rig()
    await r.answer()
    r.sweeper.run()
    assert.equal(r.calls.length, 1)
    r.clock.set(T0 + 6 * DAY)
    r.sweeper.run()
    assert.equal(r.calls.length, 1, 'the skew read before the jump is stale')
    await r.answer()
    r.sweeper.run()
    assert.equal(r.calls.length, 1, 'and the first response after it shows the clock six days off')
    assert.equal(r.said.length, 1)
  })

  it('sweeps right after the first response when a machine wakes from three days of sleep', async () => {
    const r = rig()
    await r.answer()
    r.sweeper.run()
    r.move(3 * DAY)
    r.sweeper.run()
    assert.equal(r.calls.length, 1, 'awake, but nothing from GitHub yet')
    await r.answer()
    r.sweeper.run()
    assert.equal(r.calls.length, 2)
    assert.deepEqual(r.said, [])
  })

  it('waits a week offline without a sweep or an error, and sweeps when the network is back', async () => {
    const r = rig()
    await r.answer()
    r.sweeper.run()
    r.github.online = false
    for (let i = 0; i < 7 * 24; i++) {
      r.move(60 * 60_000)
      await r.answer().catch(() => undefined)
      r.sweeper.run()
    }
    assert.equal(r.calls.length, 1)
    assert.deepEqual(r.said, [])
    r.github.online = true
    await r.answer()
    r.sweeper.run()
    assert.equal(r.calls.length, 2)
  })

  it('does not sweep on a skew read more than ten minutes ago', async () => {
    const r = rig()
    await r.answer()
    r.clock.set(T0 + SKEW_FRESH_MS + 1)
    r.sweeper.run()
    assert.equal(r.calls.length, 0)
  })

  it('tells a fresh skew of more than a day once, and again after the clock agreed in between', async () => {
    const r = rig()
    r.github.at = T0 - 2 * DAY
    await r.answer()
    r.sweeper.run()
    r.move(SWEEP_EVERY_MS)
    await r.answer()
    r.sweeper.run()
    assert.equal(r.said.length, 1)
    r.github.at = r.clock.now()
    r.move(SWEEP_EVERY_MS)
    await r.answer()
    r.sweeper.run()
    assert.equal(r.calls.length, 1)
    r.github.at -= 3 * DAY
    r.move(SWEEP_EVERY_MS)
    await r.answer()
    r.sweeper.run()
    assert.equal(r.said.length, 2)
  })

  it('a response without a date header changes nothing', async () => {
    const watch = createClockWatch()
    const clock = fixedClock(T0)
    const http = recordGithubDate(
      { get: () => Promise.resolve({ status: 200, headers: {}, body: null }) },
      { clock, watch },
    )
    await http.get('/user')
    assert.equal(watch.latest(), null)
  })
})
