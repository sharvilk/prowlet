import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  SKEW_EVERY_MS,
  SKEW_FRESH_MS,
  clockVerdict,
  createClockWatch,
  recordGithubDate,
} from '../../src/core/githubDate.js'
import type { GithubHttp } from '../../src/core/watch-ports.js'
import { fixedClock } from '../fakes.js'

const DAY = 86_400_000
const T0 = Date.parse('2026-12-20T12:00:00Z')

describe('clockVerdict', () => {
  it('is ok within a day either way, skewed past it, and waiting without a fresh skew', () => {
    assert.equal(clockVerdict(T0, { skewMs: 0, readAt: T0 }), 'ok')
    assert.equal(clockVerdict(T0, { skewMs: DAY, readAt: T0 }), 'ok')
    assert.equal(clockVerdict(T0, { skewMs: DAY + 1, readAt: T0 }), 'skewed')
    assert.equal(clockVerdict(T0, { skewMs: -400 * DAY, readAt: T0 - 1000 }), 'skewed')
    assert.equal(clockVerdict(T0, null), 'waiting')
    assert.equal(clockVerdict(T0 + SKEW_FRESH_MS, { skewMs: 0, readAt: T0 }), 'ok')
    assert.equal(clockVerdict(T0 + SKEW_FRESH_MS + 1, { skewMs: 0, readAt: T0 }), 'waiting')
    assert.equal(
      clockVerdict(T0, { skewMs: 0, readAt: T0 + SKEW_FRESH_MS + 1 }),
      'waiting',
      'from the future',
    )
  })
})

describe('recordGithubDate', () => {
  const rig = (
    status = 200,
    headers: Record<string, string> = { date: new Date(T0 + 5000).toUTCString() },
  ) => {
    const clock = fixedClock(T0)
    const watch = createClockWatch()
    const inner: GithubHttp = {
      get: () => Promise.resolve({ status, headers, body: { ok: true } }),
    }
    return { clock, watch, http: recordGithubDate(inner, { clock, watch }) }
  }

  it('notes GitHub’s date minus the clock, with when it was read, and returns the response untouched', async () => {
    const r = rig()
    const res = await r.http.get('/user')
    assert.deepEqual(res, {
      status: 200,
      headers: { date: new Date(T0 + 5000).toUTCString() },
      body: { ok: true },
    })
    assert.deepEqual(r.watch.latest(), { skewMs: 5000, readAt: T0 })
  })

  it('notes at most once a minute', async () => {
    const r = rig()
    await r.http.get('/a')
    r.clock.set(T0 + SKEW_EVERY_MS - 1)
    await r.http.get('/b')
    assert.equal(r.watch.latest()?.readAt, T0)
    r.clock.set(T0 + SKEW_EVERY_MS)
    await r.http.get('/c')
    assert.equal(r.watch.latest()?.readAt, T0 + SKEW_EVERY_MS)
  })

  it('notes nothing for a response with no date, an unreadable date, or an error status', async () => {
    for (const r of [rig(200, {}), rig(200, { date: 'not a date' }), rig(500), rig(404)]) {
      await r.http.get('/x')
      assert.equal(r.watch.latest(), null)
    }
  })
})
