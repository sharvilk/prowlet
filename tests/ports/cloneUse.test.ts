import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { enter, leave, settled } from '../../src/ports/cloneUse.js'

describe('the use of a clone', () => {
  it('starts a tidy only when the last user leaves', async () => {
    let tidies = 0
    const tidy = async (): Promise<void> => {
      tidies += 1
    }
    assert.equal(await enter('/c/one'), true)
    assert.equal(await enter('/c/one'), true)
    leave('/c/one', tidy)
    await settled()
    assert.equal(tidies, 0)
    leave('/c/one', tidy)
    await settled()
    assert.equal(tidies, 1)
  })

  it('ends a wait for a tidy when stopped, gives the count back and leaves nothing behind', async () => {
    let finish: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      finish = resolve
    })
    assert.equal(await enter('/c/two'), true)
    leave('/c/two', () => gate)
    const controller = new AbortController()
    const waiting = enter('/c/two', controller.signal)
    controller.abort()
    assert.equal(await waiting, false)
    // Already stopped: it does not wait at all.
    assert.equal(await enter('/c/two', controller.signal), false)
    finish()
    await settled()
    let tidies = 0
    assert.equal(await enter('/c/two'), true)
    leave('/c/two', async () => {
      tidies += 1
    })
    await settled()
    assert.equal(tidies, 1, 'the aborted waits left no user counted')
  })
})
