import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  formatLocal,
  hourStart,
  isValidTimeZone,
  localDay,
  minuteOfDay,
  nextLocalTime,
  startOfLocalDay,
  startOfNextLocalDay,
  wallInstants,
} from '../../src/core/zonedTime.js'

const LA = 'America/Los_Angeles'
const at = (iso: string): number => Date.parse(iso)

describe('time zones', () => {
  it('knows real zones and refuses made-up ones', () => {
    assert.equal(isValidTimeZone(LA), true)
    assert.equal(isValidTimeZone('Asia/Kolkata'), true)
    assert.equal(isValidTimeZone('Mars/Base'), false)
    assert.equal(isValidTimeZone(''), false)
  })

  it('names the local day, which differs from the UTC day', () => {
    assert.equal(localDay(at('2026-11-26T07:30:00Z'), LA), '2026-11-25') // 23:30 PST
    assert.equal(localDay(at('2026-11-26T08:30:00Z'), LA), '2026-11-26') // 00:30 PST
    assert.equal(localDay(at('2026-11-25T20:00:00Z'), 'Asia/Kolkata'), '2026-11-26') // 01:30 IST
    assert.equal(formatLocal(at('2026-11-25T23:45:00Z'), LA), '2026-11-25 15:45')
    assert.equal(minuteOfDay(at('2026-11-25T23:45:00Z'), LA), 15 * 60 + 45)
  })

  it('reads midnight as 00:00, never 24:00', () => {
    assert.equal(minuteOfDay(at('2026-11-26T08:00:00Z'), LA), 0)
    assert.equal(localDay(at('2026-11-26T08:00:00Z'), LA), '2026-11-26')
  })
})

describe('a local time on a date', () => {
  const day = { year: 2026, month: 3, day: 8 }

  it('is one instant on an ordinary day', () => {
    assert.deepEqual(wallInstants(LA, { year: 2026, month: 11, day: 25 }, 15, 45), [
      at('2026-11-25T23:45:00Z'),
    ])
  })

  it('uses the instant the missing time had under the old offset when the clocks jump over it (02:30 reads 03:30)', () => {
    // 2026-03-08: 02:00 PST becomes 03:00 PDT, so 02:30 does not exist.
    assert.deepEqual(wallInstants(LA, day, 2, 30), [at('2026-03-08T10:30:00Z')])
    assert.equal(formatLocal(at('2026-03-08T10:30:00Z'), LA), '2026-03-08 03:30')
  })

  it('is two instants, earliest first, when the clocks go back across it', () => {
    // 2026-11-01: 02:00 PDT becomes 01:00 PST, so 01:30 happens twice.
    assert.deepEqual(wallInstants(LA, { year: 2026, month: 11, day: 1 }, 1, 30), [
      at('2026-11-01T08:30:00Z'),
      at('2026-11-01T09:30:00Z'),
    ])
  })
})

describe('the next time the clock reads', () => {
  it('is today when it has not come yet, tomorrow when it has, and never now itself', () => {
    const read = { hour: 15, minute: 45 }
    assert.equal(nextLocalTime(at('2026-11-25T20:00:00Z'), LA, read), at('2026-11-25T23:45:00Z'))
    assert.equal(nextLocalTime(at('2026-11-26T00:00:00Z'), LA, read), at('2026-11-26T23:45:00Z'))
    assert.equal(nextLocalTime(at('2026-11-25T23:45:00Z'), LA, read), at('2026-11-26T23:45:00Z'))
  })

  it('finds the named weekday', () => {
    // Wednesday 2026-11-25 12:00 PST; the next Monday 00:00 PST is 2026-11-30.
    assert.equal(
      nextLocalTime(at('2026-11-25T20:00:00Z'), LA, { hour: 0, minute: 0, weekday: 1 }),
      at('2026-11-30T08:00:00Z'),
    )
    // The same weekday, later today.
    assert.equal(
      nextLocalTime(at('2026-11-25T20:00:00Z'), LA, { hour: 18, minute: 0, weekday: 3 }),
      at('2026-11-26T02:00:00Z'),
    )
  })

  it('lasts 23 hours on the day the clocks go forward and 25 when they go back', () => {
    const midnight = { hour: 0, minute: 0 }
    const spring = nextLocalTime(at('2026-03-07T20:00:00Z'), LA, midnight) // 12:00 PST on the 7th
    assert.equal(spring, at('2026-03-08T08:00:00Z'))
    assert.equal(nextLocalTime(spring, LA, midnight) - spring, 23 * 3_600_000)
    const fall = nextLocalTime(at('2026-10-31T20:00:00Z'), LA, midnight)
    assert.equal(fall, at('2026-11-01T07:00:00Z'))
    assert.equal(nextLocalTime(fall, LA, midnight) - fall, 25 * 3_600_000)
  })

  it('works in a zone with a half-hour offset and none of its own daylight saving', () => {
    assert.equal(
      nextLocalTime(at('2026-11-25T20:00:00Z'), 'Asia/Kolkata', { hour: 6, minute: 0 }),
      at('2026-11-26T00:30:00Z'),
    )
  })

  it('follows the zone, not the machine, when another zone changes its clocks on another date', () => {
    // London left summer time on 2026-10-25; Los Angeles did not until 2026-11-01.
    assert.equal(
      nextLocalTime(at('2026-10-26T00:00:00Z'), 'Europe/London', { hour: 9, minute: 0 }),
      at('2026-10-26T09:00:00Z'),
    )
    assert.equal(
      nextLocalTime(at('2026-10-24T00:00:00Z'), 'Europe/London', { hour: 9, minute: 0 }),
      at('2026-10-24T08:00:00Z'),
    )
  })
})

describe('the start of a local day and of a clock hour', () => {
  it('starts the day at local midnight, also on the days the clocks change', () => {
    assert.equal(
      startOfLocalDay(Date.parse('2026-06-10T15:00:00Z'), LA),
      Date.parse('2026-06-10T07:00:00Z'),
    )
    // 2026-03-08 has 23 hours: midnight is still PST, so noon PDT is only 11 hours after it.
    assert.equal(
      startOfLocalDay(Date.parse('2026-03-08T19:00:00Z'), LA),
      Date.parse('2026-03-08T08:00:00Z'),
    )
    // 2026-11-01 has 25 hours: noon PST is 13 hours after midnight PDT.
    assert.equal(
      startOfLocalDay(Date.parse('2026-11-01T20:00:00Z'), LA),
      Date.parse('2026-11-01T07:00:00Z'),
    )
  })

  it('starts the next day once, on days of 23 and 25 hours and where midnight comes twice or not at all', () => {
    const next = (iso: string, zone: string): string =>
      new Date(startOfNextLocalDay(at(iso), zone)).toISOString()
    assert.equal(next('2026-06-10T15:00:00Z', LA), '2026-06-11T07:00:00.000Z')
    assert.equal(next('2026-03-08T08:00:00Z', LA), '2026-03-09T07:00:00.000Z')
    assert.equal(next('2026-11-01T07:00:00Z', LA), '2026-11-02T08:00:00.000Z')
    // Havana reads 00:00 at 04:00 and again at 05:00 UTC: the second is the same day.
    assert.equal(next('2026-11-01T04:30:00Z', 'America/Havana'), '2026-11-02T05:00:00.000Z')
    // Santiago jumps from midnight to 01:00 on 2026-09-06.
    assert.equal(next('2026-09-05T15:00:00Z', 'America/Santiago'), '2026-09-06T04:00:00.000Z')
  })

  it('starts the hour at the zone clock: :30 UTC for a zone with a half-hour offset', () => {
    const now = Date.parse('2026-11-25T21:20:07.250Z')
    assert.equal(hourStart(now, 'UTC'), Date.parse('2026-11-25T21:00:00Z'))
    assert.equal(hourStart(now, 'Asia/Kolkata'), Date.parse('2026-11-25T20:30:00Z'))
  })
})
