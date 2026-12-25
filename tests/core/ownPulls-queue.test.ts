// The place of the owner's own pull requests in the queue: after every colleague's, and out of the last part of a
// day's limit.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { DEFAULT_RETRIES, DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { DEFAULT_SCHEDULE } from '../../src/core/scheduler.js'
import { createScheduling } from '../../src/core/scheduling.js'
import { turnOrder } from '../../src/core/ownQueue.js'
import { claimReviewJob, watchOnce } from '../../src/core/watcher.js'
import type { Beside, WatchDeps } from '../../src/core/watcher.js'
import { parseWatchConfig } from '../../src/core/watch-scope.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock, scriptedRng } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'
import {
  OWNER,
  TEAM_CORE,
  pullJson,
  searchJson,
  sha,
  teamsJson,
  viewerJson,
} from '../fixtures/github.js'

const T0 = Date.parse('2026-11-25T12:00:00Z')
const MIN = 60_000

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER, teamIds: [] })
})
afterEach(() => store.close())

const parsed = parseWatchConfig({
  watch: { own_pull_requests: 'private' },
  repos: { 'acme/api': { first_review_wait_minutes: 0 } },
})
assert.ok(parsed.ok)
const CONFIG = parsed.config

type Put = Partial<NewJob> & { number: number; age?: number; large?: boolean }
const large = new Set<number>()

function put({ number, age = 0, large: big = false, ...over }: Put): void {
  if (big) large.add(number)
  const at = T0 - age * MIN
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
    {
      repo: 'acme/api',
      number,
      headSha: sha(number),
      baseSha: sha(0xb1),
      baseRef: 'main',
      title: 't',
      author: 'sam-author',
      via: 'user',
      state: 'queued',
      source: 'search',
      ...over,
    },
  )
}
const mine = (p: Put): void => put({ author: OWNER, ...p })

function rig(more: Partial<WatchDeps> = {}) {
  const gh = new FakeGithub()
  const clock = fixedClock(T0)
  large.clear()
  gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
  gh.on('/repos/acme/api/contents', json(404, { message: 'Not Found' }))
  gh.on('/repos/acme/api/pulls/', (p) => {
    const n = Number(p.split('/').pop())
    const author = store.listJobs().find((j) => j.number === n)?.author
    return json(200, {
      ...(pullJson({
        number: n,
        head: sha(n),
        ...(author === OWNER ? { author, users: [] } : {}),
      }) as object),
      additions: large.has(n) ? 5000 : 1,
      deletions: 0,
      changed_files: 1,
    })
  })
  const deps: WatchDeps = {
    http: gh,
    store,
    clock,
    config: CONFIG,
    retries: DEFAULT_RETRIES,
    limits: NO_LIMITS,
    big: { minLines: 1000, minFiles: 100 },
    account: OWNER,
    forgetToken: () => {},
    ...more,
  }
  return { gh, clock, deps }
}

/** Claims and finishes until nothing is claimed; the numbers in the order they were taken. */
async function drain(deps: WatchDeps): Promise<number[]> {
  const order: number[] = []
  for (let i = 0; i < 30; i++) {
    const job = await claimReviewJob(deps)
    if (job === undefined) return order
    order.push(job.number)
    store.finish(job.jobId, 'done', T0, 0, false)
  }
  return order
}

describe('the queue with pull requests of the owner’s own in it', () => {
  it('takes every colleague’s first, whatever their age, and then the own ones, oldest first', async () => {
    const r = rig()
    mine({ number: 1, age: 90 })
    put({ number: 2, age: 5 })
    mine({ number: 3, age: 80 })
    put({ number: 4, age: 1 })
    assert.deepEqual(await drain(r.deps), [2, 4, 1, 3])
  })

  it('takes a large one of a colleague’s before an own one, however new it is', async () => {
    const r = rig()
    mine({ number: 1, age: 90 })
    put({ number: 2, large: true })
    assert.deepEqual(await drain(r.deps), [2, 1])
  })

  it('treats one the owner asked for by hand as any asked-for job', async () => {
    const r = rig()
    put({ number: 2, age: 5 })
    mine({ number: 1 })
    mine({ number: 3, asked: 1 })
    assert.deepEqual(await drain(r.deps), [3, 2, 1])
  })

  it('takes a colleague’s retry before an own one that has not been tried', async () => {
    const r = rig()
    mine({ number: 1, age: 90 })
    put({ number: 2 })
    const first = await claimReviewJob(r.deps)
    assert.equal(first?.number, 2)
    store.releaseClaim(first?.jobId ?? 0, T0, 'x', 3)
    assert.equal((await claimReviewJob(r.deps))?.number, 2)
  })

  it('is not held up by a colleague’s job that failed for good', async () => {
    const r = rig()
    mine({ number: 1 })
    put({ number: 2 })
    const first = await claimReviewJob(r.deps)
    store.releaseClaim(first?.jobId ?? 0, T0, 'x', 1)
    assert.deepEqual(await drain(r.deps), [1])
  })

  const standing = (minutes: number): WatchDeps['config'] => {
    const waiting = parseWatchConfig({
      watch: { own_pull_requests: 'private' },
      repos: { 'acme/api': { first_review_wait_minutes: minutes } },
    })
    assert.ok(waiting.ok)
    return waiting.config
  }
  /** A colleague's job waiting for its head, and an own one that is past its own wait. */
  const both = (): void => {
    mine({ number: 1, age: 90 })
    put({ number: 2 })
  }

  it('takes no own one while a colleague’s head has at most 15 minutes left to stand still', async () => {
    const r = rig({ config: standing(10) })
    both()
    assert.deepEqual(await drain(r.deps), [])
    r.clock.set(T0 + 10 * MIN)
    assert.deepEqual(await drain(r.deps), [2, 1])
  })

  it('takes the own one when the colleague’s wait ends later than that', async () => {
    const r = rig({ config: standing(20) })
    both()
    assert.deepEqual(await drain(r.deps), [1])
  })

  it('holds the own one back before a colleague’s follow-up that ends its quiet period soon', async () => {
    const r = rig()
    mine({ number: 1 })
    store.patchState({ followUpReadyAt: T0 + 10 * MIN })
    assert.deepEqual(await drain(r.deps), [])
    store.patchState({ followUpReadyAt: T0 + 16 * MIN })
    assert.deepEqual(await drain(r.deps), [1])
    mine({ number: 3 })
    // one that has just ended still holds back: the head-move pass queues it next
    store.patchState({ followUpReadyAt: T0 - 5 * MIN })
    assert.deepEqual(await drain(r.deps), [])
    store.patchState({ followUpReadyAt: T0 - 16 * MIN })
    assert.deepEqual(await drain(r.deps), [3])
  })

  it('takes an own one that has given way for two hours, however often the colleague opens more', async () => {
    const r = rig({ config: standing(10) })
    mine({ number: 1, age: 90 })
    let ownAt: number | undefined
    for (let minutes = 0; minutes <= 200 && ownAt === undefined; minutes += 5) {
      r.clock.set(T0 + minutes * MIN)
      // another colleague's pull request every five minutes, so that one is always about to be ready
      put({ number: 100 + minutes, age: -minutes })
      for (const n of await drain(r.deps)) if (n === 1) ownAt = minutes
    }
    assert.equal(ownAt, 120)
    assert.deepEqual(store.getState().ownHeldSince, {})
  })

  it('gives the next review of a pull request held back before two hours of its own', async () => {
    const r = rig({ config: standing(10) })
    both()
    assert.deepEqual(await drain(r.deps), [])
    r.clock.set(T0 + 10 * MIN)
    assert.deepEqual(await drain(r.deps), [2, 1])
    assert.deepEqual(store.getState().ownHeldSince, {})
    r.clock.set(T0 + 5 * 60 * MIN)
    mine({ number: 1, age: -300, headSha: sha(0x99), rereview: true })
    put({ number: 4, age: -300 })
    assert.deepEqual(await drain(r.deps), [])
  })

  for (const [name, end] of [
    ['the key goes off', 'off'],
    ['the pull request is dropped', 'dropped'],
  ] as const) {
    it(`forgets since when an own review was held back when ${name}`, async () => {
      const r = rig({ config: standing(10) })
      both()
      await drain(r.deps)
      assert.deepEqual(store.getState().ownHeldSince, { 'acme/api#1': T0 })
      if (end === 'dropped') {
        store.saveCheck({
          repo: 'acme/api',
          number: 1,
          seenUpdatedAt: null,
          verdict: 'skipped',
          reason: 'draft',
          baseline: false,
          checkedAt: T0,
          fingerprint: null,
          detail: null,
        })
      }
      const off = parseWatchConfig({ repos: { 'acme/api': {} } })
      assert.ok(off.ok)
      r.gh.on('/user', json(200, viewerJson()))
      r.gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
      r.gh.on('/notifications', json(200, []))
      r.gh.on('/search/issues', json(200, searchJson([])))
      await watchOnce({ ...r.deps, ...(end === 'off' ? { config: off.config } : {}) })
      assert.deepEqual(store.getState().ownHeldSince, {})
    })
  }

  for (const [name, setUp] of [
    [
      'failed for good',
      () => {
        put({ number: 2 })
        store.releaseClaim(store.claimNext(T0, [])!.id, T0, 'x', 1)
      },
    ],
    ['in the backlog', () => put({ number: 2, state: 'backlog' })],
  ] as const) {
    it(`is not held back by a colleague’s job that is ${name}`, async () => {
      const r = rig({ config: standing(10) })
      setUp()
      mine({ number: 1, age: 90 })
      assert.deepEqual(await drain(r.deps), [1])
    })
  }

  it('takes an own one when the sweep is one job and nothing else waits', async () => {
    const r = rig({ limits: { ...NO_LIMITS, claimSweepJobs: 1 } })
    mine({ number: 1 })
    assert.deepEqual(await drain(r.deps), [1])
    mine({ number: 3, large: true })
    assert.deepEqual(await drain(r.deps), [3])
  })

  it('takes a colleague’s large one, not an older own one, when the sweep runs out', async () => {
    const r = rig({ limits: { ...NO_LIMITS, claimSweepJobs: 1 } })
    mine({ number: 1, age: 90 })
    put({ number: 2, large: true })
    assert.equal((await claimReviewJob(r.deps))?.number, 2)
  })

  it('takes no own one beside a colleague’s big review, and does beside an own one', async () => {
    const r = rig()
    const beside = (): Beside => ({ tried: new Set(), big: new Set() })
    put({ number: 2, large: true })
    assert.equal((await claimReviewJob(r.deps))?.number, 2)
    mine({ number: 1 })
    assert.equal(await claimReviewJob(r.deps, false, beside()), undefined)
    assert.deepEqual(
      store.listJobs(['queued']).map((j) => j.number),
      [1],
    )
    for (const job of store.listJobs(['reviewing'])) store.finish(job.id, 'done', T0, 0, false)
    assert.deepEqual(await drain(r.deps), [1])
    mine({ number: 3, large: true })
    assert.equal((await claimReviewJob(r.deps))?.number, 3)
    mine({ number: 4 })
    assert.equal((await claimReviewJob(r.deps, false, beside()))?.number, 4)
  })
})

describe('the order shown as next in line', () => {
  const shown = (): number[] => {
    const queued = store.listJobs(['queued'])
    const wait = new Map(queued.filter((j) => j.number > 1).map((j) => [j.id, T0 + j.number * MIN]))
    return turnOrder(queued, store.getState(), wait, T0).map((j) => j.number)
  }

  it('keeps the store’s order of colleagues’ waiting heads when no own review is queued', () => {
    put({ number: 40 })
    put({ number: 2 })
    assert.deepEqual(shown(), [40, 2])
  })

  it('puts a head about to stand still first once an own review is queued', () => {
    put({ number: 40 })
    put({ number: 2 })
    mine({ number: 1 })
    assert.deepEqual(shown(), [2, 1, 40])
  })
})

describe('the last part of the day’s limit', () => {
  const day = '2026-11-25'
  const schedule = (dailyCap: number | null) => ({
    schedule: { dailyCap, timeZone: 'UTC' },
  })

  for (const [cap, done, taken] of [
    [20, 14, true],
    [20, 15, false],
    [4, 2, true],
    [4, 3, false],
    [2, 0, true],
    [2, 1, false],
    [1, 0, true],
    [null, 500, true],
  ] as const) {
    it(`${taken ? 'starts' : 'does not start'} an own one with ${done} of ${cap ?? 'no cap'} used`, async () => {
      const r = rig(schedule(cap))
      store.addReviews(day, done)
      mine({ number: 1 })
      assert.equal((await claimReviewJob(r.deps))?.number, taken ? 1 : undefined)
    })
  }

  it('still starts a colleague’s, and one the owner asked for, in that part', async () => {
    const r = rig(schedule(4))
    store.addReviews(day, 3)
    mine({ number: 1, age: 9 })
    mine({ number: 2, asked: 1 })
    put({ number: 3 })
    assert.deepEqual(await drain(r.deps), [2, 3])
  })

  it('lets the claim run for an own one it has not yet seen held, so that since when is noted', async () => {
    const clock = fixedClock(T0)
    const waiting = parseWatchConfig({
      watch: { own_pull_requests: 'private' },
      repos: { 'acme/api': { first_review_wait_minutes: 10 } },
    })
    assert.ok(waiting.ok)
    const scheduling = createScheduling({
      clock,
      store,
      sessions: { detect: () => Promise.resolve('closed') },
      config: { ...DEFAULT_SCHEDULE, timeZone: 'UTC', waitForInteractive: false },
      watch: waiting.config,
      retries: DEFAULT_RETRIES,
      limits: NO_LIMITS,
      timeouts: DEFAULT_TIMEOUTS,
      rng: scriptedRng(0.5),
    })
    mine({ number: 1, age: 90 })
    put({ number: 2 })
    assert.equal((await scheduling.nextAction()).action, 'run')
    const r = rig({ config: waiting.config })
    assert.equal(await claimReviewJob(r.deps), undefined)
    assert.deepEqual(store.getState().ownHeldSince, { 'acme/api#1': T0 })
    assert.notEqual((await scheduling.nextAction()).action, 'run')
  })

  it('says there is nothing to review, not that a review may start, when only such own ones wait', async () => {
    const clock = fixedClock(T0)
    const scheduling = createScheduling({
      clock,
      store,
      sessions: { detect: () => Promise.resolve('closed') },
      config: { ...DEFAULT_SCHEDULE, dailyCap: 4, timeZone: 'UTC', waitForInteractive: false },
      watch: CONFIG,
      retries: DEFAULT_RETRIES,
      limits: NO_LIMITS,
      timeouts: DEFAULT_TIMEOUTS,
      rng: scriptedRng(0.5),
    })
    mine({ number: 1 })
    store.addReviews(day, 2)
    assert.equal((await scheduling.nextAction()).action, 'run')
    store.addReviews(day, 1)
    assert.equal((await scheduling.nextAction()).action, 'idle')
    put({ number: 2 })
    assert.equal((await scheduling.nextAction()).action, 'run')
  })
})

describe('without a pull request of the owner’s in the queue', () => {
  const run = async (more: Partial<WatchDeps>) => {
    const r = rig(more)
    store.addReviews('2026-11-25', 19)
    put({ number: 1, age: 50 })
    put({ number: 2, age: 40, large: true })
    put({ number: 3, age: 30 })
    put({ number: 4, age: 20, large: true, asked: 1 })
    put({ number: 5, age: 60 })
    const first = await claimReviewJob(r.deps)
    store.releaseClaim(first?.jobId ?? 0, T0, 'x', 3)
    return { order: await drain(r.deps), requests: r.gh.calls }
  }

  it('keeps the order and the requests as they were, key or no key and near the limit', async () => {
    const off = parseWatchConfig({
      repos: { 'acme/api': { first_review_wait_minutes: 0 } },
    })
    assert.ok(off.ok)
    const before = await run({ config: off.config })
    store.close()
    store = await openWatchStore(':memory:')
    store.patchState({ login: OWNER, teamIds: [] })
    const after = await run({ schedule: { dailyCap: 20, timeZone: 'UTC' } })
    assert.deepEqual(before.order, [5, 1, 3, 4, 2])
    assert.deepEqual(after, before)
  })
})
