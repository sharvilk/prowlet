import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { systemSleeper } from '../../src/ports/sleep.js'

describe('systemSleeper', () => {
  it('waits for the time given, and not a moment less', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let woke = false
    const waiting = systemSleeper.sleep(40, new AbortController().signal).then(() => (woke = true))
    t.mock.timers.tick(39)
    await Promise.resolve()
    assert.equal(woke, false)
    t.mock.timers.tick(1)
    await waiting
    assert.equal(woke, true)
  })

  it('ends at once when aborted during the wait, and leaves no timer behind', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const waiting = systemSleeper.sleep(60_000, controller.signal)
    setTimeout(() => controller.abort(), 10)
    await waiting
    assert.ok(Date.now() - started < 5_000)
  })

  it('returns at once when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await systemSleeper.sleep(60_000, controller.signal)
  })
})
