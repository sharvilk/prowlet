import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  FIRST_REVIEW_CEILING_MS,
  firstReviewWaits,
  waitsForStillHead,
} from '../../src/core/firstReviewWait.js'
import { decide, describeNextAction } from '../../src/core/scheduler.js'
import { DEFAULT_SCHEDULE } from '../../src/core/scheduler.js'
import { DEFAULT_RETRIES, DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { stateWords } from '../../src/core/stateWords.js'
import { itemOf, reviewNow } from '../../src/core/views.js'
import type { StoredNotification } from '../../src/core/notifications.js'
import { createScheduling } from '../../src/core/scheduling.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { DEFAULT_WATCH_CONFIG, parseWatchConfig, resolveRepo } from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'

const MIN = 60_000
const T0 = Date.parse('2026-12-21T18:00:00Z')
const REPO = 'acme/api'
const WATCH: WatchConfig = { ...DEFAULT_WATCH_CONFIG, allow: 'all' }

let store: WatchStore
let folder: string
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'prowlet-first-wait-'))
  store = await openWatchStore(join(folder, 'state.db'))
})
afterEach(() => {
  store.close()
  rmSync(folder, { recursive: true, force: true })
})

const job = (number: number, head: string, over: Partial<NewJob> = {}): NewJob => ({
  repo: REPO,
  number,
  headSha: head.padEnd(40, 'a'),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 't',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
  ...over,
})

/** PRowlet records a head for a pull request at `at`: the job's creation time, and the pull request's first sighting on its first head. */
function record(number: number, head: string, at: number, over: Partial<NewJob> = {}): void {
  store.saveCheck(
    {
      repo: REPO,
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: at,
      fingerprint: null,
      detail: null,
    },
    job(number, head, over),
  )
}

const waits = (now: number, watch: WatchConfig = WATCH) => firstReviewWaits(store, watch, now)

describe('the wait before a first review', () => {
  it('holds a first review until its head has stood still for 5 minutes, then starts it', () => {
    record(1, 'a1', T0)
    assert.equal(waits(T0).ids.length, 1)
    assert.equal(waits(T0 + 5 * MIN - 1).ids.length, 1)
    assert.equal(waits(T0 + 5 * MIN).ids.length, 0)
    assert.equal(waits(T0 + 5 * MIN - 1).earliest, T0 + 5 * MIN)
  })

  it('a push at minute 4 restarts the wait from the new head', () => {
    record(1, 'a1', T0)
    record(1, 'a2', T0 + 4 * MIN)
    const at = waits(T0 + 5 * MIN)
    assert.equal(at.ids.length, 1, 'the new head is not ready at the old head five minutes')
    assert.equal(at.earliest, T0 + 9 * MIN)
    assert.equal(waits(T0 + 9 * MIN).ids.length, 0)
  })

  it('the ceiling starts the review 30 minutes after the pull request was first seen, under a push every 3 minutes', () => {
    for (let minute = 0; minute < 30; minute += 3) record(1, `h${minute}`, T0 + minute * MIN)
    assert.equal(waits(T0 + 29 * MIN).ids.length, 1)
    assert.equal(waits(T0 + 30 * MIN).ids.length, 0)
    assert.equal(FIRST_REVIEW_CEILING_MS, 30 * MIN)
    assert.equal(waits(T0 + 29 * MIN).earliest, T0 + 30 * MIN)
  })

  it('a wait of 0 minutes starts at once, and the setting is per repository', () => {
    const none = parseWatchConfig({
      watch: { allow: 'all' },
      repos: {
        'acme/api': { first_review_wait_minutes: 0 },
        'acme/web': { first_review_wait_minutes: 10 },
      },
    })
    assert.equal(none.ok, true)
    if (!none.ok) return
    record(1, 'a1', T0)
    assert.equal(waits(T0, none.config).ids.length, 0)
    store.saveCheck(
      {
        repo: 'acme/web',
        number: 2,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0,
        fingerprint: null,
        detail: null,
      },
      { ...job(2, 'w1'), repo: 'acme/web' },
    )
    assert.equal(waits(T0 + 6 * MIN, none.config).ids.length, 1, 'ten minutes for acme/web')
    assert.equal(waits(T0 + 10 * MIN, none.config).ids.length, 0)
  })

  it('a review the owner asked for never waits', () => {
    record(1, 'a1', T0, { asked: 1 })
    assert.equal(waits(T0).ids.length, 0)
    record(2, 'b1', T0, { state: 'backlog' })
    assert.equal(store.promoteBacklog(REPO, 2, T0), true)
    const promoted = store.listJobs(['queued']).find((j) => j.number === 2)
    assert.equal(promoted?.promoted, true)
    assert.equal(waits(T0).ids.length, 0)
  })

  it('a follow-up keeps its own quiet period and is not held here', () => {
    record(1, 'a1', T0, { rereview: true })
    assert.equal(waits(T0).ids.length, 0)
  })

  it('keeps the clock across a restart: a reopened store neither resets it nor reviews early', async () => {
    record(1, 'a1', T0)
    store.close()
    store = await openWatchStore(join(folder, 'state.db'))
    assert.equal(waits(T0 + 3 * MIN).earliest, T0 + 5 * MIN)
    assert.equal(waits(T0 + 5 * MIN).ids.length, 0)
  })

  it('a pull request closed while waiting never reviews', async () => {
    record(1, 'a1', T0)
    store.saveCheck({
      repo: REPO,
      number: 1,
      seenUpdatedAt: null,
      verdict: 'skipped',
      reason: 'not_open',
      baseline: false,
      checkedAt: T0 + 2 * MIN,
      fingerprint: null,
      detail: null,
    })
    assert.equal(waits(T0 + 2 * MIN).ids.length, 0)
    assert.equal(store.claimNext(T0 + 6 * MIN), undefined)
  })

  it('does not hold a job whose repository left the allow-list, so the claim can drop it', () => {
    record(1, 'a1', T0)
    const narrowed = parseWatchConfig({ repos: { 'other/place': {} } })
    assert.equal(narrowed.ok, true)
    if (!narrowed.ok) return
    assert.equal(waits(T0, narrowed.config).ids.length, 0)
  })

  it('a clock set back does not stretch the wait: a job stamped in the future does not wait', () => {
    record(1, 'a1', T0)
    assert.equal(waits(T0 - 24 * 60 * MIN).ids.length, 0)
  })

  it('keeps nothing per pull request in memory: a look leaves no timer and returns fresh values', () => {
    record(1, 'a1', T0)
    const before = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    const first = waits(T0)
    const second = waits(T0)
    assert.notEqual(first.until, second.until)
    assert.equal(process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length, before)
  })

  it('only a queued first review the owner did not ask for waits', () => {
    record(1, 'a1', T0)
    const [queued] = store.listJobs(['queued'])
    assert.ok(queued)
    assert.equal(waitsForStillHead(queued), true)
    assert.equal(waitsForStillHead({ ...queued, state: 'reviewing' }), false)
    assert.equal(waitsForStillHead({ ...queued, rereview: true }), false)
    assert.equal(waitsForStillHead({ ...queued, promoted: true }), false)
    assert.equal(waitsForStillHead({ ...queued, asked: 1 }), false)
  })
})

describe('the claim leaves a waiting first review in the queue', () => {
  it('claims the next ready job past a waiting one, and the waiting one when its turn comes', () => {
    record(1, 'a1', T0)
    record(2, 'b1', T0 + 4 * MIN, { rereview: true })
    const now = T0 + 4 * MIN
    const skip = waits(now).ids
    assert.equal(skip.length, 1)
    assert.equal(store.claimNext(now, skip)?.number, 2)
    assert.equal(store.claimNext(now, skip), undefined)
    assert.equal(store.claimNext(T0 + 5 * MIN, waits(T0 + 5 * MIN).ids)?.number, 1)
  })
})

describe('the scheduler and status while a first review waits', () => {
  const build = (clock: ReturnType<typeof fixedClock>, watch: WatchConfig = WATCH, dry = false) =>
    createScheduling({
      clock,
      store,
      sessions: { detect: async () => 'closed' },
      config: { ...DEFAULT_SCHEDULE, timeZone: 'UTC' },
      watch,
      dry,
      limits: NO_LIMITS,
      timeouts: DEFAULT_TIMEOUTS,
      retries: DEFAULT_RETRIES,
      rng: { next: () => 0 },
    })

  it('says it is waiting for the head to stand still, with the minutes left, then runs', async () => {
    record(1, 'a1', T0)
    const clock = fixedClock(T0 + 2 * MIN)
    const scheduling = build(clock)
    const action = await scheduling.nextAction()
    assert.deepEqual(action, {
      action: 'wait',
      until: T0 + 5 * MIN,
      reason: 'first-review-wait',
      minutesLeft: 3,
    })
    assert.match(
      describeNextAction(action, 'UTC'),
      /waiting for the head to stand still \(3 min left\)/,
    )
    clock.set(T0 + 5 * MIN)
    assert.deepEqual(await scheduling.nextAction(), { action: 'run' })
  })

  it('a dry run never waits: the same queue is ready for it, and still waits live', async () => {
    record(1, 'a1', T0)
    const clock = fixedClock(T0 + MIN)
    assert.deepEqual(await build(clock, WATCH, true).nextAction(), { action: 'run' })
    assert.equal((await build(clock).nextAction()).action, 'wait')
  })

  it('runs a ready job even while another waits', async () => {
    record(1, 'a1', T0)
    record(2, 'b1', T0, { rereview: true })
    assert.deepEqual(await build(fixedClock(T0)).nextAction(), { action: 'run' })
  })

  it('is idle with nothing queued, and a pause still shows as a pause', async () => {
    assert.deepEqual(await build(fixedClock(T0)).nextAction(), { action: 'idle' })
    record(1, 'a1', T0)
    store.patchState({ paused: true })
    const action = await build(fixedClock(T0)).nextAction()
    assert.equal(action.action === 'wait' && action.reason, 'paused')
  })
})

describe('first_review_wait_minutes', () => {
  const parse = (value: unknown) =>
    parseWatchConfig({
      watch: { allow: 'list' },
      repos: { 'acme/api': { first_review_wait_minutes: value } },
    })

  it('defaults to 5 and accepts 0 to 30', () => {
    assert.equal(resolveRepo(WATCH, REPO).settings.firstReviewWaitMinutes, 5)
    for (const good of [0, 1, 30]) {
      const result = parse(good)
      assert.equal(result.ok, true)
      if (result.ok)
        assert.equal(resolveRepo(result.config, REPO).settings.firstReviewWaitMinutes, good)
    }
  })

  it('refuses a value outside 0 to 30, a fraction and a non-number, naming the key', () => {
    for (const bad of [-1, 31, 2.5, '5', true]) {
      const result = parse(bad)
      assert.equal(result.ok, false)
      if (!result.ok) assert.match(result.error, /first_review_wait_minutes/)
    }
  })

  it('is allowed on an owner/* entry, since waiting widens nothing', () => {
    const result = parseWatchConfig({ repos: { 'acme/*': { first_review_wait_minutes: 0 } } })
    assert.equal(result.ok, true)
  })
})

describe('where the wait shows', () => {
  it('reviewNow carries the minutes left for a waiting first review and none for a ready one', () => {
    record(1, 'a1', T0)
    record(2, 'b1', T0, { rereview: true })
    const jobs = store.listJobs(['queued'])
    const now = T0 + 2 * MIN
    const wait = { until: waits(now).until, now }
    assert.deepEqual(reviewNow(jobs, REPO, 1, null, wait), {
      state: 'queued',
      place: 2,
      waitMinutes: 3,
    })
    assert.deepEqual(reviewNow(jobs, REPO, 2, null, wait), { state: 'queued', place: 1 })
    assert.deepEqual(reviewNow(jobs, REPO, 1), { state: 'queued', place: 1 })
  })

  it('a waiting job takes its place after the ready ones', () => {
    record(1, 'a1', T0)
    record(2, 'b1', T0 + MIN, { rereview: true })
    const jobs = store.listJobs(['queued'])
    const now = T0 + 2 * MIN
    const wait = { until: waits(now).until, now }
    assert.deepEqual(reviewNow(jobs, REPO, 2, null, wait), { state: 'queued', place: 1 })
    assert.deepEqual(reviewNow(jobs, REPO, 1, null, wait), {
      state: 'queued',
      place: 2,
      waitMinutes: 3,
    })
  })

  it('the pull request page says what is waited for and for how long', () => {
    const words = stateWords({
      state: 'queued',
      place: 1,
      waitMinutes: 3,
      commit: 'aaaaaaa',
      hasEarlier: false,
    })
    assert.equal(
      words?.label,
      'Queued for review · place 1 · waiting for the head to stand still (3 min left)',
    )
    assert.match(words?.next ?? '', /30 minutes/)
  })
})

describe('the wait among the other holds, and on the inbox rows', () => {
  const base = {
    now: T0,
    config: { ...DEFAULT_SCHEDULE, timeZone: 'UTC' },
    queued: 0,
    running: false,
    paused: false,
    reviewsToday: 0,
    usagePause: null,
    interactive: 'closed' as const,
  }

  it('names the longest hold: a throttle that outlasts the wait is the one shown, and the wait when it is longest', () => {
    const throttled = decide({
      ...base,
      firstReviewReadyAt: T0 + 3 * MIN,
      throttleUntil: T0 + 60 * MIN,
    })
    assert.equal(throttled.action === 'wait' && throttled.reason, 'throttle')
    const waiting = decide({
      ...base,
      firstReviewReadyAt: T0 + 3 * MIN,
      throttleUntil: T0 + MIN,
    })
    assert.equal(waiting.action === 'wait' && waiting.reason, 'first-review-wait')
  })

  it('an inbox row carries the same wait and place as the pull request page', () => {
    record(1, 'a1', T0)
    const jobs = store.listJobs(['queued'])
    const now = T0 + 2 * MIN
    const note = {
      id: 1,
      jobId: null,
      kind: 'posted',
      repo: REPO,
      number: 1,
      title: 't',
      summary: null,
      counts: null,
      notifiedAt: now,
      createdAt: now,
    } as unknown as StoredNotification
    const item = itemOf(note, now, jobs, null, waits(now).until)
    assert.deepEqual(item.review, { state: 'queued', place: 1, waitMinutes: 3 })
  })
})
