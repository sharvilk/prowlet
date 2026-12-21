// Chaining a long-lived signal into a per-call controller: it aborts the call, and gives the signal back afterwards.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { forwardAbort } from '../../src/core/forwardAbort.js'
import { watchedSignal } from '../watchedSignal.js'

describe('forwardAbort', () => {
  it('aborts the target when the source aborts', () => {
    const source = new AbortController()
    const target = new AbortController()
    forwardAbort(source.signal, target)
    assert.equal(target.signal.aborted, false)
    source.abort()
    assert.equal(target.signal.aborted, true)
  })

  it('aborts the target at once when the source already aborted, attaching nothing', () => {
    const source = watchedSignal()
    source.controller.abort()
    const target = new AbortController()
    const release = forwardAbort(source.signal, target)
    assert.equal(target.signal.aborted, true)
    assert.equal(source.attached(), 0)
    release()
  })

  it('does not abort the target after release, and leaves the source with no listener', () => {
    const source = watchedSignal()
    const target = new AbortController()
    const release = forwardAbort(source.signal, target)
    assert.equal(source.attached(), 1)
    release()
    assert.equal(source.attached(), 0)
    source.controller.abort()
    assert.equal(target.signal.aborted, false)
  })

  it('holds no listener on a long-lived source after many calls', () => {
    const source = watchedSignal()
    for (let call = 0; call < 10_000; call += 1) {
      const release = forwardAbort(source.signal, new AbortController())
      release()
    }
    assert.equal(source.attached(), 0)
  })
})
