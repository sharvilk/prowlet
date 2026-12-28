// The look at which Claude account is signed in during a usage-limit wait: the real loop, scheduling, store and
// look, with a scripted process port in place of `claude` and a clock that only the fake sleep moves.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { DEFAULT_RETRIES, DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { runLoop } from '../../src/core/loop.js'
import type { Ports, Ran, StartOptions } from '../../src/core/ports.js'
import { DEFAULT_REVIEW_SETTINGS } from '../../src/core/reviewSettings.js'
import type { ClearCheck } from '../../src/core/runner.js'
import { DEFAULT_SCHEDULE } from '../../src/core/scheduler.js'
import type { ScheduleConfig } from '../../src/core/scheduler.js'
import { createScheduling } from '../../src/core/scheduling.js'
import type { SchedulingCondition } from '../../src/core/scheduling.js'
import {
  LOOK_EVERY_MS,
  LOOK_TIMEOUT_MS,
  createSeatLook,
  readSeat,
} from '../../src/core/seatLook.js'
import type { UsagePause } from '../../src/core/usageLimit.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { NO_FIRST_WAIT, fakePorts, fakeSetup, fixedClock } from '../fakes.js'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.parse('2026-11-25T20:00:00Z') // 12:00 in Los Angeles
const sha = (text: string): string => createHash('sha256').update(text).digest('hex')

const EMAIL = 'first@example.test'
const ORG = 'org-first-0001'
const account = (email: string | undefined, orgId: string | undefined, more = {}): string =>
  JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email, orgId, orgName: 'o', ...more })
const A = account(EMAIL, ORG)
const B = account('second@example.test', 'org-second-0002')

const ran = (stdout: string, code = 0, over: Partial<Ran> = {}): Ran => ({
  exit: { code, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
  ...over,
})

/** What `claude auth status` does at one look. */
type Answer = string | Ran | 'throws' | 'hangs'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

const WAIT: UsagePause = {
  until: T0 + 5 * HOUR,
  hits: 1,
  relimits: 0,
  cleared: false,
  failedChecks: 0,
  at: T0,
  scope: 'session',
  source: 'reset',
  resetText: 'resets 5pm',
}
const stored = (): UsagePause | null => store.getState().usageLimit

function rig(
  options: {
    schedule?: Partial<ScheduleConfig>
    pollSeconds?: number
    dry?: boolean
    noClaude?: boolean
  } = {},
) {
  const clock = fixedClock(T0)
  const stop = new AbortController()
  const state = {
    /** What `claude auth status` answers, by the time since the start. */
    answer: ((_after: number): Answer => A) as (after: number) => Answer,
    check: { kind: 'limited', hit: { scope: '', reset: null } } as ClearCheck,
    /** Runs while Claude is asked. */
    answering: (() => undefined) as () => void,
  }
  /** Minutes after the start at which `claude auth status` ran, and at which Claude was asked. */
  const looks: number[] = []
  const checks: number[] = []
  const polls: number[] = []
  const calls: { file: string; args: readonly string[]; options: StartOptions }[] = []
  const open = { now: 0, most: 0 }
  const conditions: SchedulingCondition[] = []
  const after = (): number => (clock.now() - T0) / MIN
  const setup = fakeSetup({
    programs: {
      find: (name) =>
        Promise.resolve(
          options.noClaude === true && name === 'claude' ? undefined : `/bin/${name}`,
        ),
    },
  })
  const ports: Pick<Ports, 'processes' | 'setup' | 'fingerprint'> = {
    setup,
    fingerprint: sha,
    processes: {
      run(file, args, start) {
        calls.push({ file, args, options: start })
        looks.push(after())
        const answer = state.answer(clock.now() - T0)
        if (answer === 'throws') return Promise.reject(new Error('spawn failed'))
        if (answer === 'hangs') {
          open.most = Math.max(open.most, ++open.now)
          return new Promise((resolve) => {
            start.signal?.addEventListener('abort', () => {
              open.now--
              resolve(ran(B, 0, { aborted: true }))
            })
          })
        }
        return Promise.resolve(typeof answer === 'string' ? ran(answer) : answer)
      },
    },
  }
  const config: ScheduleConfig = {
    ...DEFAULT_SCHEDULE,
    timeZone: 'America/Los_Angeles',
    ...options.schedule,
  }
  const scheduling = createScheduling({
    clock,
    store,
    sessions: fakePorts().app.sessions(),
    config,
    watch: NO_FIRST_WAIT,
    limits: NO_LIMITS,
    timeouts: DEFAULT_TIMEOUTS,
    retries: DEFAULT_RETRIES,
    review: { ...DEFAULT_REVIEW_SETTINGS, traceModel: null, tiebreakModel: null },
    rng: { next: () => 0 },
    stop: stop.signal,
    clearCheck: () => () => {
      checks.push(after())
      state.answering()
      return Promise.resolve(state.check)
    },
    onCondition: (condition) => conditions.push(condition),
  })
  const makeLook = () =>
    createSeatLook({
      clock,
      store,
      stop: stop.signal,
      dry: options.dry === true,
      hours: () => config,
      read: (signal) => readSeat(ports, signal),
    })
  const rigged = {
    clock,
    stop,
    state,
    looks,
    checks,
    polls,
    calls,
    open,
    conditions,
    look: makeLook(),
    /** A service restart: the look's own memory is gone, the database stays. */
    restart(): void {
      rigged.look = makeLook()
    },
    /** Runs the loop until the clock is `minutes` after the start. */
    async until(minutes: number): Promise<void> {
      const end = T0 + minutes * MIN
      const pause = new AbortController()
      let turns = 0
      await runLoop({
        clock,
        rng: { next: () => 0.5 },
        stop: pause.signal,
        async sleep(ms, signal) {
          if (++turns > 2000) throw new Error('the loop is spinning')
          await new Promise((resolve) => setImmediate(resolve))
          if (signal.aborted) return
          clock.set(Math.min(end, clock.now() + ms))
          if (clock.now() >= end) pause.abort()
        },
        watch: () => {
          polls.push(after())
          return Promise.resolve({ pollSeconds: options.pollSeconds ?? 60 })
        },
        next: () => scheduling.nextAction(),
        review: () => Promise.resolve({ ran: false }),
        beside: () => rigged.look.kick(),
        rest: () => rigged.look.rest(),
      })
    },
    /** A stop request, as the service gets it: the look in flight ends. */
    async end(): Promise<void> {
      stop.abort()
      await rigged.look.settled()
    },
  }
  return rigged
}

const rounded = (times: readonly number[]): number[] => times.map((t) => Math.round(t))

describe('a change of Claude account during a usage-limit wait', () => {
  beforeEach(() => store.patchState({ usageLimit: WAIT }))

  it('looks at once and then about once a minute, and the same account keeps the 15 minutes', async () => {
    const r = rig()
    await r.until(40)
    assert.deepEqual(r.looks.slice(0, 4), [0, 1, 2, 3])
    assert.equal(r.looks.length, 40)
    assert.deepEqual(rounded(r.checks), [15, 30])
    assert.equal(stored()?.seat, sha(JSON.stringify([EMAIL, ORG])))
    assert.equal(stored()?.switched, undefined)
  })

  it('marks a check as running while Claude is asked, and no longer', async () => {
    const r = rig()
    let during: boolean | undefined
    r.state.answering = () => (during = stored()?.checking)
    await r.until(16)
    assert.equal(during, true)
    assert.equal(stored()?.checking, undefined)
  })

  it('asks Claude at once when another account is signed in, then 15 minutes again', async () => {
    const r = rig()
    r.state.answer = (after) => (after < 5 * MIN ? A : B)
    await r.until(21)
    assert.deepEqual(rounded(r.checks), [5, 20])
    const said = r.conditions.filter((c) => c.kind === 'usage-limit-account-changed')
    assert.equal(said.length, 1)
    assert.deepEqual(said[0], { kind: 'usage-limit-account-changed' })
  })

  it('asks again when the first account is back', async () => {
    const r = rig()
    r.state.answer = (after) => (after >= 5 * MIN && after < 10 * MIN ? B : A)
    await r.until(12)
    assert.deepEqual(rounded(r.checks), [5, 10])
  })

  it('counts another organisation under one address as another account', async () => {
    const r = rig()
    r.state.answer = (after) => (after < 5 * MIN ? A : account(EMAIL, 'org-other'))
    await r.until(8)
    assert.deepEqual(rounded(r.checks), [5])
  })

  it('never asks sooner than a minute after the check before', async () => {
    store.patchState({ usageLimit: { ...WAIT, seat: sha('someone'), checkedAt: T0 - 20_000 } })
    const r = rig()
    await r.until(3)
    assert.equal(r.checks.length, 1)
    assert.ok((r.checks[0] as number) >= 40 / 60, `asked at ${String(r.checks[0])} min`)
    assert.ok((r.checks[0] as number) < 2)
  })

  it('starts the doubling of the gap afresh for the other account', async () => {
    store.patchState({ usageLimit: { ...WAIT, early: 3, checkedAt: T0 } })
    const r = rig()
    r.state.answer = (after) => (after < 5 * MIN ? A : B)
    await r.until(36)
    assert.deepEqual(rounded(r.checks), [5, 20, 35])
  })

  it('ends the wait when the other account answers', async () => {
    const r = rig()
    r.state.answer = (after) => (after < 5 * MIN ? A : B)
    r.state.check = { kind: 'answered' }
    await r.until(9)
    assert.equal(stored()?.cleared, true)
    assert.equal(stored()?.switched, undefined)
    assert.equal(stored()?.early, 1)
    assert.ok(
      r.looks.every((t) => t <= 6),
      'no look outside a wait',
    )
  })

  it('keeps the account over a restart in the middle of a wait', async () => {
    const r = rig()
    await r.until(3)
    r.restart()
    r.state.answer = () => B
    await r.until(6)
    assert.deepEqual(rounded(r.checks), [3])
  })

  it('goes on looking after the clock is set back', async () => {
    const r = rig()
    await r.until(3)
    r.clock.set(T0 - HOUR)
    r.looks.length = 0
    r.look.kick()
    await r.look.settled()
    assert.deepEqual(r.looks, [-60])
  })

  it('wakes about once a minute under a long poll interval, without polling GitHub more often', async () => {
    const r = rig({ pollSeconds: 3600 })
    r.state.answer = (after) => (after < 5 * MIN ? A : B)
    await r.until(61)
    assert.equal(r.looks.length, 61)
    assert.deepEqual(rounded(r.polls), [0, 60])
    assert.deepEqual(rounded(r.checks), [5, 20, 35, 50])
  })

  const unreadable: Record<string, Answer> = {
    'signed out': ran(JSON.stringify({ loggedIn: false }), 1),
    'said to be signed out': account('second@example.test', 'x', { loggedIn: false }),
    'a failed exit': ran(B, 1),
    'not JSON': 'Logged in as second@example.test',
    'timed out': ran(B, 0, { timedOut: true }),
    'an API key': account('second@example.test', 'x', { authMethod: 'api_key' }),
    'neither an address nor an organisation': account(undefined, undefined),
    'not an object': '"second@example.test"',
    'a program that cannot be started': 'throws',
  }
  for (const [name, answer] of Object.entries(unreadable)) {
    it(`changes nothing when the answer is ${name}, and looks again a minute later`, async () => {
      const r = rig()
      r.state.answer = (after) => (after < 3 * MIN ? A : after < 6 * MIN ? answer : A)
      await r.until(14)
      assert.equal(r.looks.length, 14)
      assert.deepEqual(r.checks, [])
      assert.equal(stored()?.seat, sha(JSON.stringify([EMAIL, ORG])))
    })
  }

  it('changes nothing without `claude`', async () => {
    const r = rig({ noClaude: true })
    await r.until(10)
    assert.deepEqual(r.calls, [])
    assert.equal(stored()?.seat, undefined)
  })

  it('notes an account that has only an address', async () => {
    const r = rig()
    r.state.answer = () => account(EMAIL, undefined)
    await r.until(2)
    assert.equal(stored()?.seat, sha(JSON.stringify([EMAIL, null])))
  })

  it('a look that hangs holds no turn, runs alone, and ends at a stop with nothing changed', async () => {
    const r = rig()
    r.state.answer = (after) => (after < 2 * MIN ? A : 'hangs')
    await r.until(20)
    assert.equal(r.open.most, 1)
    assert.equal(r.looks.length, 3)
    assert.deepEqual(rounded(r.checks), [15], 'the loop went on')
    assert.equal(r.polls.length, 20)
    const before = stored()
    await r.end()
    assert.equal(r.open.now, 0)
    assert.deepEqual(stored(), before)
  })

  it('lets the loop sleep to the next check at the longest, and a whole interval once it is due', () => {
    // last asked 14 minutes and 40 seconds ago: the next check is in 20 seconds, the next look in a minute
    store.patchState({ usageLimit: { ...WAIT, checkedAt: T0 - 14 * MIN - 40_000 } })
    const r = rig()
    r.look.kick()
    assert.equal(r.look.rest()?.most, 20_000)
    r.clock.set(T0 + 20_000)
    assert.equal(r.look.rest()?.most, 40_000)
    r.clock.set(T0 + MIN)
    assert.equal(r.look.rest()?.most, MIN)
  })

  it('drops what a look found when a stop came first', async () => {
    store.patchState({ usageLimit: { ...WAIT, seat: sha('someone') } })
    const before = stored()
    const stop = new AbortController()
    let found: (seat: string) => void = () => undefined
    const look = createSeatLook({
      clock: fixedClock(T0),
      store,
      stop: stop.signal,
      dry: false,
      hours: () => ({ quietHours: null, timeZone: 'America/Los_Angeles' }),
      read: () => new Promise((resolve) => (found = resolve)),
    })
    look.kick()
    stop.abort()
    found(sha('somebody else'))
    await look.settled()
    assert.deepEqual(stored(), before)
  })

  it('runs `claude auth status` as the sign-in check does, for 10 seconds at most', async () => {
    const r = rig()
    await r.until(1)
    const [call] = r.calls
    assert.equal(call?.file, '/bin/claude')
    assert.deepEqual(call.args, ['auth', 'status'])
    assert.equal(call.options.cwd, '/home/test')
    assert.equal(call.options.env['HOME'], '/home/test')
    assert.equal(call.options.env['USER'], 'tester')
    assert.equal(LOOK_TIMEOUT_MS, 10_000)
    assert.equal(call.options.timeoutMs, LOOK_TIMEOUT_MS)
    assert.equal(call.options.graceMs, 2000, 'a stop does not wait ten seconds more for it')
    assert.equal(call.options.group, true)
    assert.ok(call.options.signal !== undefined)
    assert.equal(LOOK_EVERY_MS, MIN)
  })

  it('keeps only the fingerprint', async () => {
    const r = rig()
    r.state.answer = (after) => (after < 3 * MIN ? A : B)
    await r.until(5)
    const kept = JSON.stringify([store.getState(), r.conditions, store.listEvents(100)])
    for (const secret of [EMAIL, ORG, 'second@example.test', 'org-second-0002'])
      assert.ok(!kept.includes(secret), secret)
    assert.match(stored()?.seat ?? '', /^[0-9a-f]{64}$/)
  })
})

describe('no look', () => {
  const none = async (r: ReturnType<typeof rig>): Promise<void> => {
    await r.until(10)
    assert.deepEqual(r.looks, [])
  }

  it('outside a wait', () => none(rig()))

  it('once the wait has passed', async () => {
    store.patchState({ usageLimit: { ...WAIT, until: T0 } })
    await none(rig())
  })

  for (const pausedFor of [null, 'usage-limit'] as const) {
    it(`while ${pausedFor === null ? 'the owner' : 'PRowlet itself'} paused reviewing`, async () => {
      store.patchState({ usageLimit: WAIT, paused: true, pausedFor })
      const r = rig()
      await none(r)
      assert.equal(r.look.rest(), undefined)
      assert.equal(store.getState().paused, true)
    })
  }

  it('in quiet hours, and one soon after they end', async () => {
    store.patchState({ usageLimit: WAIT })
    const r = rig({
      pollSeconds: 3600,
      schedule: { quietHours: { startMinute: 11 * 60, endMinute: 12 * 60 + 5 } },
    })
    await r.until(7)
    assert.deepEqual(rounded(r.looks), [5, 6])
  })

  it('in a dry run', async () => {
    store.patchState({ usageLimit: WAIT })
    await none(rig({ dry: true }))
  })
})
