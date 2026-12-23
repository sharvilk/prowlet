// The Mac sleeping and waking: the wall clock jumps forward by hours (a lid closed overnight) or back (a time
// correction) while a review is claimed, while a wait is in force and while a reminder is due. Nothing may
// post twice, no wait may be negative or spin, and a wake must not release a burst of work.

import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { parseEnvelope } from '../../src/core/envelope.js'
import { MIN_SLEEP_MS, runLoop } from '../../src/core/loop.js'
import type { LoopDeps } from '../../src/core/loop.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import { REMINDER_AFTER_MS } from '../../src/core/reminder.js'
import type { NextAction } from '../../src/core/scheduler.js'
import type { WatchFailure } from '../../src/core/watch-types.js'
import { APPROVE, DAY, DRAFT, MIN, T0, boot, enqueue, newFolder, world } from '../crashRig.js'
import type { World } from '../crashRig.js'
import { finding } from '../findingFixtures.js'
import { fixedClock, scriptedRng } from '../fakes.js'
import { panelReview } from '../panelFixtures.js'
import { SESSION_LIMIT, ranWith } from '../fixtures/usageLimit.js'

const HOUR = 60 * MIN
const NEXT_DAY = '2026-11-26'
const POLL_MS = 60_000
/** The longest a single sleep may be here: the poll interval with its jitter, and no more. */
const MAX_SLEEP_MS = POLL_MS * 1.1

let folder: string
let worlds: World[]
beforeEach(() => {
  folder = newFolder()
  worlds = []
})
afterEach(() => {
  for (const w of worlds) {
    for (const store of w.opened) {
      try {
        store.close()
      } catch {
        // already closed
      }
    }
  }
  rmSync(folder, { recursive: true, force: true })
})
const make = (): World => {
  const w = world(folder)
  worlds.push(w)
  return w
}

const withFinding = (): PanelReviewResult => panelReview({ kept: [finding('f1')] })
const limitFailure = (): PanelReviewResult => {
  const parsed = parseEnvelope(ranWith({ code: 1, stdout: `${SESSION_LIMIT}\n` }))
  assert.equal(parsed.ok, false)
  if (parsed.ok) throw new Error('unreachable')
  return { ok: false, stage: 'correctness', failure: parsed.failure } as PanelReviewResult
}
const throttled = (): PanelReviewResult =>
  ({
    ok: false,
    stage: 'correctness',
    failure: { kind: 'throttle', detail: 'rate limited' },
  }) as PanelReviewResult

/** The first review fails the way `first` says, every later one works. */
const failingOnce = (first: () => PanelReviewResult): (() => PanelReviewResult) => {
  let calls = 0
  return () => (calls++ === 0 ? first() : withFinding())
}

const sleepsAreSane = (sleeps: readonly number[], longest = HOUR): void => {
  for (const ms of sleeps) {
    assert.ok(
      Number.isFinite(ms) && ms >= MIN_SLEEP_MS,
      `a sleep of ${ms} ms is shorter than ${MIN_SLEEP_MS}`,
    )
    assert.ok(ms <= longest, `a sleep of ${ms} ms is longer than the longest wait`)
  }
}

describe('the clock jumps while a review is claimed', () => {
  it('forward 12 hours across midnight: the review finishes once, one draft, counted on the day it began, nothing recovered', async () => {
    const w = make()
    const p = await boot(w, { reviewer: withFinding })
    enqueue(p.store)
    let release: () => void = () => undefined
    w.state.reviewGate = new Promise<void>((resolve) => void (release = resolve))
    const entered = new Promise<void>((resolve) => void (w.state.enteredReview = resolve))
    const running = p.start(DRAFT, 2)
    await entered
    w.clock.set(w.clock.now() + 12 * HOUR)
    release()
    await running
    assert.deepEqual(
      p.store.listJobs().map((j) => j.state),
      ['done'],
    )
    assert.equal(w.writes.createPendingReview, 1)
    assert.equal(w.state.reviewerRuns, 1)
    assert.equal(p.store.reviewsOn(DAY), 1)
    assert.equal(p.store.reviewsOn(NEXT_DAY), 0)
    assert.deepEqual(
      p.store.listEvents(50).filter((e) => e.kind === 'review_requeued'),
      [],
    )
    sleepsAreSane(p.sleeps)
  })

  it('forward across midnight, then the review is rate limited: the count comes off the day it began, never below zero on the new day', async () => {
    const w = make()
    const p = await boot(w, { reviewer: throttled })
    enqueue(p.store)
    let release: () => void = () => undefined
    w.state.reviewGate = new Promise<void>((resolve) => void (release = resolve))
    const entered = new Promise<void>((resolve) => void (w.state.enteredReview = resolve))
    const running = p.start(DRAFT, 1)
    await entered
    w.clock.set(w.clock.now() + 12 * HOUR)
    release()
    await running
    assert.deepEqual(
      p.store.listJobs().map((j) => [j.state, j.attempts]),
      [['queued', 0]],
    )
    assert.equal(p.store.reviewsOn(DAY), 0, 'given back on the day it was taken')
    assert.equal(p.store.reviewsOn(NEXT_DAY), 0)
    assert.equal(w.writes.createPendingReview, 0)
  })

  it('back 24 hours: the review finishes once and is recorded once', async () => {
    const w = make()
    const p = await boot(w, { reviewer: withFinding })
    enqueue(p.store)
    let release: () => void = () => undefined
    w.state.reviewGate = new Promise<void>((resolve) => void (release = resolve))
    const entered = new Promise<void>((resolve) => void (w.state.enteredReview = resolve))
    const running = p.start(DRAFT, 2)
    await entered
    w.clock.set(w.clock.now() - 24 * HOUR)
    release()
    await running
    assert.deepEqual(
      p.store.listJobs().map((j) => j.state),
      ['done'],
    )
    assert.equal(w.writes.createPendingReview, 1)
    assert.equal(p.store.reviewsOn(DAY), 1)
    sleepsAreSane(p.sleeps)
  })
})

describe('the clock jumps while a wait is in force', () => {
  it('a usage-limit wait that ends while the lid is closed: one small check, then the review runs once, and a second limit starts a new wait', async () => {
    const w = make()
    const p = await boot(w, {
      reviewer: limitFailure,
      advance: (call, ms) => (call === 1 ? 8 * HOUR : ms),
    })
    enqueue(p.store)
    await p.start(DRAFT, 4)
    assert.equal(
      w.state.reviewerRuns,
      2,
      'the limited run, then one more after the wake: not one for each missed minute',
    )
    assert.equal(w.state.clearChecks, 2, 'one check, of both models, for the one wait that ended')
    assert.deepEqual(
      p.store.listJobs().map((j) => [j.state, j.attempts]),
      [['queued', 0]],
      'still waiting on the limit, no attempt counted',
    )
    assert.equal(w.writes.createPendingReview, 0)
    assert.equal(p.store.reviewsOn(DAY), 0, 'every limited run was given back')
    sleepsAreSane(p.sleeps)
  })

  it('a usage-limit wait that ends while the lid is closed: the review then works and runs once', async () => {
    const w = make()
    const p = await boot(w, {
      reviewer: failingOnce(limitFailure),
      advance: (call, ms) => (call === 1 ? 8 * HOUR : ms),
    })
    enqueue(p.store)
    await p.start(DRAFT, 4)
    assert.equal(w.state.reviewerRuns, 2, 'the limited run, then one that works')
    assert.equal(w.state.clearChecks, 2, 'one check, of both models, for the one wait')
    assert.deepEqual(
      p.store.listJobs().map((j) => j.state),
      ['done'],
    )
    assert.equal(w.writes.createPendingReview, 1)
    assert.equal(
      p.store.reviewsOn(DAY),
      1,
      'the limited run was given back; only the one that worked counts',
    )
    sleepsAreSane(p.sleeps)
  })

  it('a rate-limit hold that ends while the lid is closed: the held job is tried once after the wake, not once per missed minute', async () => {
    const w = make()
    const ranAt: number[] = []
    const p = await boot(w, {
      reviewer: () => {
        ranAt.push(w.clock.now() - T0)
        return throttled()
      },
      advance: (call, ms) => (call === 1 ? 8 * HOUR : ms),
    })
    enqueue(p.store)
    await p.start(DRAFT, 5)
    assert.equal(ranAt[0], 0, 'the first run is the one that was rate limited')
    assert.equal(ranAt[1], 8 * HOUR, 'the next run is the first turn after the wake')
    assert.ok(
      ranAt.length === 2 || (ranAt.length === 3 && (ranAt[2] ?? 0) - (ranAt[1] ?? 0) >= MIN),
      `after the wake the new hold applies, no burst of runs: ${JSON.stringify(ranAt)}`,
    )
    assert.ok(
      p.sleeps.some((ms) => ms >= MIN_SLEEP_MS),
      'a sleep falls between the runs',
    )
    assert.equal(w.writes.createPendingReview, 0)
    assert.equal(p.store.reviewsOn(DAY), 0)
    sleepsAreSane(p.sleeps)
  })

  it('a rate-limit hold that ends while the lid is closed: the job is then reviewed once', async () => {
    const w = make()
    const p = await boot(w, {
      reviewer: failingOnce(throttled),
      advance: (call, ms) => (call === 1 ? 8 * HOUR : ms),
    })
    enqueue(p.store)
    await p.start(DRAFT, 5)
    assert.equal(w.state.reviewerRuns, 2, 'the held run, then one that works')
    assert.deepEqual(
      p.store.listJobs().map((j) => j.state),
      ['done'],
    )
    assert.equal(w.writes.createPendingReview, 1)
    sleepsAreSane(p.sleeps)
  })

  it('a held approval that falls due while the lid is closed is approved once, and not again on later turns', async () => {
    const w = make()
    w.state.conflict = true
    const p = await boot(w, {
      reviewer: () => panelReview({}),
      advance: (call, ms) => {
        if (call !== 2) return ms
        w.state.conflict = false
        return 8 * HOUR
      },
    })
    p.store.pinRepository('acme/api', '5001', T0)
    enqueue(p.store)
    await p.start(APPROVE, 12)
    assert.equal(
      w.writes.createCommentReview,
      1,
      'the review was posted once, held back by the conflict',
    )
    assert.equal(w.writes.createApprovalReview, 1, 'approved once after the wake')
    assert.equal(w.count('APPROVED'), 1)
    assert.deepEqual(
      p.store
        .listOutcomes('acme/api', 1)
        .map((o) => o.kind)
        .filter((k) => k === 'approved'),
      ['approved'],
    )
    sleepsAreSane(p.sleeps)
  })
})

describe('the clock jumps while a reminder is due', () => {
  const noReads = (w: World): number => w.gh.paths('/repos/acme/api/pulls/1/reviews/9000').length
  const kindsSent = (w: World): string[] => w.sent.map((e) => e.kind)

  it('forward 5 hours: one reminder, one read for it, and nothing again on the turns that follow', async () => {
    const w = make()
    let readsBeforeWake = -1
    const p = await boot(w, {
      reviewer: withFinding,
      advance: (call, ms) => {
        if (call !== 2) return ms
        readsBeforeWake = noReads(w)
        return 5 * HOUR
      },
    })
    enqueue(p.store)
    await p.start(DRAFT, 9)
    assert.equal(readsBeforeWake, 0, 'nothing was read before the wake')
    assert.deepEqual(kindsSent(w), ['draft_ready', 'reminder'])
    assert.equal(noReads(w), 1, 'the item was read once, then left until it is due again')
    assert.equal(w.count('PENDING'), 1)
    sleepsAreSane(p.sleeps)
  })

  it('back a day: no early reminder and no read; once the clock is past four hours again, exactly one', async () => {
    const w = make()
    let snapshot: { sent: string[]; reads: number } = { sent: [], reads: -1 }
    const p = await boot(w, {
      reviewer: withFinding,
      advance: (call, ms) => {
        if (call === 2) return -24 * HOUR
        if (call === 6) {
          snapshot = { sent: kindsSent(w), reads: noReads(w) }
          return 24 * HOUR + REMINDER_AFTER_MS + 2 * HOUR
        }
        return ms
      },
    })
    enqueue(p.store)
    await p.start(DRAFT, 11)
    assert.deepEqual(
      snapshot,
      { sent: ['draft_ready'], reads: 0 },
      'a clock set back fires nothing',
    )
    assert.deepEqual(kindsSent(w), ['draft_ready', 'reminder'])
    assert.equal(noReads(w), 1)
    sleepsAreSane(p.sleeps)
  })
})

describe('the loop itself', () => {
  type Rig = {
    log: string[]
    sleeps: number[]
    clock: ReturnType<typeof fixedClock>
    deps: LoopDeps
  }

  /** `sleepAdvance` says how far the clock moves for the n-th sleep; the loop is stopped after `turns` sleeps. */
  function rig(script: {
    turns: number
    sleepAdvance: (call: number, ms: number) => number
    watch?: (call: number) => { pollSeconds: number; failure?: WatchFailure }
    next?: (call: number) => NextAction
  }): Rig {
    const log: string[] = []
    const sleeps: number[] = []
    const clock = fixedClock(1_000_000)
    const stop = new AbortController()
    let calls = 0
    const counts = { watch: 0, next: 0 }
    const deps: LoopDeps = {
      clock,
      rng: scriptedRng(0.5),
      stop: stop.signal,
      sleep(ms) {
        if (++calls > 200) throw new Error('the loop is spinning')
        sleeps.push(ms)
        log.push('sleep')
        clock.set(clock.now() + script.sleepAdvance(sleeps.length, ms))
        if (sleeps.length >= script.turns) stop.abort()
        return Promise.resolve()
      },
      watch: () => {
        log.push('watch')
        return Promise.resolve((script.watch ?? (() => ({ pollSeconds: 60 })))(counts.watch++))
      },
      next: () =>
        Promise.resolve((script.next ?? (() => ({ action: 'idle' as const })))(counts.next++)),
      review: () => Promise.resolve({ ran: false }),
    }
    return { log, sleeps, clock, deps }
  }
  const watches = (log: readonly string[]): number => log.filter((l) => l === 'watch').length
  const noBurst = (log: readonly string[]): void => {
    for (let i = 1; i < log.length; i++) {
      assert.ok(
        !(log[i] === 'watch' && log[i - 1] === 'watch'),
        'two watch passes with no sleep between',
      )
    }
  }

  it('a jump forward of 8 hours costs one watch pass, not one per missed poll', async () => {
    const r = rig({ turns: 6, sleepAdvance: (call, ms) => (call === 2 ? 8 * HOUR : ms) })
    await runLoop(r.deps)
    noBurst(r.log)
    assert.equal(watches(r.log), 6, 'one pass for each of the turns, jump or not')
    sleepsAreSane(r.sleeps)
    for (const ms of r.sleeps) assert.ok(ms <= MAX_SLEEP_MS)
  })

  it('a rate-limited pass, then a jump forward of 8 hours: the back-off is over, one pass runs, the back-off does not restart a burst', async () => {
    const r = rig({
      turns: 6,
      sleepAdvance: (call, ms) => (call === 1 ? 8 * HOUR : ms),
      watch: (call) =>
        call === 0
          ? { pollSeconds: 60, failure: { kind: 'rate_limited', message: '', retryAfterMs: HOUR } }
          : { pollSeconds: 60 },
    })
    await runLoop(r.deps)
    noBurst(r.log)
    assert.equal(watches(r.log), 6)
    sleepsAreSane(r.sleeps, 1.1 * HOUR)
    assert.ok(
      r.sleeps[1] !== undefined && r.sleeps[1] <= MAX_SLEEP_MS,
      'after the wake the next poll is one interval away',
    )
  })

  it('a jump back of a day: the next poll is still one interval away, not a day', async () => {
    const r = rig({ turns: 6, sleepAdvance: (call, ms) => (call === 2 ? -24 * HOUR : ms) })
    await runLoop(r.deps)
    noBurst(r.log)
    assert.equal(
      watches(r.log),
      5,
      'it kept polling; the turn right after the correction only re-aims the next poll',
    )
    sleepsAreSane(r.sleeps)
    for (const ms of r.sleeps)
      assert.ok(ms <= MAX_SLEEP_MS, `a sleep of ${ms} ms after a clock set back`)
  })

  it('a wait with an end, then a jump forward past it: it wakes, asks again once, and does not spin', async () => {
    let until = 0
    const r = rig({
      turns: 5,
      sleepAdvance: (call, ms) => (call === 1 ? 8 * HOUR : ms),
      next: () =>
        r.clock.now() < until ? { action: 'wait', until, reason: 'throttle' } : { action: 'idle' },
    })
    until = r.clock.now() + 2 * MIN
    await runLoop(r.deps)
    noBurst(r.log)
    sleepsAreSane(r.sleeps)
    assert.ok(r.sleeps[0] !== undefined && r.sleeps[0] <= 2 * MIN)
  })
})
