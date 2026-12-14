// The flow harness seeds its "today" 3 to 45 minutes back from the moment it runs; its zone is chosen so that moment is
// about noon there, so the seed never crosses the owner's midnight whatever the hour of the run.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { harnessZone } from './flows/seed.js'

const hourIn = (zone: string, at: number): number =>
  Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(
      at,
    ),
  )

describe('the harness zone', () => {
  it('puts every hour of the day at noon, in a zone the runtime knows', () => {
    for (let hour = 0; hour < 24; hour++) {
      const at = Date.UTC(2026, 11, 11, hour, 30)
      const zone = harnessZone(at)
      assert.equal(hourIn(zone, at), 12, `${zone} at ${hour}:30 UTC`)
    }
  })

  it('has the inverted sign of Etc zones right: east of UTC is Etc/GMT-N', () => {
    assert.equal(harnessZone(Date.UTC(2026, 11, 11, 4, 0)), 'Etc/GMT-8')
    assert.equal(harnessZone(Date.UTC(2026, 11, 11, 20, 0)), 'Etc/GMT+8')
    assert.equal(harnessZone(Date.UTC(2026, 11, 11, 12, 0)), 'UTC')
  })

  it('keeps the seeded reviews (up to 45 minutes old) on the same local day as now, at any hour', () => {
    for (let hour = 0; hour < 24; hour++) {
      const at = Date.UTC(2026, 11, 11, hour, 5)
      const zone = harnessZone(at)
      const day = (ms: number): string =>
        new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(ms)
      assert.equal(day(at - 45 * 60_000), day(at), `${hour}:05 UTC`)
    }
  })
})
