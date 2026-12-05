import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { formatLock, lockHolder, parseLock, parseProbe } from '../../src/core/lockfile.js'

const STARTED = 'Tue Nov 25 10:00:00 2026'
const record = { pid: 4123, started: STARTED }
const probe = { started: STARTED, name: '/opt/homebrew/bin/node' }

describe('the lock file text', () => {
  it('round-trips, and reads a lock with no start time', () => {
    assert.deepEqual(parseLock(formatLock(record)), record)
    assert.deepEqual(parseLock('77\n'), { pid: 77, started: '' })
  })

  it('treats anything else as no lock', () => {
    for (const text of ['', 'abc\n', '0\n', '-4\n', '12 34\n', '99999999999\n', '\n5\n']) {
      assert.equal(parseLock(text), null, JSON.stringify(text))
    }
  })
})

describe('what ps says about a process', () => {
  it('reads the start time and the program', () => {
    assert.deepEqual(parseProbe('Tue Nov 25 10:00:00 2026 /opt/homebrew/bin/node\n'), probe)
    assert.deepEqual(parseProbe('Wed Nov  5 09:01:02 2026 node\n'), {
      started: 'Wed Nov 5 09:01:02 2026',
      name: 'node',
    })
    assert.equal(parseProbe(''), null)
    assert.equal(parseProbe('not a process line\n'), null)
  })
})

describe('whether a lock is still held', () => {
  const hold = (over: Partial<Parameters<typeof lockHolder>[0]> = {}) =>
    lockHolder({ record, probe, selfPid: 1, ...over })

  it('is live for a PRowlet that started when the lock says', () => {
    assert.equal(hold(), 'live')
    assert.equal(hold({ probe: { ...probe, name: 'node' } }), 'live')
    assert.equal(hold({ probe: { ...probe, name: '/usr/local/bin/prowlet' } }), 'live')
    assert.equal(hold({ record: { pid: 4123, started: '' } }), 'live')
  })

  it('is live for Node 24 on Linux, where ps names the main thread, when the start time matches', () => {
    assert.equal(hold({ probe: { ...probe, name: 'MainThread' } }), 'live')
  })

  it('is stale for a MainThread whose start time differs (a reused process id), and for a look-alike name', () => {
    assert.equal(
      hold({ probe: { started: 'Tue Nov 25 11:30:00 2026', name: 'MainThread' } }),
      'stale',
    )
    assert.equal(hold({ probe: { ...probe, name: 'MainThreads' } }), 'stale')
    assert.equal(hold({ probe: { ...probe, name: 'mainthread' } }), 'stale')
  })

  it('is stale when there is no such process, or it is another program', () => {
    assert.equal(hold({ probe: null }), 'stale')
    assert.equal(hold({ probe: { ...probe, name: '/usr/bin/vim' } }), 'stale')
    assert.equal(hold({ probe: { ...probe, name: '/opt/nodejs/bin/nodemon' } }), 'stale')
  })

  it('is stale when the process id was reused by a program that started later', () => {
    assert.equal(hold({ probe: { ...probe, started: 'Tue Nov 25 11:30:00 2026' } }), 'stale')
  })

  it('is stale for a file that is not a lock, and for our own id from an earlier life', () => {
    assert.equal(hold({ record: null }), 'stale')
    assert.equal(hold({ selfPid: 4123 }), 'stale')
  })
})
