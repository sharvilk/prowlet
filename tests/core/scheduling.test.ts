import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { INTERRUPTED_ALONE_MS } from '../../src/core/history.js'
import type { EngineFailure } from '../../src/core/engineTypes.js'
import { parseEnvelope } from '../../src/core/envelope.js'
import type { Ran } from '../../src/core/ports.js'
import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelDeps, PanelRequest } from '../../src/core/panel.js'
import type { ClearCheck, WorkspacePort } from '../../src/core/runner.js'
import { DEFAULT_REVIEW_SETTINGS } from '../../src/core/reviewSettings.js'
import type { ReviewSettings } from '../../src/core/reviewSettings.js'
import { DEFAULT_SCHEDULE } from '../../src/core/scheduler.js'
import type { ScheduleConfig } from '../../src/core/scheduler.js'
import { DEFAULT_RETRIES, DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import type { Retries, Timeouts } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import type { Limits } from '../../src/core/limits.js'
import { createScheduling } from '../../src/core/scheduling.js'
import type { Scheduling, SchedulingCondition, SessionDetector } from '../../src/core/scheduling.js'
import { RESET_MARGIN_MIN_MS, classifyUsageLimit } from '../../src/core/usageLimit.js'
import type { UsagePause } from '../../src/core/usageLimit.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import {
  LIMIT_RUNS,
  LIMIT_WITHOUT_TIME,
  RECORDED_PRINT_LIMIT,
  SESSION_LIMIT,
  ranWith,
} from '../fixtures/usageLimit.js'
import { NO_FIRST_WAIT, fixedClock, plainFile } from '../fakes.js'
import { SMALL_DIFF } from '../findingFixtures.js'

const LA = 'America/Los_Angeles'
const at = (iso: string): number => Date.parse(iso)
const NOON = at('2026-11-25T20:00:00Z') // 12:00 PST

/** The engine's own failure for a run that printed this limit message and exited 1. */
function limitFailure(text: string): EngineFailure {
  const parsed = parseEnvelope(ranWith({ code: 1, stdout: `${text}\n` }))
  assert.equal(parsed.ok, false)
  if (parsed.ok) throw new Error('unreachable')
  return parsed.failure
}

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

const job = (number: number): NewJob => ({
  repo: 'acme/api',
  number,
  headSha: String(number).padStart(40, 'a'),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 't',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
})
const enqueue = (number: number): void => {
  store.saveCheck(
    {
      repo: 'acme/api',
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: NOON,
      fingerprint: null,
      detail: null,
    },
    job(number),
  )
}

/** One model for every pass, so a failed check is asked once. */
const ONE_MODEL = {
  review: { ...DEFAULT_REVIEW_SETTINGS, traceModel: null, tiebreakModel: null },
}

/** Waiting for open sessions is off by default; these tests turn it on unless they say otherwise. */
function setup(
  over: Partial<ScheduleConfig> = {},
  detected: () => ReturnType<SessionDetector['detect']> = async () => 'closed',
  tune: {
    retries?: Retries
    timeouts?: Timeouts
    limits?: Limits
    stop?: AbortSignal
    review?: ReviewSettings
    /** Runs while a check is in flight. */
    onCheck?: () => void
  } = {},
) {
  const conditions: SchedulingCondition[] = []
  const clock = fixedClock(NOON)
  const asked = { sessions: 0 }
  /** The clear check answers from this list, then `answered`; `calls` counts how often it ran. */
  const checks = { calls: 0, script: [] as ClearCheck[], models: [] as (string | null)[] }
  const sessions: SessionDetector = {
    detect() {
      asked.sessions++
      return detected()
    },
  }
  const scheduling: Scheduling = createScheduling({
    clock,
    store,
    sessions,
    config: { ...DEFAULT_SCHEDULE, timeZone: LA, waitForInteractive: true, ...over },
    watch: NO_FIRST_WAIT,
    limits: tune.limits ?? NO_LIMITS,
    timeouts: tune.timeouts ?? DEFAULT_TIMEOUTS,
    retries: tune.retries ?? DEFAULT_RETRIES,
    rng: { next: () => 0 },
    review: tune.review ?? ONE_MODEL.review,
    clearCheck: (model) => async () => {
      checks.calls++
      checks.models.push(model)
      tune.onCheck?.()
      return checks.script.shift() ?? { kind: 'answered' }
    },
    onCondition: (c) => conditions.push(c),
    ...(tune.stop === undefined ? {} : { stop: tune.stop }),
  })
  return { clock, asked, scheduling, conditions, checks }
}

describe('scheduling', () => {
  it('is idle with an empty queue and runs once something is queued', async () => {
    const { scheduling } = setup()
    assert.deepEqual(await scheduling.nextAction(), { action: 'idle' })
    enqueue(1)
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
  })

  it('runs one review at a time: a claimed job means wait', async () => {
    const { scheduling } = setup()
    enqueue(1)
    enqueue(2)
    store.claimNext(NOON)
    assert.deepEqual(await scheduling.nextAction(), {
      action: 'wait',
      until: null,
      reason: 'already-running',
    })
  })

  describe('after a review whose end was the end of the process', () => {
    const running = async (s: ReturnType<typeof setup>, besides?: number) =>
      (await s.scheduling.nextAction(besides)).action

    it('runs one at a time, so that only the one that ends the process again is counted on', async () => {
      const s = setup({ reviewsAtOnce: 3 })
      for (const n of [1, 2, 3, 4]) enqueue(n)
      store.claimNext(NOON)
      assert.equal(await running(s), 'run', 'control: there is place beside it')
      store.claimNext(NOON)
      assert.equal(store.releaseInterrupted(NOON), 2)
      const first = store.claimNext(NOON)
      assert.ok(first)
      assert.equal(await running(s), 'wait', 'nothing beside one that was interrupted')
      store.finish(first.id, 'done', NOON)
      const second = store.claimNext(NOON)
      assert.ok(second)
      assert.equal(await running(s), 'wait')
      store.finish(second.id, 'done', NOON)
      store.claimNext(NOON)
      assert.equal(await running(s), 'run', 'side by side again once both have ended')
    })

    it('does not start one beside a big review that stands aside', async () => {
      const s = setup()
      enqueue(1)
      enqueue(2)
      const big = store.claimNext(NOON)
      assert.ok(big)
      assert.equal(await running(s, big.id), 'run', 'control')
      store.releaseInterrupted(NOON)
      const again = store.claimNext(NOON)
      assert.ok(again)
      assert.equal(await running(s, again.id), 'wait')
    })

    it('holds the others to one place for an hour at the most', async () => {
      const s = setup({ reviewsAtOnce: 2 })
      for (const n of [1, 2]) enqueue(n)
      store.claimNext(NOON)
      store.releaseInterrupted(NOON)
      store.claimNext(NOON)
      s.clock.set(NOON + INTERRUPTED_ALONE_MS - 1)
      assert.equal(await running(s), 'wait')
      s.clock.set(NOON + INTERRUPTED_ALONE_MS)
      assert.equal(await running(s), 'run')
    })
  })

  it('counts starts per local day and stops at the cap until local midnight', async () => {
    const { scheduling, clock } = setup({ dailyCap: 2 })
    enqueue(1)
    scheduling.recordStart()
    assert.equal((await scheduling.nextAction()).action, 'run')
    const ticket = scheduling.recordStart()
    assert.equal(ticket.day, '2026-11-25')
    assert.deepEqual(await scheduling.nextAction(), {
      action: 'wait',
      until: at('2026-11-26T08:00:00Z'),
      reason: 'daily-cap',
      cap: 2,
      done: 2,
    })
    clock.set(at('2026-11-26T08:00:00Z')) // local midnight: a new day
    assert.equal((await scheduling.nextAction()).action, 'run')
    assert.equal(store.reviewsOn('2026-11-25'), 2)
  })

  it('a queued follow-up review is stopped by the daily cap like any review', async () => {
    const { scheduling } = setup({ dailyCap: 1 })
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 7,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: NOON,
        fingerprint: null,
        detail: null,
      },
      { ...job(7), source: 'search', rereview: true, ownerRequested: true },
    )
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
    scheduling.recordStart()
    assert.equal(store.listJobs(['queued'])[0]?.rereview, true)
    assert.deepEqual(await scheduling.nextAction(), {
      action: 'wait',
      until: at('2026-11-26T08:00:00Z'),
      reason: 'daily-cap',
      cap: 1,
      done: 1,
    })
  })

  it('asks about interactive sessions only when everything else would let a review start', async () => {
    const { scheduling, asked } = setup({ dailyCap: 1 }, async () => 'open')
    assert.equal((await scheduling.nextAction()).action, 'idle')
    enqueue(1)
    scheduling.recordStart()
    assert.equal((await scheduling.nextAction()).action, 'wait') // the cap
    assert.equal(asked.sessions, 0)
  })

  it('waits while a session is open, runs when it closes', async () => {
    let state: 'open' | 'closed' = 'open'
    const { scheduling, clock } = setup({}, async () => state)
    enqueue(1)
    const first = await scheduling.nextAction()
    assert.deepEqual(first, {
      action: 'wait',
      until: NOON + 120_000,
      reason: 'interactive-session',
      detection: 'open',
    })
    state = 'closed'
    clock.set(NOON + 120_000)
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
  })

  it('does not ask at all by default', async () => {
    const { scheduling, asked } = setup(
      { waitForInteractive: DEFAULT_SCHEDULE.waitForInteractive },
      async () => 'open',
    )
    enqueue(1)
    assert.equal((await scheduling.nextAction()).action, 'run')
    assert.equal(asked.sessions, 0)
  })

  it('does not ask at all when the setting is off', async () => {
    const { scheduling, asked } = setup({ waitForInteractive: false }, async () => 'open')
    enqueue(1)
    assert.equal((await scheduling.nextAction()).action, 'run')
    assert.equal(asked.sessions, 0)
  })

  it('treats a detector that throws as "could not tell"', async () => {
    const boom = async (): Promise<'open'> => {
      throw new Error('ps blew up')
    }
    enqueue(1)
    assert.equal((await setup({}, boom).scheduling.nextAction()).action, 'run')
    assert.equal(
      (await setup({ whenInteractiveUnknown: 'wait' }, boom).scheduling.nextAction()).action,
      'wait',
    )
  })

  it('hands the panel the configured budget as the total of one review', () => {
    const { scheduling } = setup({ reviewBudgetUsd: 3 })
    assert.equal(scheduling.panelOptions().totalBudgetUsd, 3)
  })

  it('hands the panel no budget when none is configured', () => {
    const { scheduling } = setup({ reviewBudgetUsd: null }, undefined, {
      review: DEFAULT_REVIEW_SETTINGS,
    })
    assert.equal(scheduling.panelOptions().totalBudgetUsd, null)
    assert.deepEqual(scheduling.panelOptions(), {
      ...DEFAULT_PANEL_OPTIONS,
      trace: true,
      traceModel: 'opus',
      traceTimeoutMs: DEFAULT_TIMEOUTS.traceMs,
      tiebreakModel: 'opus',
      effort: 'medium',
      traceEffort: 'medium',
      approvalTraceEffort: 'xhigh',
      tiebreakEffort: 'xhigh',
      lensesDisagree: 'tiebreak',
      big: { minLines: 3000, minFiles: 100, budgetUsd: 30 },
      tiebreakTimeoutMs: DEFAULT_TIMEOUTS.tiebreakMs,
      lensTimeoutMs: DEFAULT_TIMEOUTS.lensMs,
      topupTimeoutMs: DEFAULT_TIMEOUTS.topupMs,
      crossTimeoutMs: DEFAULT_TIMEOUTS.crossMs,
      verifyTimeoutMs: DEFAULT_TIMEOUTS.verifyMs,
    })
  })
})

describe('a usage limit', () => {
  it('pauses the queue, puts the job back with no attempt and takes the review off the count', async () => {
    const { scheduling, clock, checks } = setup({ dailyCap: 5 }, undefined, ONE_MODEL)
    enqueue(1)
    enqueue(2)
    const claimed = store.claimNext(NOON)
    assert.ok(claimed)
    const ticket = scheduling.recordStart()
    assert.equal(store.reviewsOn('2026-11-25'), 1)

    const result = scheduling.onFailure(claimed.id, ticket, limitFailure(SESSION_LIMIT))

    assert.equal(result, 'paused')
    const after = store.listJobs().find((j) => j.id === claimed.id)
    assert.equal(after?.state, 'queued')
    assert.equal(after?.attempts, 0)
    assert.equal(after?.failure, null)
    assert.equal(store.reviewsOn('2026-11-25'), 0)
    const until = at('2026-11-25T23:45:00Z') + RESET_MARGIN_MIN_MS
    assert.deepEqual(await scheduling.nextAction(), {
      action: 'wait',
      until,
      reason: 'usage-limit',
      scope: 'session',
      resetText: 'resets 3:45pm',
    })
    assert.equal(scheduling.activePause()?.until, until)

    // The whole queue waits, not just that job; at the reset the queue runs again.
    checks.script = [{ kind: 'failed' }]
    clock.set(until - 1)
    assert.equal((await scheduling.nextAction()).action, 'wait')
    clock.set(until)
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
    assert.equal(scheduling.activePause(), null)
  })

  it('survives a restart: the pause is in the database', async () => {
    const { scheduling } = setup()
    enqueue(1)
    const claimed = store.claimNext(NOON)
    assert.ok(claimed)
    scheduling.onFailure(claimed.id, scheduling.recordStart(), limitFailure(LIMIT_WITHOUT_TIME))
    const again = setup().scheduling // a new scheduler over the same store
    const action = await again.nextAction()
    assert.equal(action.action, 'wait')
    assert.equal((action as { reason: string }).reason, 'usage-limit')
  })

  it('backs off with no time given, longer each time in a row, and starts over after a review works', async () => {
    const { scheduling, clock } = setup()
    enqueue(1)
    const hit = limitFailure(LIMIT_WITHOUT_TIME)
    const waits: number[] = []
    for (let n = 0; n < 3; n++) {
      const claimed = store.claimNext(clock.now())
      assert.ok(claimed)
      scheduling.onFailure(claimed.id, scheduling.recordStart(), hit)
      const pause = scheduling.activePause()
      assert.ok(pause)
      waits.push((pause.until - clock.now()) / 60_000)
      clock.set(pause.until)
    }
    assert.deepEqual(waits, [15, 30, 60])

    const claimed = store.claimNext(clock.now())
    assert.ok(claimed)
    scheduling.recordSuccess(scheduling.recordStart())
    store.finish(claimed.id, 'done', clock.now())
    assert.equal(store.getState().usageLimit, null)
  })

  it('pauses PRowlet itself after usage_limit_repeats limits in a row when it is set, and the panel follows [timeouts]', async () => {
    const tune = {
      retries: { ...DEFAULT_RETRIES, usageLimitRepeats: 2 },
      timeouts: { ...DEFAULT_TIMEOUTS, lensMs: 111, topupMs: 444, crossMs: 222, verifyMs: 333 },
    }
    const { scheduling, clock, conditions } = setup({}, async () => 'closed', tune)
    enqueue(1)
    enqueue(2)
    const hit = limitFailure(LIMIT_WITHOUT_TIME)
    const results: string[] = []
    for (let n = 1; n <= 3; n++) {
      clock.set((scheduling.activePause()?.until ?? clock.now()) + 1000)
      const claimed = store.claimNext(clock.now())
      assert.ok(claimed)
      results.push(scheduling.onFailure(claimed.id, scheduling.recordStart(), hit))
    }
    assert.deepEqual(results, ['paused', 'paused', 'gave-up'])
    assert.deepEqual(conditions, [{ kind: 'usage-limit-gave-up', scope: '', relimits: 2 }])
    const options = scheduling.panelOptions()
    assert.deepEqual(
      [
        options.lensTimeoutMs,
        options.topupTimeoutMs,
        options.crossTimeoutMs,
        options.verifyTimeoutMs,
      ],
      [111, 444, 222, 333],
    )
  })

  it('hands max_verified_findings to the panel, and none when it is not set', () => {
    const capped = setup({}, async () => 'closed', {
      limits: { ...NO_LIMITS, maxVerifiedFindings: 7 },
    })
    assert.equal(capped.scheduling.panelOptions().maxVerifiedFindings, 7)
    assert.equal(setup().scheduling.panelOptions().maxVerifiedFindings, null)
  })

  it('backs off 15, 30, 60, 120, 180 minutes, and the limit coming back five times in a row (the sixth limit) pauses PRowlet itself, keeping the queue', async () => {
    const { scheduling, clock, conditions } = setup()
    enqueue(1)
    enqueue(2)
    const hit = limitFailure(LIMIT_WITHOUT_TIME)
    const waits: number[] = []
    const results: string[] = []
    for (let n = 1; n <= 6; n++) {
      clock.set((scheduling.activePause()?.until ?? clock.now()) + 1000)
      const claimed = store.claimNext(clock.now())
      assert.ok(claimed)
      results.push(scheduling.onFailure(claimed.id, scheduling.recordStart(), hit))
      const job1 = store.listJobs().find((j) => j.id === claimed.id)
      assert.equal(job1?.state, 'queued', 'the job is kept, never failed')
      assert.equal(job1?.attempts, 0)
      const pause = scheduling.activePause()
      assert.ok(pause)
      waits.push(Math.round((pause.until - clock.now()) / 60_000))
    }
    assert.deepEqual(waits, [15, 30, 60, 120, 180, 180])
    assert.deepEqual(results, ['paused', 'paused', 'paused', 'paused', 'paused', 'gave-up'])
    assert.deepEqual(conditions, [{ kind: 'usage-limit-gave-up', scope: '', relimits: 5 }])
    assert.equal(store.reviewsOn('2026-11-25'), 0)
    const state = store.getState()
    assert.equal(state.paused, true)
    assert.equal(state.pausedFor, 'usage-limit')
    assert.deepEqual(
      store.listJobs(['queued']).map((j) => j.state),
      ['queued', 'queued'],
    )
    clock.set((scheduling.activePause()?.until ?? 0) + 1000)
    assert.equal(
      ((await scheduling.nextAction()) as { reason: string }).reason,
      'paused-usage-limit',
    )
  })

  it('counts the check at the end of a wait that is limited again as a re-limit, and a review that works clears the count', async () => {
    const { scheduling, clock, conditions, checks } = setup()
    enqueue(1)
    const claimed = store.claimNext(clock.now())
    assert.ok(claimed)
    scheduling.onFailure(claimed.id, scheduling.recordStart(), limitFailure(SESSION_LIMIT))
    const hit = limitFailure(SESSION_LIMIT)
    for (let n = 1; n <= 4; n++) {
      clock.set((scheduling.activePause()?.until ?? 0) + 1000)
      checks.script.push({ kind: 'limited', hit: hit.limit as NonNullable<typeof hit.limit> })
      const action = await scheduling.nextAction()
      assert.equal(action.action, 'wait')
      assert.equal(scheduling.activePause()?.relimits, n)
    }
    assert.equal(store.getState().paused, false)
    clock.set((scheduling.activePause()?.until ?? 0) + 1000)
    checks.script.push({ kind: 'limited', hit: hit.limit as NonNullable<typeof hit.limit> })
    const stopped = await scheduling.nextAction()
    assert.equal((stopped as { reason: string }).reason, 'paused-usage-limit')
    assert.equal(store.getState().pausedFor, 'usage-limit')
    assert.equal(conditions.filter((c) => c.kind === 'usage-limit-gave-up').length, 1)
    assert.equal(checks.calls, 5)

    // A review that works clears the count.
    store.patchState({ paused: false, pausedAt: null, pausedFor: null })
    clock.set((scheduling.activePause()?.until ?? 0) + 1000)
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
    scheduling.recordSuccess(scheduling.recordStart())
    assert.equal(store.getState().usageLimit, null)
  })

  it('leaves any other failure alone', async () => {
    const { scheduling } = setup()
    enqueue(1)
    const claimed = store.claimNext(NOON)
    assert.ok(claimed)
    const ticket = scheduling.recordStart()
    assert.equal(
      scheduling.onFailure(claimed.id, ticket, {
        kind: 'exit-code',
        detail: 'claude exited with code 1',
      }),
      'ordinary',
    )
    assert.equal(store.listJobs()[0]?.state, 'reviewing')
    assert.equal(store.getState().usageLimit, null)
    assert.equal(store.reviewsOn('2026-11-25'), 1)
  })
})

describe('a recorded limit message, end to end through the engine', () => {
  // The messages are synthetic and unverified (see the fixture); the path is the real one: the
  // runner turns the run into a failure, the scheduler reads it.
  const workspace: WorkspacePort = {
    checkout: async () => ({ ok: true, value: { root: '/tmp/tree' } }),
    list: async () => [],
    kernelHits: async () => [],
    treePaths: async () => [],
    fileFacts: plainFile,
    apply: async () => {},
    dispose: async () => {},
  }
  const deps = (ran: Ran): PanelDeps => ({
    processes: { run: async () => ran },
    workspace,
    env: { HOME: '/h', PATH: '/p' },
    programs: { find: async () => '/opt/bin/claude' },
    rng: { next: () => 0 },
  })
  const request: PanelRequest = {
    repoDir: '/repo',
    commit: 'c'.repeat(40),
    title: 't',
    body: '',
    commitMessages: [],
    diff: SMALL_DIFF,
    changedFiles: ['src/a.ts', 'src/b.ts'],
  }

  // A raw line on stdout is not read for a limit in a stream (it could be file text), so that
  // wrapper is not one the streaming engine pauses on.
  for (const [name, ran] of [
    ['recorded from claude -p', RECORDED_PRINT_LIMIT] as const,
    ...Object.entries(LIMIT_RUNS).filter(([n]) => !n.startsWith('plain text on stdout')),
  ]) {
    it(`pauses the queue instead of failing the job: ${name}`, async () => {
      const { scheduling } = setup()
      enqueue(1)
      const claimed = store.claimNext(NOON)
      assert.ok(claimed)
      const ticket = scheduling.recordStart()
      const result = await runPanel(deps(ran), request)
      assert.equal(result.ok, false)
      if (result.ok) return
      assert.equal(scheduling.onFailure(claimed.id, ticket, result.failure), 'paused')
      assert.equal(store.listJobs()[0]?.state, 'queued')
      assert.equal(store.listJobs()[0]?.attempts, 0)
      assert.equal((await scheduling.nextAction()).action, 'wait')
    })
  }

  it('does not pause for a run that merely failed', async () => {
    const { scheduling } = setup()
    enqueue(1)
    const claimed = store.claimNext(NOON)
    assert.ok(claimed)
    const result = await runPanel(deps(ranWith({ code: 1, stderr: 'Not logged in' })), request)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(
        scheduling.onFailure(claimed.id, scheduling.recordStart(), result.failure),
        'ordinary',
      )
    }
  })
})

describe('throttle, administrator switch-off and the clear check', () => {
  const throttle: EngineFailure = { kind: 'throttle', detail: 'rate limited' }
  const admin: EngineFailure = { kind: 'admin-pause', detail: 'switched off' }
  const claim = (clock: { now(): number }) => {
    const claimed = store.claimNext(clock.now())
    assert.ok(claimed)
    return claimed
  }

  it('a throttle puts the job back with no attempt and holds reviews 2, 4, 8 minutes, then the breaker', async () => {
    const { scheduling, clock, conditions } = setup()
    enqueue(1)
    enqueue(2)
    const results: string[] = []
    const holds: number[] = []
    for (let n = 1; n <= 4; n++) {
      const claimed = claim(clock)
      results.push(scheduling.onFailure(claimed.id, scheduling.recordStart(), throttle))
      const job1 = store.listJobs().find((j) => j.id === claimed.id)
      if (n <= 3) {
        assert.equal(job1?.state, 'queued')
        assert.equal(job1?.attempts, 0, 'no attempt counted')
        assert.equal(store.reviewsOn('2026-11-25'), 0, 'taken back off the day count')
      } else {
        store.requeue(claimed.id, clock.now()) // the caller's ordinary path
      }
      const action = await scheduling.nextAction()
      if (action.action === 'wait' && action.reason === 'throttle' && action.until !== null) {
        holds.push((action.until - clock.now()) / 60_000)
        clock.set(action.until)
      }
      assert.equal(store.getState().usageLimit, null, 'not a usage-limit pause')
    }
    assert.deepEqual(results, ['throttled', 'throttled', 'throttled', 'ordinary'])
    assert.deepEqual(holds, [2, 4, 8])
    assert.deepEqual(
      conditions.map((c) => c.kind),
      ['throttle', 'throttle', 'throttle'],
    )
  })

  it('a throttle is not a pause until a reset: the wait names a throttle, not the limit', async () => {
    const { scheduling, clock } = setup()
    enqueue(1)
    scheduling.onFailure(claim(clock).id, scheduling.recordStart(), throttle)
    const action = await scheduling.nextAction()
    assert.equal(action.action, 'wait')
    assert.equal((action as { reason: string }).reason, 'throttle')
    assert.equal(scheduling.activePause(), null)
  })

  it('a success clears the throttle streak', async () => {
    const { scheduling, clock } = setup()
    enqueue(1)
    for (let n = 0; n < 2; n++) {
      scheduling.onFailure(claim(clock).id, scheduling.recordStart(), throttle)
      clock.set(clock.now() + 10 * 60_000)
    }
    assert.equal(store.getState().throttle?.streak, 2)
    scheduling.recordSuccess(scheduling.recordStart())
    assert.equal(store.getState().throttle, null)
    const result = scheduling.onFailure(claim(clock).id, scheduling.recordStart(), throttle)
    assert.equal(result, 'throttled')
    assert.equal(store.getState().throttle?.streak, 1, 'starts again at the first hold')
  })

  it('an administrator switch-off fails closed, is never a pause, and is reported once per episode', async () => {
    const { scheduling, clock, conditions } = setup()
    enqueue(1)
    for (let n = 0; n < 2; n++) {
      const result = scheduling.onFailure(claim(clock).id, scheduling.recordStart(), admin)
      assert.equal(result, 'ordinary')
      store.requeue(1, clock.now())
    }
    assert.deepEqual(conditions, [{ kind: 'admin-pause' }])
    assert.equal(store.getState().usageLimit, null)
    scheduling.recordSuccess(scheduling.recordStart())
    assert.equal(store.getState().adminPause, null)
    scheduling.onFailure(claim(clock).id, scheduling.recordStart(), admin)
    assert.equal(conditions.length, 2, 'a new episode after a review worked')
  })

  it('draws the stagger from the injected random source: reset plus 1 to 3 minutes', async () => {
    for (const [draw, margin] of [
      [0, 60_000],
      [0.5, 120_000],
      [0.999999, 179_999],
    ] as const) {
      const clock = fixedClock(NOON)
      const s = createScheduling({
        clock,
        store,
        sessions: { detect: async () => 'closed' },
        config: { ...DEFAULT_SCHEDULE, timeZone: LA },
        watch: NO_FIRST_WAIT,
        limits: NO_LIMITS,
        timeouts: DEFAULT_TIMEOUTS,
        retries: DEFAULT_RETRIES,
        rng: { next: () => draw },
      })
      enqueue(1)
      const claimed = store.claimNext(NOON)
      assert.ok(claimed)
      s.onFailure(claimed.id, s.recordStart(), limitFailure(SESSION_LIMIT))
      assert.equal(s.activePause()?.until, at('2026-11-25T23:45:00Z') + margin)
      store.requeue(claimed.id, NOON)
    }
  })

  describe('the check at the end of a wait', () => {
    /** A limit hit with a stated reset, the clock moved to the pause's end. */
    const paused = async (text = SESSION_LIMIT) => {
      const ctx = setup({}, undefined, ONE_MODEL)
      enqueue(1)
      const claimed = claim(ctx.clock)
      ctx.scheduling.onFailure(claimed.id, ctx.scheduling.recordStart(), limitFailure(text))
      const pause = ctx.scheduling.activePause()
      assert.ok(pause)
      ctx.clock.set(pause.until)
      return ctx
    }
    const hitOf = (text: string) => {
      const f = limitFailure(text)
      return f.limit as NonNullable<typeof f.limit>
    }

    it('answered: reviews resume, and no second check runs', async () => {
      const { scheduling, checks, conditions } = await paused()
      assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
      assert.equal(checks.calls, 1)
      assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
      assert.equal(checks.calls, 1, 'once per wait')
      assert.deepEqual(conditions.at(-1), {
        kind: 'usage-limit-check',
        outcome: 'answered',
        until: null,
      })
      assert.equal(store.getState().usageLimit?.cleared, true)
    })

    it('no check runs while nothing is queued, or before the wait ends', async () => {
      const { scheduling, checks, clock } = await paused()
      store.claimNext(clock.now())
      assert.equal((await scheduling.nextAction()).action, 'wait')
      assert.equal(checks.calls, 0)
      clock.set(clock.now() - 1000)
      assert.equal((await scheduling.nextAction()).action, 'wait')
      assert.equal(checks.calls, 0)
    })

    it('limited: a new pause, counted as a re-limit', async () => {
      const { scheduling, checks, clock } = await paused()
      checks.script.push({
        kind: 'limited',
        hit: hitOf("You've hit your session limit · resets 8:45pm"),
      })
      const action = await scheduling.nextAction()
      assert.equal(action.action, 'wait')
      assert.equal((action as { reason: string }).reason, 'usage-limit')
      const pause = scheduling.activePause()
      assert.ok(pause)
      assert.equal(pause.relimits, 1)
      assert.equal(pause.cleared, false)
      assert.ok(pause.until > clock.now())
    })

    it('failed with a stated reset: retries after 2 and 4 minutes, then resumes anyway on the third failure', async () => {
      const { scheduling, checks, clock, conditions } = await paused()
      const waits: number[] = []
      for (let n = 0; n < 2; n++) {
        checks.script.push({ kind: 'failed' })
        const action = await scheduling.nextAction()
        assert.equal(action.action, 'wait')
        const until = (action as { until: number }).until
        waits.push((until - clock.now()) / 60_000)
        clock.set(until)
      }
      assert.deepEqual(waits, [2, 4])
      checks.script.push({ kind: 'failed' })
      assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
      assert.equal(checks.calls, 3)
      assert.deepEqual(conditions.at(-1), {
        kind: 'usage-limit-check',
        outcome: 'resumed-anyway',
        until: null,
      })
    })

    it('failed with no reset known: keeps checking 2, 4, 8, 8 minutes and never resumes blind', async () => {
      const { scheduling, checks, clock } = await paused(LIMIT_WITHOUT_TIME)
      assert.equal(scheduling.activePause()?.source, undefined, 'the pause has ended')
      const waits: number[] = []
      for (let n = 0; n < 6; n++) {
        checks.script.push({ kind: 'failed' })
        const action = await scheduling.nextAction()
        assert.equal(action.action, 'wait', `check ${n + 1}`)
        const until = (action as { until: number }).until
        waits.push((until - clock.now()) / 60_000)
        clock.set(until)
      }
      assert.deepEqual(waits, [2, 4, 8, 8, 8, 8])
      assert.equal(store.getState().usageLimit?.cleared, false)
    })

    it('a check that throws counts as failed', async () => {
      const ctx = await paused()
      const throwing = createScheduling({
        clock: ctx.clock,
        store,
        sessions: { detect: async () => 'closed' },
        config: { ...DEFAULT_SCHEDULE, timeZone: LA },
        watch: NO_FIRST_WAIT,
        limits: NO_LIMITS,
        timeouts: DEFAULT_TIMEOUTS,
        retries: DEFAULT_RETRIES,
        rng: { next: () => 0 },
        clearCheck: () => () => Promise.reject(new Error('boom')),
      })
      const action = await throwing.nextAction()
      assert.equal(action.action, 'wait')
      assert.equal(store.getState().usageLimit?.failedChecks, 1)
    })

    it('status never runs a check: it only says one is due', async () => {
      const ctx = await paused()
      const status = createScheduling({
        clock: ctx.clock,
        store,
        sessions: { detect: async () => 'closed' },
        config: { ...DEFAULT_SCHEDULE, timeZone: LA },
        watch: NO_FIRST_WAIT,
        limits: NO_LIMITS,
        timeouts: DEFAULT_TIMEOUTS,
        retries: DEFAULT_RETRIES,
        rng: { next: () => 0 },
      })
      const action = await status.nextAction()
      assert.equal(action.action, 'wait')
      assert.equal((action as { reason: string }).reason, 'usage-limit-check')
      assert.equal(ctx.checks.calls, 0)
    })

    it('waits for an open Claude session before spending a check', async () => {
      const ctx = setup({}, async () => 'open')
      enqueue(1)
      const claimed = claim(ctx.clock)
      ctx.scheduling.onFailure(
        claimed.id,
        ctx.scheduling.recordStart(),
        limitFailure(SESSION_LIMIT),
      )
      ctx.clock.set(ctx.scheduling.activePause()?.until ?? 0)
      const action = await ctx.scheduling.nextAction()
      assert.equal((action as { reason: string }).reason, 'interactive-session')
      assert.equal(ctx.checks.calls, 0)
    })
  })
})

describe('stop requests and old throttles', () => {
  it('a check ended by a stop request records nothing and gets the signal', async () => {
    const stop = new AbortController()
    let received: AbortSignal | undefined
    const clock = fixedClock(NOON)
    const s = createScheduling({
      clock,
      store,
      sessions: { detect: async () => 'closed' },
      config: { ...DEFAULT_SCHEDULE, timeZone: LA },
      watch: NO_FIRST_WAIT,
      limits: NO_LIMITS,
      timeouts: DEFAULT_TIMEOUTS,
      retries: DEFAULT_RETRIES,
      rng: { next: () => 0 },
      stop: stop.signal,
      clearCheck: () => async (signal) => {
        received = signal
        stop.abort()
        return { kind: 'failed' }
      },
    })
    enqueue(1)
    const claimed = store.claimNext(NOON)
    assert.ok(claimed)
    s.onFailure(claimed.id, s.recordStart(), limitFailure(SESSION_LIMIT))
    store.requeue(claimed.id, NOON)
    clock.set(s.activePause()?.until ?? 0)
    await s.nextAction()
    assert.equal(received, stop.signal)
    assert.equal(store.getState().usageLimit?.failedChecks, 0)
    assert.equal(store.getState().usageLimit?.cleared, false)
  })

  it('a throttle streak starts again when the last hold ended more than 30 minutes ago, and not before', async () => {
    const throttle: EngineFailure = { kind: 'throttle', detail: 'x' }
    for (const [gap, expected] of [
      [29 * 60_000, 3],
      [31 * 60_000, 1],
    ] as const) {
      store.patchState({ throttle: null })
      const { scheduling, clock } = setup()
      enqueue(1)
      store.patchState({ throttle: { streak: 2, until: clock.now() } })
      clock.set(clock.now() + gap)
      const claimed = store.claimNext(clock.now())
      assert.ok(claimed)
      assert.equal(
        scheduling.onFailure(claimed.id, scheduling.recordStart(), throttle),
        'throttled',
      )
      assert.equal(store.getState().throttle?.streak, expected, `gap ${gap}`)
      store.requeue(claimed.id, clock.now())
    }
  })
})

describe('the breaker gives one job back only a few times, and only when it cost the seat', () => {
  const save = (number: number, letter: string, at: number): void => {
    store.saveCheck(
      {
        repo: 'acme/api',
        number,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: at,
        fingerprint: null,
        detail: null,
      },
      { ...job(number), headSha: letter.repeat(40) },
    )
  }

  /** Claims and fails whatever is next with `failure`, as the failure path of a turn does, until `claims` or nothing is claimable. */
  async function failEveryClaim(
    scheduling: Scheduling,
    clock: { now(): number; set(ms: number): void },
    failure: EngineFailure,
    claims: number,
    afterFirst?: () => void,
  ): Promise<number[]> {
    const claimed: number[] = []
    for (let guard = 0; claimed.length < claims && guard < 200; guard++) {
      const next = await scheduling.nextAction()
      if (next.action === 'wait' && next.until !== null) {
        clock.set(next.until + 1)
        continue
      }
      if (next.action !== 'run') break
      const taken = store.claimNext(clock.now())
      if (!taken) break
      claimed.push(taken.number)
      const ticket = scheduling.recordStart()
      clock.set(clock.now() + 60_000)
      const outcome = scheduling.onFailure(taken.id, ticket, failure)
      if (outcome === 'ordinary') store.releaseClaim(taken.id, clock.now(), 'engine:x', 3)
      if (claimed.length === 1) afterFirst?.()
    }
    return claimed
  }

  const SPENDING: [string, EngineFailure][] = [
    ['not-json', { kind: 'not-json', detail: 'x' }],
    ['timeout', { kind: 'timeout', detail: 'x' }],
    ['an engine error with a cost', { kind: 'engine-error', detail: 'x', spentUsd: 0.4 }],
  ]
  const NOTHING_CHARGED: EngineFailure = { kind: 'exit-code', detail: 'x' }

  for (const [name, failure] of SPENDING) {
    it(`ends one pull request that fails every time with ${name}, after one push, within six claims`, async () => {
      const { scheduling, clock } = setup()
      save(1, 'a', NOON)
      store.patchState({ lastReview: { at: NOON - 5000, dry: false } })
      const claims = await failEveryClaim(scheduling, clock, failure, 12, () => {
        clock.set(clock.now() + 1000)
        save(1, 'b', clock.now())
      })
      assert.ok(claims.length <= 6, `claims: ${claims.length}`)
      const newest = store
        .listJobs(['queued', 'reviewing', 'failed'])
        .find((j) => j.headSha === 'b'.repeat(40))
      assert.equal(newest?.state, 'failed')
      assert.deepEqual(
        await failEveryClaim(scheduling, clock, failure, 12),
        [],
        'nothing is claimed after it fails',
      )
    })

    it(`ends two pull requests that fail in turn with ${name}, and nothing is claimed afterwards`, async () => {
      const { scheduling, clock } = setup()
      save(1, 'a', NOON)
      save(2, 'a', NOON + 1)
      store.patchState({ lastReview: { at: NOON - 5000, dry: false } })
      const claims = await failEveryClaim(scheduling, clock, failure, 14)
      assert.ok(claims.length <= 12, `claims: ${claims.length}`)
      const states = store.listJobs(['queued', 'reviewing', 'failed']).map((j) => j.state)
      assert.deepEqual(states, ['failed', 'failed'])
      assert.deepEqual(await failEveryClaim(scheduling, clock, failure, 12), [])
    })
  }

  it('a failure that charged nothing (signed out) leaves one pull request queued after twelve claims', async () => {
    const { scheduling, clock } = setup()
    save(1, 'a', NOON)
    store.patchState({ lastReview: { at: NOON - 5000, dry: false } })
    const claims = await failEveryClaim(scheduling, clock, NOTHING_CHARGED, 12, () => {
      clock.set(clock.now() + 1000)
      save(1, 'b', clock.now())
    })
    assert.equal(claims.length, 12)
    const newest = store
      .listJobs(['queued', 'reviewing', 'failed'])
      .find((j) => j.headSha === 'b'.repeat(40))
    assert.deepEqual([newest?.state, newest?.attempts], ['queued', 1])
  })

  it('a failure that charged nothing leaves two pull requests queued after many claims', async () => {
    const { scheduling, clock } = setup()
    save(1, 'a', NOON)
    save(2, 'a', NOON + 1)
    await failEveryClaim(scheduling, clock, NOTHING_CHARGED, 14)
    assert.deepEqual(
      store.listJobs().map((j) => [j.state, j.attempts <= 1]),
      [
        ['queued', true],
        ['queued', true],
      ],
    )
  })
})

describe('a check while a usage-limit wait is still in force', () => {
  const MIN = 60_000
  const HOUR = 60 * MIN
  const UNTIL = NOON + 71 * HOUR
  const waiting = (over: Partial<UsagePause> = {}): void =>
    store.patchState({
      usageLimit: {
        until: UNTIL,
        hits: 1,
        relimits: 0,
        cleared: false,
        failedChecks: 0,
        at: NOON,
        scope: 'weekly',
        source: 'reset',
        resetText: 'resets Nov 28 at 11:00am',
        ...over,
      },
    })
  const hit = (text: string): ClearCheck => {
    const found = classifyUsageLimit(text)
    assert.ok(found)
    return { kind: 'limited', hit: found }
  }
  const SAME = "You've hit your weekly limit · resets Nov 28 at 11am"
  const OTHER = "You've hit your weekly limit · resets Nov 29 at 3am"
  const NO_TIME = "You've hit your weekly limit"
  const stored = (): UsagePause => store.getState().usageLimit as UsagePause

  /** Turns the loop once a minute for `minutes`, and returns when each check ran. */
  async function minutes(r: ReturnType<typeof setup>, count: number): Promise<number[]> {
    const ran: number[] = []
    for (let i = 0; i < count; i++) {
      r.clock.set(r.clock.now() + MIN)
      const before = r.checks.calls
      await r.scheduling.nextAction()
      if (r.checks.calls > before) ran.push(r.clock.now())
    }
    return ran
  }

  it('asks every 15 minutes across a 71-hour wait, and each limited answer counts towards nothing', async () => {
    const r = setup({}, undefined, { retries: { ...DEFAULT_RETRIES, usageLimitRepeats: 1 } })
    waiting()
    r.checks.script = Array.from({ length: 400 }, () => hit(SAME))
    const ran = await minutes(r, 71 * 60 - 1)
    assert.equal(ran.length, 283)
    assert.equal(ran[0], NOON + 15 * MIN)
    assert.ok(ran.every((t, i) => i === 0 || t - (ran[i - 1] as number) === 15 * MIN))
    assert.deepEqual([stored().until, stored().hits, stored().relimits], [UNTIL, 1, 0])
    assert.equal(store.getState().paused, false)
    assert.deepEqual(r.conditions, [])
  })

  it('ends the wait when Claude answers, with nothing queued too', async () => {
    const r = setup()
    waiting()
    r.clock.set(NOON + 15 * MIN)
    assert.deepEqual(await r.scheduling.nextAction(), { action: 'idle' })
    assert.equal(r.checks.calls, 1)
    assert.equal(stored().cleared, true)
    assert.equal(r.scheduling.activePause(), null)
    enqueue(1)
    assert.deepEqual(await r.scheduling.nextAction(), { action: 'run' })
    assert.equal(r.checks.calls, 1, 'no second check before the review')
    assert.deepEqual(r.conditions, [{ kind: 'usage-limit-answered-early', stated: true }])
  })

  it('takes another stated reset, once, and keeps the counters', async () => {
    const r = setup()
    waiting({ hits: 3, relimits: 2 })
    r.checks.script = [hit(OTHER), hit(OTHER)]
    r.clock.set(NOON + 15 * MIN)
    await r.scheduling.nextAction()
    const until = at('2026-11-29T11:00:00Z') + RESET_MARGIN_MIN_MS
    assert.deepEqual([stored().until, stored().hits, stored().relimits], [until, 3, 2])
    assert.equal(stored().resetText, 'resets Nov 29 at 3:00am')
    r.clock.set(NOON + 30 * MIN)
    await r.scheduling.nextAction()
    assert.equal(r.checks.calls, 2)
    assert.deepEqual(r.conditions, [{ kind: 'usage-limit-reset-moved', until }])
  })

  it('keeps the wait when the limit names no time, or one that is not believed', async () => {
    const r = setup()
    waiting()
    r.checks.script = [hit(NO_TIME), hit("You've hit your session limit · resets 11pm")]
    await minutes(r, 30)
    assert.equal(r.checks.calls, 2)
    assert.deepEqual([stored().until, stored().resetText], [UNTIL, 'resets Nov 28 at 11:00am'])
    assert.deepEqual(r.conditions, [])
  })

  it('changes nothing when the check fails, however often, and tries again 15 minutes later', async () => {
    const r = setup({}, undefined, ONE_MODEL)
    waiting()
    r.checks.script = Array.from({ length: 5 }, () => ({ kind: 'failed' }) as const)
    const ran = await minutes(r, 75)
    assert.equal(ran.length, 5)
    assert.deepEqual([stored().until, stored().failedChecks, stored().cleared], [UNTIL, 0, false])
    assert.deepEqual(r.conditions, [])
  })

  it('does not ask while the owner paused, in quiet hours, or while a review runs', async () => {
    const r = setup()
    waiting()
    store.patchState({ paused: true, pausedAt: NOON })
    await minutes(r, 40)
    assert.equal(r.checks.calls, 0)
    store.patchState({ paused: false, pausedAt: null })
    const quiet = setup({ quietHours: { startMinute: 0, endMinute: 23 * 60 } })
    quiet.clock.set(r.clock.now())
    await quiet.scheduling.nextAction()
    assert.equal(quiet.checks.calls, 0)
    enqueue(1)
    store.claimNext(NOON)
    await r.scheduling.nextAction()
    assert.equal(r.checks.calls, 0)
  })

  it('records nothing about Claude for a check a stop ended', async () => {
    const stop = new AbortController()
    const r = setup({}, undefined, {
      stop: stop.signal,
      onCheck: () => stop.abort(),
    })
    waiting()
    r.clock.set(NOON + 15 * MIN)
    await r.scheduling.nextAction()
    assert.equal(r.checks.calls, 1)
    assert.equal(stored().cleared, false)
    assert.deepEqual(r.conditions, [])
  })

  it('a restart neither asks at once nor starts the 15 minutes again', async () => {
    const first = setup()
    waiting()
    first.checks.script = [hit(SAME)]
    first.clock.set(NOON + 15 * MIN)
    await first.scheduling.nextAction()
    for (const later of [16, 22, 29]) {
      const again = setup()
      again.clock.set(NOON + later * MIN)
      await again.scheduling.nextAction()
      assert.equal(again.checks.calls, 0, `${later} minutes`)
    }
    const due = setup()
    due.clock.set(NOON + 30 * MIN)
    await due.scheduling.nextAction()
    assert.equal(due.checks.calls, 1)
  })

  it('stores the time before asking, so a service that dies in a check does not ask at every start', async () => {
    let during: number | undefined
    const r = setup({}, undefined, {
      onCheck: () => {
        during = stored().checkedAt
      },
    })
    waiting()
    r.clock.set(NOON + 15 * MIN)
    await r.scheduling.nextAction()
    assert.equal(during, NOON + 15 * MIN)
  })

  it('asks for a pause stored before there were early checks, and ignores a time ahead of the clock', async () => {
    for (const over of [{}, { checkedAt: NOON + 40 * HOUR }, { at: NOON + 40 * HOUR }]) {
      const r = setup()
      waiting(over)
      r.checks.script = [hit(SAME), hit(SAME)]
      r.clock.set(NOON + 20 * MIN)
      await r.scheduling.nextAction()
      await r.scheduling.nextAction()
      assert.equal(r.checks.calls, 1, JSON.stringify(over))
    }
  })

  it('asks when the owner asked, at most once a minute', async () => {
    const r = setup()
    waiting()
    r.checks.script = [hit(SAME), hit(SAME)]
    const press = async (seconds: number): Promise<void> => {
      r.clock.set(NOON + seconds * 1000)
      store.patchState({ usageLimit: { ...stored(), asked: true } })
      await r.scheduling.nextAction()
    }
    await press(1)
    await press(2)
    await press(30)
    await press(60)
    assert.equal(r.checks.calls, 1)
    await press(61)
    assert.equal(r.checks.calls, 2)
    assert.equal(stored().asked, undefined)
  })

  it('leaves the retries of the check after a passed reset to their own schedule', async () => {
    const r = setup()
    waiting({ failedChecks: 1, until: NOON + 8 * HOUR })
    await minutes(r, 60)
    assert.equal(r.checks.calls, 0)
  })
})

describe('early checks that answer while reviews are still refused', () => {
  const MIN = 60_000
  const HOUR = 60 * MIN
  const UNTIL = NOON + 71 * HOUR
  const stored = (): UsagePause => store.getState().usageLimit as UsagePause
  const waiting = (over: Partial<UsagePause> = {}): void =>
    store.patchState({
      usageLimit: {
        until: UNTIL,
        hits: 1,
        relimits: 0,
        cleared: false,
        failedChecks: 0,
        at: NOON,
        scope: '',
        source: 'reset',
        resetText: 'resets Nov 28 at 11:00am',
        ...over,
      },
    })

  async function firstCheck(r: ReturnType<typeof setup>): Promise<void> {
    r.clock.set(NOON + 15 * MIN)
    await r.scheduling.nextAction()
  }

  const review = (over: Partial<ReviewSettings>): ReviewSettings => ({
    ...DEFAULT_REVIEW_SETTINGS,
    ...over,
  })
  const found = (): ClearCheck => {
    const hit = classifyUsageLimit("You've hit your Sonnet limit")
    assert.ok(hit)
    return { kind: 'limited', hit }
  }
  const answered: ClearCheck = { kind: 'answered' }
  const failed: ClearCheck = { kind: 'failed' }

  it('asks each model the reviews use once, and nothing else', async () => {
    const cases: [ReviewSettings, (string | null)[]][] = [
      [review({}), ['opus', 'sonnet']],
      [review({ traceModel: 'haiku' }), ['haiku', 'opus', 'sonnet']],
      [review({ trace: false, traceModel: 'haiku' }), ['opus', 'sonnet']],
      [review({ traceModel: 'haiku', lensesDisagree: 'hold' }), ['haiku', 'sonnet']],
      [review({ traceModel: null, tiebreakModel: null }), ['sonnet']],
    ]
    for (const [settings, models] of cases) {
      const r = setup({ reviewModel: 'sonnet' }, undefined, { review: settings })
      waiting({ scope: 'opus' })
      await firstCheck(r)
      assert.deepEqual(r.checks.models, models, JSON.stringify(settings))
    }
  })

  it('is limited if any model is, answered if none is and one answered, else failed', async () => {
    const cases: [ClearCheck[], number, boolean][] = [
      [[answered, found()], 2, false],
      [[found()], 1, false],
      [[failed, found()], 2, false],
      [[failed, answered], 2, true],
      [[answered, failed], 2, true],
      [[failed, failed], 2, false],
    ]
    for (const [script, calls, cleared] of cases) {
      const r = setup({ reviewModel: 'sonnet' }, undefined, { review: DEFAULT_REVIEW_SETTINGS })
      waiting()
      r.checks.script = [...script]
      await firstCheck(r)
      const label = script.map((c) => c.kind).join(', ')
      assert.deepEqual([r.checks.calls, stored().cleared], [calls, cleared], label)
    }
  })

  it('asks every model after a passed reset too, and waits when one is limited', async () => {
    const r = setup({ reviewModel: 'sonnet' }, undefined, { review: DEFAULT_REVIEW_SETTINGS })
    r.checks.script = [answered, found()]
    waiting({ until: NOON - 1, at: NOON - HOUR })
    enqueue(1)
    assert.equal((await r.scheduling.nextAction()).action, 'wait')
    assert.deepEqual(r.checks.models, ['opus', 'sonnet'])
  })

  it('spends the owner’s ask on the check after a passed reset', async () => {
    const r = setup()
    r.checks.script = [failed]
    waiting({ until: NOON - 1, at: NOON - HOUR, asked: true })
    enqueue(1)
    await r.scheduling.nextAction()
    assert.equal(stored().asked, undefined)
    r.clock.set(NOON + MIN + 1)
    await r.scheduling.nextAction()
    assert.equal(r.checks.calls, 1)
    assert.deepEqual(
      r.conditions.map((c) => c.kind),
      ['usage-limit-check'],
    )
  })

  it('does not count the limit that follows, goes back to the stated reset and doubles the gap up to 4 hours', async () => {
    const r = setup({}, undefined, { retries: { ...DEFAULT_RETRIES, usageLimitRepeats: 1 } })
    waiting()
    enqueue(1)
    let now = NOON
    for (const gap of [15, 30, 60, 120, 240, 240]) {
      r.clock.set(now + gap * MIN - 1)
      assert.equal((await r.scheduling.nextAction()).action, 'wait', `${gap} minutes`)
      now += gap * MIN
      r.clock.set(now)
      assert.equal((await r.scheduling.nextAction()).action, 'run', `${gap} minutes`)
      const claimed = store.claimNext(now)
      assert.ok(claimed)
      const result = r.scheduling.onFailure(
        claimed.id,
        r.scheduling.recordStart(),
        limitFailure(LIMIT_WITHOUT_TIME),
      )
      assert.equal(result, 'paused')
      assert.deepEqual(
        [stored().until, stored().source, stored().hits, stored().relimits, stored().cleared],
        [UNTIL, 'reset', 1, 0, false],
      )
    }
    assert.equal(store.getState().paused, false)

    r.scheduling.recordSuccess(r.scheduling.recordStart())
    assert.equal(store.getState().usageLimit, null)
  })

  it('takes a reset the refused review states, and is back to 15 minutes after a passed reset', async () => {
    const r = setup()
    waiting()
    await firstCheck(r)
    enqueue(1)
    const claimed = store.claimNext(r.clock.now())
    assert.ok(claimed)
    r.scheduling.onFailure(claimed.id, r.scheduling.recordStart(), limitFailure(SESSION_LIMIT))
    const until = stored().until
    assert.equal(until, at('2026-11-25T23:45:00Z') + RESET_MARGIN_MIN_MS)
    // the reset passes, the check is answered and the review is refused again: an ordinary re-limit
    r.clock.set(until)
    assert.equal((await r.scheduling.nextAction()).action, 'run')
    const again = store.claimNext(until)
    assert.ok(again)
    r.scheduling.onFailure(again.id, r.scheduling.recordStart(), limitFailure(LIMIT_WITHOUT_TIME))
    assert.equal(stored().relimits, 1)
    assert.equal(stored().early, undefined)
  })

  it('writes one history line when a check the owner asked for is still limited or unanswered', async () => {
    const r = setup()
    waiting()
    const hit = classifyUsageLimit("You've hit your weekly limit")
    assert.ok(hit)
    r.checks.script = [{ kind: 'limited', hit }, { kind: 'failed' }, { kind: 'failed' }]
    for (const minute of [1, 3]) {
      r.clock.set(NOON + minute * MIN)
      store.patchState({ usageLimit: { ...stored(), asked: true } })
      await r.scheduling.nextAction()
      await r.scheduling.nextAction()
    }
    assert.deepEqual(r.conditions, [
      { kind: 'usage-limit-asked', result: 'limited', until: UNTIL },
      { kind: 'usage-limit-asked', result: 'failed', until: UNTIL },
    ])
  })
})
