import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PassReport } from '../../src/core/watcher.js'
import { runWatcher, sleep } from '../../src/ports/watch-runner.js'
import { scriptedRng } from '../fakes.js'

const report = (over: Partial<PassReport> = {}): PassReport => ({
  mode: 'notifications',
  pollSeconds: 60,
  outcomes: [],
  events: [],
  ignored: 0,
  malformed: 0,
  idle: false,
  ...over,
})

describe('the watcher loop', () => {
  it('waits GitHub’s interval after a good pass, backs off while passes fail, and starts over after a good one', async () => {
    const script = [
      report(),
      report({ failure: { kind: 'network', message: 'down' } }),
      report({ failure: { kind: 'network', message: 'down' } }),
      report({ failure: { kind: 'network', message: 'down' } }),
      report({ pollSeconds: 120 }),
    ]
    const controller = new AbortController()
    const waits: number[] = []
    let passes = 0
    await runWatcher({
      pass: () => Promise.resolve(script[passes++] as PassReport),
      rng: scriptedRng(0.5),
      signal: controller.signal,
      sleep: (ms) => {
        waits.push(ms)
        if (waits.length === script.length) controller.abort()
        return Promise.resolve()
      },
    })
    assert.deepEqual(waits, [60_000, 60_000, 60_000, 120_000, 120_000])
    assert.equal(passes, 5)
  })

  it('stops when told to, without another pass, and lets a pass error that is not GitHub’s end the loop', async () => {
    const controller = new AbortController()
    controller.abort()
    let passes = 0
    await runWatcher({
      pass: () => Promise.resolve(report(passes++ ? {} : {})),
      rng: scriptedRng(0.5),
      signal: controller.signal,
    })
    assert.equal(passes, 0)

    await assert.rejects(
      runWatcher({
        pass: () => Promise.reject(new Error('disk full')),
        rng: scriptedRng(0.5),
        signal: new AbortController().signal,
        sleep: () => Promise.resolve(),
      }),
      /disk full/,
    )
  })

  it('reports each pass and the wait that follows', async () => {
    const controller = new AbortController()
    const seen: number[] = []
    await runWatcher({
      pass: () => Promise.resolve(report()),
      rng: scriptedRng(0.5),
      signal: controller.signal,
      sleep: () => {
        controller.abort()
        return Promise.resolve()
      },
      onPass: (_r, delay) => seen.push(delay),
    })
    assert.deepEqual(seen, [60_000])
  })
})

describe('sleep', () => {
  it('ends early when the signal aborts, and at once when it already has', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const waiting = sleep(60_000, controller.signal)
    controller.abort()
    await waiting
    await sleep(60_000, controller.signal)
    assert.ok(Date.now() - started < 2000)
  })

  it('waits the time given, and not a moment less', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let woke = false
    const waiting = sleep(30, new AbortController().signal).then(() => (woke = true))
    t.mock.timers.tick(29)
    await Promise.resolve()
    assert.equal(woke, false)
    t.mock.timers.tick(1)
    await waiting
    assert.equal(woke, true)
  })
})
