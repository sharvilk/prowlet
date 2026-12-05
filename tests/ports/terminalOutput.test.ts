import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { quietWriter } from '../../src/ports/terminalOutput.js'

const failing = (code: string) => {
  const listeners: ((error: NodeJS.ErrnoException) => void)[] = []
  const written: string[] = []
  return {
    written,
    emit: (c = code) => listeners.forEach((l) => l(Object.assign(new Error('x'), { code: c }))),
    stream: {
      on: (_event: 'error', listener: (error: NodeJS.ErrnoException) => void) =>
        void listeners.push(listener),
      write: (text: string) => {
        written.push(text)
        throw Object.assign(new Error('x'), { code })
      },
    },
  }
}

describe('quietWriter', () => {
  for (const code of ['EPIPE', 'EIO']) {
    it(`drops text and ignores an ${code} error event or a throwing write`, () => {
      const f = failing(code)
      const write = quietWriter(f.stream)
      assert.doesNotThrow(() => write('hello\n'))
      assert.doesNotThrow(() => f.emit())
      assert.deepEqual(f.written, ['hello\n'])
    })
  }

  it('rethrows any other write failure', () => {
    const f = failing('ENOSPC')
    const write = quietWriter(f.stream)
    assert.throws(() => write('x'), { code: 'ENOSPC' })
    assert.throws(() => f.emit(), { code: 'ENOSPC' })
  })
})
