// The loop turn by turn, with a clock that only the fake sleep moves.

import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { describe, it } from 'node:test'

import { MIN_SLEEP_MS, NOTHING_CLAIMED_MS, runLoop } from '../../src/core/loop.js'
import type { LoopDeps } from '../../src/core/loop.js'
import type { NextAction } from '../../src/core/scheduler.js'
import type { FailureKind, WatchFailure } from '../../src/core/watch-types.js'
import { fixedClock, scriptedRng } from '../fakes.js'

const SEC = 1000

type Rig = {
  log: string[]
  sleeps: number[]
  clock: ReturnType<typeof fixedClock>
  stop: AbortController
  deps: LoopDeps
}

/**
 * `watch`, `next` and `review` answer from scripts (the last answer repeats); the loop is stopped
 * after `turns` sleeps, so a loop that spun without sleeping would fail the test by hanging on
 * `maxCalls`.
 */
function rig(script: {
  watch?: (call: number) => { pollSeconds: number; failure?: WatchFailure }
  next?: (call: number) => NextAction
  review?: (call: number) => { ran: boolean; claimFailure?: FailureKind; moved?: boolean }
  turns: number
  sleepAdvance?: number
}): Rig {
  const log: string[] = []
  const sleeps: number[] = []
  const clock = fixedClock(1_000_000)
  const stop = new AbortController()
  let calls = 0
  const guard = (): void => {
    if (++calls > 500) throw new Error('the loop is spinning')
  }
  const counts = { watch: 0, next: 0, review: 0 }
  const deps: LoopDeps = {
    clock,
    rng: scriptedRng(0.5),
    stop: stop.signal,
    async sleep(ms, signal) {
      guard()
      sleeps.push(ms)
      log.push(`sleep ${ms}`)
      clock.set(clock.now() + (script.sleepAdvance ?? ms))
      if (sleeps.length >= script.turns) stop.abort()
      if (signal.aborted) return
      await Promise.resolve()
    },
    watch: () => {
      guard()
      log.push('watch')
      return Promise.resolve((script.watch ?? (() => ({ pollSeconds: 60 })))(counts.watch++))
    },
    next: () => {
      guard()
      log.push('next')
      return Promise.resolve((script.next ?? (() => ({ action: 'idle' as const })))(counts.next++))
    },
    review: () => {
      guard()
      log.push('review')
      return Promise.resolve((script.review ?? (() => ({ ran: true })))(counts.review++))
    },
  }
  return { log, sleeps, clock, stop, deps }
}

describe('the loop', () => {
  it('calls `beside` at the top of every turn, before the watch pass, without waiting for it', async () => {
    const r = rig({ next: (n) => (n < 1 ? { action: 'run' } : { action: 'idle' }), turns: 1 })
    r.deps.beside = () => void r.log.push('beside')
    await runLoop(r.deps)
    assert.deepEqual(r.log, ['beside', 'watch', 'next', 'review', 'beside', 'next', 'sleep 60000'])
  })

  it('polls first, then sleeps to the next poll at the interval GitHub gave (jitter 0.5 is exact)', async () => {
    const r = rig({ watch: () => ({ pollSeconds: 90 }), turns: 2 })
    await runLoop(r.deps)
    assert.deepEqual(r.log, ['watch', 'next', 'sleep 90000', 'watch', 'next', 'sleep 90000'])
  })

  it('reviews when the scheduler says run, then goes straight back to the scheduler, polling only when due', async () => {
    let reviews = 0
    const r = rig({
      next: (n) => (n < 2 ? { action: 'run' } : { action: 'idle' }),
      review: () => (++reviews, { ran: true }),
      turns: 1,
    })
    await runLoop(r.deps)
    assert.deepEqual(r.log, ['watch', 'next', 'review', 'next', 'review', 'next', 'sleep 60000'])
    assert.equal(reviews, 2)
  })

  it('does one review at a time: the next turn starts only after the review has ended', async () => {
    let inFlight = 0
    let overlap = false
    const r = rig({ next: () => ({ action: 'run' }), turns: 1 })
    const review = r.deps.review
    let n = 0
    r.deps.review = async () => {
      if (++inFlight > 1) overlap = true
      await Promise.resolve()
      inFlight--
      return n++ < 3 ? review() : { ran: false }
    }
    await runLoop(r.deps)
    assert.equal(overlap, false)
  })

  it('sleeps to the earlier of the wait end and the next poll', async () => {
    const now = 1_000_000
    const wait = (secondsAhead: number): NextAction => ({
      action: 'wait',
      until: now + secondsAhead * SEC,
      reason: 'quiet-hours',
    })
    const sooner = rig({ next: () => wait(20), sleepAdvance: 0, turns: 1 })
    await runLoop(sooner.deps)
    assert.deepEqual(sooner.sleeps, [20 * SEC])
    const later = rig({ next: () => wait(600), sleepAdvance: 0, turns: 1 })
    await runLoop(later.deps)
    assert.deepEqual(later.sleeps, [60 * SEC])
  })

  it('a wait with no end (paused, a review running) sleeps to the next poll', async () => {
    const r = rig({ next: () => ({ action: 'wait', until: null, reason: 'paused' }), turns: 1 })
    await runLoop(r.deps)
    assert.deepEqual(r.sleeps, [60 * SEC])
  })

  it('never sleeps less than the floor: a wait that is already over still waits', async () => {
    const r = rig({
      next: () => ({ action: 'wait', until: 1_000_000 - 5 * SEC, reason: 'quiet-hours' }),
      sleepAdvance: 0,
      turns: 3,
    })
    await runLoop(r.deps)
    assert.deepEqual(r.sleeps, [MIN_SLEEP_MS, MIN_SLEEP_MS, MIN_SLEEP_MS])
  })

  it('does not busy-loop on a claim that finds nothing: it sleeps a few seconds before asking again', async () => {
    const r = rig({
      next: () => ({ action: 'run' }),
      review: () => ({ ran: false }),
      sleepAdvance: 0,
      turns: 4,
    })
    await runLoop(r.deps)
    assert.deepEqual(r.sleeps, [
      NOTHING_CLAIMED_MS,
      NOTHING_CLAIMED_MS,
      NOTHING_CLAIMED_MS,
      NOTHING_CLAIMED_MS,
    ])
  })

  it('a turn that ended with the pull request moved sleeps until the next poll, not a few seconds', async () => {
    const r = rig({
      watch: () => ({ pollSeconds: 90 }),
      next: () => ({ action: 'run' }),
      review: () => ({ ran: false, moved: true }),
      turns: 2,
    })
    await runLoop(r.deps)
    assert.deepEqual(r.log, [
      'watch',
      'next',
      'review',
      'sleep 90000',
      'watch',
      'next',
      'review',
      'sleep 90000',
    ])
  })

  it('a failed pass does not end the loop: it sleeps the back-off, skips the scheduler, and polls again', async () => {
    const failure: WatchFailure = { kind: 'network', message: 'x' }
    const r = rig({
      watch: (n) => (n < 2 ? { pollSeconds: 60, failure } : { pollSeconds: 60 }),
      turns: 3,
    })
    await runLoop(r.deps)
    // network: 30 s, then 60 s (doubling), then a good pass and the scheduler is asked again
    assert.deepEqual(r.log, [
      'watch',
      'sleep 60000', // max(poll 60 s, back-off 30 s)
      'watch',
      'sleep 60000',
      'watch',
      'next',
      'sleep 60000',
    ])
  })

  it('a longer failure streak grows the wait, up to the failure kind cap', async () => {
    const failure: WatchFailure = { kind: 'token_unavailable', message: 'x' }
    const r = rig({ watch: () => ({ pollSeconds: 60, failure }), turns: 4 })
    await runLoop(r.deps)
    assert.deepEqual(r.sleeps, [300_000, 600_000, 1_200_000, 2_400_000])
  })

  it('a claim that failed on GitHub holds further claims for the back-off, while polls carry on', async () => {
    let n = 0
    const r = rig({
      next: (call) => (call < 3 ? { action: 'run' } : { action: 'idle' }),
      review: () => (n++ === 0 ? { ran: false, claimFailure: 'server' } : { ran: true }),
      sleepAdvance: 30 * SEC,
      turns: 3,
    })
    await runLoop(r.deps)
    // first claim fails: held for 60 s (the poll interval floor of the back-off); two 30 s sleeps while held; then it claims
    assert.deepEqual(r.log.slice(0, 7), [
      'watch',
      'next',
      'review',
      'sleep 60000',
      'next',
      'sleep 30000',
      'watch', // the poll came due while claims were held
    ])
  })

  it('ends a sleep and returns at once on a stop request', async () => {
    const r = rig({ turns: 99 })
    let slept = false
    r.deps.sleep = (_ms, signal) =>
      new Promise((resolve) => {
        slept = true
        signal.addEventListener('abort', () => resolve())
        queueMicrotask(() => r.stop.abort())
      })
    await runLoop(r.deps)
    assert.ok(slept)
  })

  it('returns without starting anything when stopped before the first turn', async () => {
    const r = rig({ turns: 1 })
    r.stop.abort()
    await runLoop(r.deps)
    assert.deepEqual(r.log, [])
  })

  it('a stop during the review in flight ends the loop without asking the scheduler again', async () => {
    const r = rig({ next: () => ({ action: 'run' }), turns: 9 })
    r.deps.review = () => {
      r.stop.abort()
      return Promise.resolve({ ran: true })
    }
    await runLoop(r.deps)
    assert.deepEqual(r.log, ['watch', 'next'])
  })

  it('a clock set back by a day costs at most one poll interval, not a day of silence', async () => {
    const r = rig({ turns: 5 })
    let jumped = false
    const sleep = r.deps.sleep
    r.deps.sleep = async (ms, signal) => {
      await sleep(ms, signal)
      if (!jumped) {
        jumped = true
        r.clock.set(r.clock.now() - 86_400_000)
      }
    }
    await runLoop(r.deps)
    assert.ok(Math.max(...r.sleeps) <= 60_000, `sleeps ${r.sleeps.join(', ')}`)
    assert.ok(r.log.filter((l) => l === 'watch').length >= 2, 'it polled again after the jump')
  })

  it('a poll interval that is not a number counts as the default one, never a 1 ms timer', async () => {
    const r = rig({ watch: () => ({ pollSeconds: Number.NaN }), turns: 3 })
    await runLoop(r.deps)
    assert.ok(
      r.sleeps.every((ms) => Number.isFinite(ms) && ms >= MIN_SLEEP_MS),
      r.sleeps.join(', '),
    )
  })
})

describe('the gaps of a big review', () => {
  /** One loop turn whose review opens one gap; the gap answers from the script. */
  async function gapRun(script: {
    watch?: (call: number) => { pollSeconds: number; failure?: WatchFailure }
    review?: (call: number) => { ran: boolean; claimFailure?: FailureKind; moved?: boolean }
    due?: boolean
    stopInGap?: boolean
  }) {
    let claims = 0
    let polls = 0
    const ended: number[] = []
    const r = rig({ next: (n) => (n < 1 ? { action: 'run' } : { action: 'idle' }), turns: 1 })
    r.deps.aside = () => ({
      watch: () => {
        r.log.push('gap watch')
        return Promise.resolve((script.watch ?? (() => ({ pollSeconds: 60 })))(polls++))
      },
      next: () => Promise.resolve({ action: 'run' }),
      review: () => {
        r.log.push('gap review')
        if (script.stopInGap === true) r.stop.abort()
        return Promise.resolve((script.review ?? (() => ({ ran: true })))(claims++))
      },
      end: (_jobId, ran) => void ended.push(ran),
    })
    r.deps.review = async (standAside) => {
      if (script.due !== false) r.clock.set(r.clock.now() + 600 * SEC)
      await standAside?.(1)
      return { ran: true }
    }
    await runLoop(r.deps)
    return { ...r, ended, gapLog: r.log.filter((line) => line.startsWith('gap')) }
  }

  it('polls only when a poll is due, and runs no more than three', async () => {
    const due = await gapRun({})
    assert.deepEqual(due.gapLog, ['gap watch', 'gap review', 'gap review', 'gap review'])
    assert.deepEqual(due.ended, [3])
    const early = await gapRun({ due: false })
    assert.deepEqual(early.gapLog, ['gap review', 'gap review', 'gap review'])
  })

  it('counts one that moved, and ends when nothing was claimed', async () => {
    const run = await gapRun({
      due: false,
      review: (n) => (n === 0 ? { ran: false, moved: true } : { ran: false }),
    })
    assert.deepEqual(run.gapLog, ['gap review', 'gap review'])
    assert.deepEqual(run.ended, [1])
  })

  it('starts nothing after a pass that failed', async () => {
    const run = await gapRun({
      watch: () => ({ pollSeconds: 60, failure: { kind: 'network', message: 'no' } }),
    })
    assert.deepEqual(run.gapLog, ['gap watch'])
  })

  it('ends at a claim that failed, and holds the loop’s next claim back as after its own', async () => {
    const r = rig({ next: () => ({ action: 'run' }), turns: 1 })
    let claims = 0
    r.deps.aside = () => ({
      watch: () => Promise.resolve({ pollSeconds: 60 }),
      next: () => Promise.resolve({ action: 'run' }),
      review: () => {
        claims++
        return Promise.resolve({ ran: false, claimFailure: 'network' })
      },
      end: () => undefined,
    })
    let reviews = 0
    r.deps.review = async (standAside) => {
      reviews++
      await standAside?.(1)
      return { ran: true }
    }
    await runLoop(r.deps)
    assert.equal(claims, 1)
    assert.equal(reviews, 1, 'the loop slept instead of claiming at once')
  })

  it('claims nothing more once a stop was asked for', async () => {
    const run = await gapRun({ due: false, stopInGap: true })
    assert.deepEqual(run.gapLog, ['gap review'])
  })
})

describe('a rest during a wait', () => {
  it('sleeps no longer than it says, and wakes when it says', async () => {
    const woken = new AbortController()
    const r = rig({ watch: () => ({ pollSeconds: 600 }), turns: 3 })
    const sleep = r.deps.sleep
    let cut = false
    r.deps.sleep = async (ms, signal) => {
      if (r.sleeps.length === 1) {
        woken.abort()
        cut = signal.aborted
      }
      await sleep(ms, signal)
    }
    r.deps.rest = () => ({ most: 40 * SEC, woken: woken.signal })
    await runLoop(r.deps)
    assert.deepEqual(r.sleeps, [40 * SEC, 40 * SEC, 40 * SEC])
    assert.equal(cut, true)
  })

  it('ends its sleep at a stop request', async () => {
    const r = rig({ turns: 5 })
    const cut: boolean[] = []
    r.deps.sleep = (_ms, signal) => {
      r.stop.abort()
      cut.push(signal.aborted)
      return Promise.resolve()
    }
    r.deps.rest = () => ({ most: 40 * SEC, woken: new AbortController().signal })
    await runLoop(r.deps)
    assert.deepEqual(cut, [true])
  })

  it('leaves no listener behind on the stop request or the wake', async () => {
    const woken = new AbortController()
    const r = rig({ turns: 20 })
    r.deps.rest = () => ({ most: SEC, woken: woken.signal })
    await runLoop(r.deps)
    assert.equal(getEventListeners(r.stop.signal, 'abort').length, 0)
    assert.equal(getEventListeners(woken.signal, 'abort').length, 0)
  })

  it('does not let an early wake start a review that a failed pass holds back', async () => {
    const r = rig({
      watch: () => ({ pollSeconds: 60, failure: { kind: 'network', message: 'no' } }),
      next: () => ({ action: 'run' }),
      turns: 4,
    })
    r.deps.rest = () => ({ most: SEC, woken: new AbortController().signal })
    await runLoop(r.deps)
    assert.equal(r.log.filter((line) => line === 'review').length, 0)
  })
})
