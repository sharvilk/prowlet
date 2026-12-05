import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { processSignals } from '../../src/ports/signals.js'

describe('processSignals', () => {
  it('hands SIGINT, SIGTERM and SIGHUP to a subscriber and removes its handlers on unsubscribe', () => {
    const before = [
      process.listenerCount('SIGINT'),
      process.listenerCount('SIGTERM'),
      process.listenerCount('SIGHUP'),
    ]
    const seen: string[] = []
    const off = processSignals.subscribe((signal) => seen.push(signal))
    process.emit('SIGINT')
    process.emit('SIGTERM')
    process.emit('SIGHUP')
    assert.deepEqual(seen, ['SIGINT', 'SIGTERM', 'SIGHUP'])
    off()
    assert.deepEqual(
      [
        process.listenerCount('SIGINT'),
        process.listenerCount('SIGTERM'),
        process.listenerCount('SIGHUP'),
      ],
      before,
    )
  })
})
