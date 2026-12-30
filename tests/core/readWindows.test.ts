import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  MAX_WINDOWS,
  WINDOW_CONTEXT,
  WINDOW_LINES,
  endsPastOneRead,
  readWindows,
} from '../../src/core/readWindows.js'

const at = (start: number, end = start) => ({ start, end })

describe('the Read calls of a file one call cannot return', () => {
  it('asks for each changed range with lines around it, joining the close ones', () => {
    assert.deepEqual(readWindows([at(1000, 1002)]), [{ offset: 980, limit: 43 }])
    assert.deepEqual(readWindows([at(5)]), [{ offset: 1, limit: 5 + WINDOW_CONTEXT }])
    assert.deepEqual(readWindows([at(1100), at(1000)]), [{ offset: 980, limit: 141 }])
    assert.deepEqual(readWindows([at(1000), at(5000)]), [
      { offset: 980, limit: 41 },
      { offset: 4980, limit: 41 },
    ])
  })

  it('cuts a long range so that the calls together hold every changed line', () => {
    const windows = readWindows([at(3000, 4200)]) ?? []
    assert.equal(windows.length, 3)
    let next = 3000 - WINDOW_CONTEXT
    for (const window of windows) {
      assert.equal(window.offset, next)
      assert.ok(window.limit <= WINDOW_LINES)
      next += window.limit
    }
    assert.equal(next - 1, 4200 + WINDOW_CONTEXT)
  })

  it('gives none to a file that needs more calls than a pass can make', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => at(1000 * (i + 1)))
    assert.equal(readWindows(many(MAX_WINDOWS))?.length, MAX_WINDOWS)
    assert.equal(readWindows(many(MAX_WINDOWS + 1)), null)
    assert.equal(readWindows([at(1, MAX_WINDOWS * WINDOW_LINES + 1)]), null)
  })

  it('gives a file with no changed line its first lines', () => {
    assert.deepEqual(readWindows([]), [{ offset: 1, limit: WINDOW_LINES }])
  })

  it('knows a change past what one Read returns', () => {
    assert.equal(endsPastOneRead([at(2000)]), false)
    assert.equal(endsPastOneRead([at(1999, 2001)]), true)
  })
})
