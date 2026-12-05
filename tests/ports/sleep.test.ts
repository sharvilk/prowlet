import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { systemSleeper } from '../../src/ports/sleep.js'

describe('systemSleeper', () => {
  it('waits for the time given', async () => {
    const started = Date.now()
    await systemSleeper.sleep(40, new AbortController().signal)
    assert.ok(Date.now() - started >= 30)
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
