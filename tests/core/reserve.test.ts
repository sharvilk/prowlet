// The request reserve: reading GitHub's rate-limit headers, when it holds, and the guard that refuses a
// background read while it does.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { GithubError } from '../../src/core/github-errors.js'
import { createReserve, readRate, readStoredReserve } from '../../src/core/reserve.js'
import { fixedClock } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'

const NOW = Date.parse('2026-12-07T10:00:00Z')
const RESET_S = NOW / 1000 + 20 * 60
const RESET = RESET_S * 1000

const rate = (remaining: number, extra: Record<string, string> = {}) => ({
  'x-ratelimit-remaining': String(remaining),
  'x-ratelimit-reset': String(RESET_S),
  ...extra,
})

function setup(limit: number | null) {
  const clock = fixedClock(NOW)
  const gh = new FakeGithub()
  let headers: Record<string, string> = rate(4000)
  gh.on('/x', () => json(200, {}, headers))
  const reserve = createReserve({ clock, limit: () => limit })
  const observed = reserve.observe(gh)
  const guarded = reserve.guard(observed)
  return {
    clock,
    gh,
    reserve,
    observed,
    guarded,
    answer: (h: Record<string, string>) => (headers = h),
  }
}

describe('readRate', () => {
  it('reads the remaining count and the reset as an instant in milliseconds', () => {
    assert.deepEqual(readRate(rate(321)), { remaining: 321, resetAt: RESET, budget: null })
  })
  it('ignores a bucket other than core, and headers that are missing or not whole numbers', () => {
    assert.equal(readRate(rate(5, { 'x-ratelimit-resource': 'search' })), null)
    assert.deepEqual(readRate(rate(5, { 'x-ratelimit-resource': 'core' })), {
      remaining: 5,
      resetAt: RESET,
      budget: null,
    })
    assert.equal(readRate({}), null)
    assert.equal(readRate({ 'x-ratelimit-remaining': '5' }), null)
    assert.equal(readRate({ 'x-ratelimit-remaining': 'a', 'x-ratelimit-reset': '1' }), null)
    assert.equal(readRate({ 'x-ratelimit-remaining': '-1', 'x-ratelimit-reset': '1' }), null)
  })
})

describe('readRate edge cases', () => {
  it('trims padded values and reads the hourly budget', () => {
    assert.deepEqual(
      readRate({
        'x-ratelimit-remaining': ' 12 ',
        'x-ratelimit-reset': ` ${RESET_S} `,
        'x-ratelimit-limit': ' 5000 ',
      }),
      { remaining: 12, resetAt: RESET, budget: 5000 },
    )
  })
  it('reads a reset already in the past as it is, and remaining 0', () => {
    assert.deepEqual(readRate({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1000' }), {
      remaining: 0,
      resetAt: 1_000_000,
      budget: null,
    })
  })
  it('leaves the budget unknown when the limit header is not a whole number', () => {
    assert.equal(readRate(rate(5, { 'x-ratelimit-limit': 'many' }))?.budget, null)
  })
})

describe('when the reserve holds', () => {
  it('holds with remaining 0, and not for a reset already in the past', async () => {
    const s = setup(500)
    s.answer(rate(0))
    await s.observed.get('/x')
    assert.equal(s.reserve.heldUntil(), RESET)
    const past = setup(500)
    past.answer({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(NOW / 1000 - 5) })
    await past.observed.get('/x')
    assert.equal(past.reserve.heldUntil(), null)
  })
  it("clamps a reset further ahead than GitHub's one-hour window", async () => {
    const s = setup(500)
    s.answer(rate(1, { 'x-ratelimit-reset': String(NOW / 1000 + 10 * 24 * 3600) }))
    await s.observed.get('/x')
    const held = s.reserve.heldUntil() ?? 0
    assert.ok(held > NOW && held <= NOW + 62 * 60_000, 'at most an hour and a little slack')
  })
  it('never lets a malformed reset extend a window that is still live', async () => {
    const s = setup(500)
    s.answer(rate(100))
    await s.observed.get('/x')
    for (let i = 0; i < 3; i++) {
      s.clock.set(NOW + (i + 1) * 60_000)
      s.answer(rate(1, { 'x-ratelimit-reset': String(NOW / 1000 + 10 * 24 * 3600) }))
      await s.observed.get('/x')
    }
    assert.equal(s.reserve.heldUntil(), RESET, 'the live window still ends when it did')
    assert.equal(s.reserve.remaining(), 100)
    s.clock.set(RESET + 1000)
    assert.equal(s.reserve.heldUntil(), null, 'and ends')
    s.answer(rate(1, { 'x-ratelimit-reset': String(NOW / 1000 + 10 * 24 * 3600) }))
    await s.observed.get('/x')
    assert.ok(
      (s.reserve.heldUntil() ?? 0) > RESET,
      'after the window passed a clamped one is taken once',
    )
  })
  it('keeps the lower count within one window, so an older answer arriving late cannot lift the hold', async () => {
    const s = setup(500)
    s.answer(rate(100))
    await s.observed.get('/x')
    s.answer(rate(900))
    await s.observed.get('/x')
    assert.equal(s.reserve.remaining(), 100)
    assert.equal(s.reserve.heldUntil(), RESET)
  })
  it('takes a newer window at once, and ignores an older one', async () => {
    const s = setup(500)
    s.answer(rate(100))
    await s.observed.get('/x')
    s.answer(rate(4000, { 'x-ratelimit-reset': String(RESET_S + 1800) }))
    await s.observed.get('/x')
    assert.equal(s.reserve.remaining(), 4000)
    assert.equal(s.reserve.heldUntil(), null)
    s.answer(rate(10, { 'x-ratelimit-reset': String(RESET_S) }))
    await s.observed.get('/x')
    assert.equal(s.reserve.remaining(), 4000, 'an answer of the earlier window is out of date')
  })
  it('reports the budget GitHub gave', async () => {
    const s = setup(500)
    s.answer(rate(100, { 'x-ratelimit-limit': '5000' }))
    await s.observed.get('/x')
    assert.equal(s.reserve.budget(), 5000)
  })
  it('holds until the reset when a response shows fewer requests left than the reserve', async () => {
    const s = setup(500)
    assert.equal(s.reserve.heldUntil(), null, 'nothing read yet')
    await s.observed.get('/x')
    assert.equal(s.reserve.heldUntil(), null, '4000 left is above 500')
    s.answer(rate(499))
    await s.observed.get('/x')
    assert.equal(s.reserve.heldUntil(), RESET)
    assert.equal(s.reserve.remaining(), 499)
  })
  it('does not hold at exactly the reserve', async () => {
    const s = setup(500)
    s.answer(rate(500))
    await s.observed.get('/x')
    assert.equal(s.reserve.heldUntil(), null)
  })
  it('never holds with no reserve set, however few requests are left', async () => {
    const s = setup(null)
    s.answer(rate(0))
    await s.observed.get('/x')
    assert.equal(s.reserve.heldUntil(), null)
    await s.guarded.get('/x')
  })
  it('lets go at the reset, and when a response of a new window shows enough again', async () => {
    const s = setup(500)
    s.answer(rate(10))
    await s.observed.get('/x')
    s.clock.set(RESET)
    assert.equal(s.reserve.heldUntil(), null, 'the hour has reset')
    s.clock.set(NOW)
    assert.equal(s.reserve.heldUntil(), RESET)
    s.answer(rate(4900, { 'x-ratelimit-reset': String(RESET_S + 1800) }))
    await s.observed.get('/x')
    assert.equal(s.reserve.heldUntil(), null)
  })
  it('is not set off by a search response, whose count is a separate small budget', async () => {
    const s = setup(500)
    s.answer(rate(29, { 'x-ratelimit-resource': 'search' }))
    await s.observed.get('/x')
    assert.equal(s.reserve.heldUntil(), null)
  })
  it('follows a reserve changed while it runs', async () => {
    const clock = fixedClock(NOW)
    const gh = new FakeGithub().on('/x', json(200, {}, rate(300)))
    let limit: number | null = null
    const reserve = createReserve({ clock, limit: () => limit })
    await reserve.observe(gh).get('/x')
    assert.equal(reserve.heldUntil(), null)
    limit = 500
    assert.equal(reserve.heldUntil(), RESET)
    limit = null
    assert.equal(reserve.heldUntil(), null)
  })
})

describe('the guard', () => {
  it('sends nothing while it holds and fails as a rate limit with the wait to the reset', async () => {
    const s = setup(500)
    s.answer(rate(100))
    await s.guarded.get('/x')
    s.gh.clear()
    await assert.rejects(
      () => s.guarded.get('/x'),
      (error: unknown) =>
        error instanceof GithubError &&
        error.kind === 'rate_limited' &&
        error.retryAfterMs === 20 * 60_000 &&
        error.reserved,
    )
    assert.deepEqual(s.gh.calls, [])
  })
  it('leaves the observed port alone: a publish read still goes through', async () => {
    const s = setup(500)
    s.answer(rate(100))
    await s.guarded.get('/x')
    s.gh.clear()
    const res = await s.observed.get('/x')
    assert.equal(res.status, 200)
    assert.equal(s.gh.calls.length, 1)
  })
})

describe('the stored hold', () => {
  it('is read only while whole and ahead of now', () => {
    const stored = { until: NOW + 1000, remaining: 12, limit: 500, budget: 5000 }
    assert.deepEqual(readStoredReserve(stored, NOW), { ...stored, dry: false })
    assert.equal(readStoredReserve({ ...stored, dry: true }, NOW)?.dry, true)
    assert.equal(readStoredReserve({ ...stored, until: NOW }, NOW), null)
    assert.equal(readStoredReserve({ ...stored, budget: undefined }, NOW)?.budget, null)
    assert.equal(readStoredReserve({ until: NOW + 1000 }, NOW), null)
    assert.equal(readStoredReserve(null, NOW), null)
    assert.equal(readStoredReserve('x', NOW), null)
  })
})
