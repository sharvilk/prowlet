import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SKEW_EVERY_MS, clockVerdict, recordGithubDate } from '../../src/core/githubDate.js'
import type { GithubHttp } from '../../src/core/watch-ports.js'
import { fixedClock } from '../fakes.js'

const DAY = 86_400_000
const T0 = Date.parse('2026-12-20T12:00:00Z')

describe('clockVerdict', () => {
  it('is ok within a day either way, skewed past it, and unknown without a recent skew', () => {
    assert.equal(clockVerdict(T0, { skewMs: 0, readAt: T0 }), 'ok')
    assert.equal(clockVerdict(T0, { skewMs: DAY, readAt: T0 }), 'ok')
    assert.equal(clockVerdict(T0, { skewMs: DAY + 1, readAt: T0 }), 'skewed')
    assert.equal(clockVerdict(T0, { skewMs: -400 * DAY, readAt: T0 - 1000 }), 'skewed')
    assert.equal(clockVerdict(T0, null), 'unknown')
    assert.equal(clockVerdict(T0, { skewMs: 400 * DAY, readAt: T0 - 7 * DAY - 1 }), 'unknown')
    assert.equal(
      clockVerdict(T0, { skewMs: 0, readAt: T0 + 8 * DAY }),
      'unknown',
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
    const patches: unknown[] = []
    const fail = { on: false }
    let reads = 0
    const inner: GithubHttp = {
      get: () => {
        reads++
        return Promise.resolve({ status, headers, body: { ok: true } })
      },
    }
    const http = recordGithubDate(inner, {
      clock,
      store: {
        patchState: (patch) => {
          if (fail.on) throw new Error('locked')
          patches.push(patch)
        },
      },
    })
    return { clock, http, patches, fail, reads: () => reads }
  }

  it('records GitHub’s date minus the clock, with when it was read, and returns the response untouched', async () => {
    const r = rig()
    const res = await r.http.get('/user')
    assert.deepEqual(res, {
      status: 200,
      headers: { date: new Date(T0 + 5000).toUTCString() },
      body: { ok: true },
    })
    assert.deepEqual(r.patches, [{ clockSkew: { skewMs: 5000, readAt: T0 } }])
  })

  it('records at most once a minute', async () => {
    const r = rig()
    await r.http.get('/a')
    r.clock.set(T0 + SKEW_EVERY_MS - 1)
    await r.http.get('/b')
    assert.equal(r.patches.length, 1)
    r.clock.set(T0 + SKEW_EVERY_MS)
    await r.http.get('/c')
    assert.equal(r.patches.length, 2)
  })

  it('records nothing for a response with no date, an unreadable date, or an error status', async () => {
    for (const r of [rig(200, {}), rig(200, { date: 'not a date' }), rig(500), rig(404)]) {
      await r.http.get('/x')
      assert.deepEqual(r.patches, [])
    }
  })

  it('does not fail a read when the state cannot be written', async () => {
    const r = rig()
    r.fail.on = true
    assert.equal((await r.http.get('/x')).status, 200)
  })
})
