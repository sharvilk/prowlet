// When Claude is next asked during a usage-limit wait, and the words the menu, `status` and the terminal say it in.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { healthLine } from '../../src/core/command-inbox.js'
import { buildMenuModel, ROW_HARD_MAX } from '../../src/core/menubar-model.js'
import type { UsagePause } from '../../src/core/usageLimit.js'
import { nextCheckAt, shortWhen, waitCheck } from '../../src/core/usageLimit.js'
import { healthDocument, healthView } from '../../src/core/views.js'
import type { HealthInput } from '../../src/core/views.js'
import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import { inbox } from '../menubarFixtures.js'

const MIN = 60_000
const HOUR = 60 * MIN
const LA = 'America/Los_Angeles'
const NOW = Date.parse('2026-12-28T18:22:00Z') // 10:22 in Los Angeles
const WAIT: UsagePause = {
  until: NOW + 150 * MIN, // 12:52
  hits: 1,
  relimits: 0,
  cleared: false,
  failedChecks: 0,
  at: NOW,
  scope: 'session',
  source: 'reset',
  resetText: null,
}
const free = { reviewing: false, quietUntil: (): number | null => null }

describe('the next check of a wait', () => {
  const next = (over: Partial<UsagePause>, now = NOW) => nextCheckAt({ ...WAIT, ...over }, now)

  it('is 15 minutes after the limit or the last check, doubled after an early answer', () => {
    assert.equal(next({}), NOW + 15 * MIN)
    assert.equal(next({ checkedAt: NOW - 5 * MIN }), NOW + 10 * MIN)
    assert.equal(next({ early: 1 }), NOW + 30 * MIN)
  })

  it('is now when due, and a minute after the last check when asked or switched', () => {
    assert.equal(next({ checkedAt: NOW - HOUR }), NOW)
    for (const asked of [{ asked: true }, { switched: true }]) {
      assert.equal(next(asked), NOW)
      assert.equal(next({ ...asked, checkedAt: NOW - 20_000 }), NOW + 40_000)
      assert.equal(next({ ...asked, failedChecks: 1 }), NOW)
    }
  })

  it('is none outside a wait, and none but its end while the check there is retried', () => {
    assert.equal(next({ cleared: true }), null)
    assert.equal(next({ until: NOW }), null)
    assert.equal(next({ failedChecks: 1 }), null)
  })

  it('is said as running or due, never as a time gone by', () => {
    const due = { ...WAIT, checkedAt: NOW - HOUR }
    assert.deepEqual(waitCheck(due, NOW, free), { checking: true })
    const running = { ...WAIT, checking: true, checkedAt: NOW - 30_000 }
    assert.deepEqual(waitCheck(running, NOW, free), { checking: true })
  })

  it('does not believe a check still running after five minutes', () => {
    const stale = { ...WAIT, checking: true, checkedAt: NOW - 6 * MIN }
    assert.deepEqual(waitCheck(stale, NOW, free), { nextCheck: NOW + 9 * MIN })
  })

  it('is not said past the end of the wait, when due behind a review, or moves to the end of quiet hours', () => {
    assert.deepEqual(waitCheck({ ...WAIT, until: NOW + 10 * MIN }, NOW, free), {})
    const due = { ...WAIT, checkedAt: NOW - HOUR }
    assert.deepEqual(waitCheck(due, NOW, { ...free, reviewing: true }), {})
    const quiet = { ...free, quietUntil: () => NOW + HOUR }
    assert.deepEqual(waitCheck(due, NOW, quiet), { nextCheck: NOW + HOUR })
    assert.deepEqual(waitCheck(due, NOW, { ...free, quietUntil: () => WAIT.until }), {})
  })

  it('writes a time of another day with its date', () => {
    assert.equal(shortWhen(WAIT.until, NOW, LA), '12:52')
    assert.equal(shortWhen(Date.parse('2026-12-29T08:30:00Z'), NOW, LA), 'Dec 29 00:30')
    assert.equal(shortWhen(Date.parse('2027-01-03T20:52:00Z'), NOW, LA), 'Jan 3 12:52')
    assert.equal(shortWhen(WAIT.until, NOW, 'Asia/Kolkata'), 'Dec 29 02:22')
  })
})

const health = (pause: UsagePause | null, over: Partial<HealthInput> = {}) =>
  healthView({
    state: { ...INITIAL_WATCH_STATE, usageLimit: pause },
    lock: { held: true, pid: 7 },
    jobs: [],
    reviewsToday: 0,
    usage: [],
    failedLastDay: 0,
    zone: LA,
    now: NOW,
    ...over,
  })

const words = (pause: UsagePause, over: Partial<HealthInput> = {}) => {
  const view = health(pause, over)
  const model = buildMenuModel({
    inbox: { ...inbox({ health: healthDocument(view) }), generatedAt: new Date(NOW).toISOString() },
    windowEnabled: true,
    dailyCap: null,
  })
  const [status] = model.rows
  assert.ok(status?.kind === 'item')
  return { line: healthLine(view, NOW), menu: status.title, said: status.spoken, model }
}

describe('the next check in the menu and the health line', () => {
  it('stands beside the end of the wait, in the owner’s zone', () => {
    const w = words(WAIT)
    assert.equal(w.menu, 'Waiting for Claude until 12:52 · next check 10:37')
    assert.equal(w.said, 'Waiting for Claude, usage limit, until 12:52, next check 10:37')
    assert.match(w.line, /· waiting for Claude until 12:52 · next check 10:37$/)
    assert.equal(w.model.refreshAt, (NOW + 15 * MIN) / 1000)
  })

  it('says a check is under way', () => {
    const w = words({ ...WAIT, checking: true, checkedAt: NOW })
    assert.equal(w.menu, 'Waiting for Claude until 12:52 · checking now')
    assert.match(w.line, /waiting for Claude until 12:52 · checking now$/)
    assert.equal(w.model.refreshAt, WAIT.until / 1000)
  })

  it('keeps the menu row within its length, over midnight and days ahead', () => {
    const tomorrow = words({ ...WAIT, until: Date.parse('2026-12-29T08:30:00Z') })
    assert.equal(tomorrow.menu, 'Usage limit until Dec 29 00:30 · next check 10:37')
    const later = words({ ...WAIT, until: Date.parse('2027-01-03T20:52:00Z'), early: 4 })
    assert.equal(later.menu, 'Usage limit until Jan 3 12:52 · next check 14:22')
    const quiet = words(
      { ...WAIT, until: Date.parse('2027-01-13T20:52:00Z') },
      { schedule: { quietHours: { startMinute: 600, endMinute: 599 }, dailyCap: null } },
    )
    assert.equal(quiet.menu, 'Until Jan 13 12:52 · next check Dec 29 09:59')
    for (const w of [tomorrow, later, quiet]) assert.ok(w.menu.length <= ROW_HARD_MAX, w.menu)
  })

  it('says none while reviews are paused or no service runs', () => {
    const stopped = health(WAIT, { lock: { held: false } })
    assert.deepEqual(stopped.usageLimit, { until: WAIT.until })
    assert.match(healthLine(stopped, NOW), /waiting for Claude until 12:52$/)
    const paused = health(WAIT, {
      state: { ...INITIAL_WATCH_STATE, usageLimit: WAIT, paused: true },
    })
    assert.deepEqual(paused.usageLimit, { until: WAIT.until })
    assert.match(healthLine(paused, NOW), /waiting for Claude until 12:52$/)
  })

  it('says that it keeps checking only while a check can still come', () => {
    // the check at the end of the wait is being retried
    assert.match(
      healthLine(health({ ...WAIT, failedChecks: 1 }), NOW),
      /until 12:52 \(PRowlet keeps checking, so it may be sooner\)$/,
    )
    // quiet hours that outlast the wait hold every check back
    const quiet = health(WAIT, {
      schedule: { quietHours: { startMinute: 0, endMinute: 23 * 60 }, dailyCap: null },
    })
    assert.match(healthLine(quiet, NOW), /waiting for Claude until 12:52$/)
  })
})
