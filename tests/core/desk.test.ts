import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { createDesk } from '../../src/core/desk.js'

describe('the desk', () => {
  it('is held by one at a time, in the order they asked, and a second release changes nothing', async () => {
    const desk = createDesk()
    const served: number[] = []
    const first = await desk.take()
    const rest = [1, 2, 3].map((n) =>
      desk.take().then((release) => {
        served.push(n)
        return release
      }),
    )
    await nextTurn()
    assert.deepEqual(served, [])
    first()
    first()
    const second = await rest[0]!
    await nextTurn()
    assert.deepEqual(served, [1])
    second()
    ;(await rest[1]!)()
    ;(await rest[2]!)()
    assert.deepEqual(served, [1, 2, 3])
  })

  it('serves nobody while its holder never gives it back', async () => {
    const desk = createDesk()
    await desk.take()
    let served = false
    void desk.take().then(() => void (served = true))
    for (let n = 0; n < 5; n++) await nextTurn()
    assert.equal(served, false)
  })
})
