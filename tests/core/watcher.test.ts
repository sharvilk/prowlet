import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { accountMismatchSentence } from '../../src/core/account.js'
import { GithubError, TokenUnavailableError } from '../../src/core/github-errors.js'
import { DEFAULT_RETRIES } from '../../src/core/giveUp.js'
import { failureSentence } from '../../src/core/history.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { decisionFingerprint } from '../../src/core/recheck.js'
import { claimReviewJob, SERVER_ATTEMPT_WINDOW_MS, watchOnce } from '../../src/core/watcher.js'
import type { PassReport, WatchDeps } from '../../src/core/watcher.js'
import { readInbox } from '../../src/core/views.js'
import { DEFAULT_WATCH_CONFIG, parseWatchConfig } from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import type { StoredCheck } from '../../src/core/watch-types.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'
import {
  OWNER,
  TEAM_CORE,
  TEAM_OTHER,
  pullJson,
  searchJson,
  sha,
  teamsJson,
  threadJson,
  viewerJson,
} from '../fixtures/github.js'

const T0 = Date.parse('2026-11-25T09:00:00Z')
const MIN = 60_000

function config(raw: unknown): WatchConfig {
  const parsed = parseWatchConfig(raw)
  assert.ok(parsed.ok, 'the test configuration is valid')
  return parsed.config
}
/** Everything watched, and a first review starts at once in the claim tests (its wait has its own tests). */
const ALL = config({
  watch: { allow: 'all' },
  repos: { 'acme/*': { first_review_wait_minutes: 0 } },
})

type Env = {
  gh: FakeGithub
  store: WatchStore
  clock: ReturnType<typeof fixedClock>
  deps: WatchDeps
  /** How many times the pass asked for the cached token to be dropped. */
  forgotten: { count: number }
}

let store: WatchStore
/** The `confirmations_per_pass` the capped tests set. */
const CONFIRMATIONS = 200
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

/** A GitHub where the owner is a member of one team, nothing is requested, and notifications work. */
function env(
  cfg: WatchConfig = ALL,
): Env & { notify: { etag: string; threads: unknown[] }; hits: unknown[] } {
  const gh = new FakeGithub()
  const clock = fixedClock(T0)
  const notify = { etag: 'W/"v1"', threads: [] as unknown[] }
  const search = { hits: [] as unknown[] }
  const forgotten = { count: 0 }
  gh.on('/user', json(200, viewerJson()))
  gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on('/notifications?all=true&per_page=1', (_p, o) =>
    o.etag === notify.etag
      ? json(304, null, { 'x-poll-interval': '60' })
      : json(200, [], { etag: notify.etag, 'x-poll-interval': '60' }),
  )
  gh.on('/notifications?all=true&since=', () => json(200, notify.threads))
  gh.on('/search/issues', () => json(200, searchJson(search.hits as never[])))
  return {
    gh,
    store,
    clock,
    deps: {
      http: gh,
      store,
      clock,
      config: cfg,
      retries: DEFAULT_RETRIES,
      limits: NO_LIMITS,
      account: OWNER,
      forgetToken: () => {
        forgotten.count++
      },
    },
    forgotten,
    notify,
    hits: search.hits,
  }
}

const outcomes = (r: PassReport): string[] =>
  r.outcomes.map(
    (o) => `${o.repo}#${o.number} ${o.result}${o.reason === undefined ? '' : ` ${o.reason}`}`,
  )

describe('a watcher with nothing allowed', () => {
  it('asks GitHub nothing and queues nothing: the allow-list is empty by default', async () => {
    const e = env(DEFAULT_WATCH_CONFIG)
    const report = await watchOnce(e.deps)
    assert.equal(report.idle, true)
    assert.equal(e.gh.calls.length, 0)
    assert.deepEqual(store.listJobs(), [])
  })

  it('still records the pass time, so a service with nothing to watch shows life', async () => {
    const e = env(DEFAULT_WATCH_CONFIG)
    await watchOnce(e.deps)
    assert.notEqual(store.getState().lastPassAt, null)
    assert.equal(store.getState().lastFailure, null)
  })

  it('never reads, queues or lists a repository outside a list', async () => {
    const e = env(config({ repos: { 'acme/api': {} } }))
    e.hits.push({ repo: 'acme/api', number: 1 }, { repo: 'globex/docs', number: 2 })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    const report = await watchOnce(e.deps)
    assert.equal(report.ignored, 1)
    assert.deepEqual(e.gh.paths('/repos/globex'), [])
    assert.deepEqual(
      store.listJobs().map((j) => j.repo),
      ['acme/api'],
    )
  })

  it('ignores a notification for a repository outside the list without reading its pull request', async () => {
    const e = env(config({ repos: { 'acme/api': {} } }))
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ repo: 'globex/docs', number: 5 })]
    e.clock.set(T0 + MIN)
    const report = await watchOnce(e.deps)
    assert.equal(report.ignored, 1)
    assert.deepEqual(e.gh.paths('/repos/globex'), [])
  })
})

describe('the first start', () => {
  it('lists what is already open as backlog and reviews only what arrives after', async () => {
    const e = env()
    e.hits.push({ number: 1 }, { number: 2 })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2, draft: true })))

    const first = await watchOnce(e.deps)
    assert.deepEqual(
      first.events.map((x) => x.type),
      ['first_start', 'baseline_listed'],
    )
    assert.deepEqual(outcomes(first), ['acme/api#1 backlog', 'acme/api#2 skipped draft'])
    assert.equal(store.getState().firstStartAt, T0)
    assert.equal(store.getState().baselineDone, true)
    // The notifications API was only asked where things stand; no history was read.
    assert.deepEqual(e.gh.paths('/notifications?all=true&since'), [])
    assert.deepEqual(store.listJobs(['queued']), [])

    // A request made after the first start is queued for review.
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 3 })]
    e.gh.on('/repos/acme/api/pulls/3', json(200, pullJson({ number: 3, head: sha(0xc3) })))
    e.clock.set(T0 + MIN)
    const second = await watchOnce(e.deps)
    assert.deepEqual(outcomes(second), ['acme/api#3 queued'])
    assert.ok(
      e.gh
        .paths('/notifications?all=true&since')
        .at(0)
        ?.includes(encodeURIComponent('2026-11-25T09:00:00.000Z')),
    )
    assert.deepEqual(
      store.listJobs(['queued']).map((j) => j.number),
      [3],
    )
    assert.deepEqual(
      store.listJobs(['backlog']).map((j) => j.number),
      [1],
    )
  })

  it("does not count the first start's listing as requests found, even after one is promoted; a request after it is", async () => {
    const e = env()
    e.hits.push({ number: 1 }, { number: 2 })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
    await watchOnce(e.deps)
    assert.equal(store.promoteBacklog('acme/api', 1, T0 + 30_000), true)

    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 3 })]
    e.gh.on('/repos/acme/api/pulls/3', json(200, pullJson({ number: 3, head: sha(0xc3) })))
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)

    assert.deepEqual(
      store.listJobs(['queued']).map((j) => j.number),
      [1, 3],
    )
    const { home } = readInbox(store, { held: true, pid: 1 }, 'UTC', T0 + 2 * MIN)
    assert.equal(home.kpis.reviewed.arrivedLastHour, 1)
    assert.equal(
      home.chart.reduce((sum, b) => sum + b.arrived, 0),
      1,
    )
  })

  it('keeps a backlog pull request in the backlog when it gets a new head, and replaces its old entry', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa1) })))
    await watchOnce(e.deps)

    e.hits.length = 0
    e.hits.push({ number: 1, updatedAt: '2026-11-25T09:03:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa2) })))
    e.clock.set(T0 + 6 * MIN)
    const report = await watchOnce(e.deps)
    assert.deepEqual(outcomes(report), ['acme/api#1 backlog'])
    assert.deepEqual(
      store.listJobs().map((j) => `${j.headSha.slice(-2)} ${j.state}`),
      ['a1 superseded', 'a2 backlog'],
    )
  })

  it('does not put a pull request back in the backlog once the owner asked for it and it was reviewed', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa1) })))
    await watchOnce(e.deps)
    assert.equal(store.promoteBacklog('acme/api', 1, T0 + MIN), true)
    const job = store.claimNext(T0 + MIN)
    assert.ok(job)
    store.finish(job.id, 'done', T0 + 2 * MIN)

    e.hits.length = 0
    e.hits.push({ number: 1, updatedAt: '2026-11-25T09:10:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa2) })))
    e.clock.set(T0 + 10 * MIN)
    const report = await watchOnce(e.deps)
    assert.deepEqual(outcomes(report), ['acme/api#1 queued'])
    assert.deepEqual(
      store.listJobs().map((j) => `${j.headSha.slice(-2)} ${j.state}`),
      ['a1 done', 'a2 queued'],
    )
  })

  it('does not put a pull request back in the backlog once the owner asked for it, though no review has run', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa1) })))
    await watchOnce(e.deps)
    assert.equal(store.promoteBacklog('acme/api', 1, T0 + MIN), true)

    e.hits.length = 0
    e.hits.push({ number: 1, updatedAt: '2026-11-25T09:10:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa2) })))
    e.clock.set(T0 + 10 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#1 queued'])
  })

  // A pull request whose check says it entered the first start's backlog, with one job of the owner's that finished
  // the way a test needs; a second head then arrives.
  const listedThenFinished = async (finish: (jobId: number) => void): Promise<string[]> => {
    const e = env()
    await watchOnce(e.deps)
    const checked: StoredCheck = {
      repo: 'acme/api',
      number: 1,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: true,
      checkedAt: T0,
      fingerprint: null,
      detail: null,
    }
    const first: NewJob = {
      repo: 'acme/api',
      number: 1,
      headSha: sha(0xa1),
      baseSha: sha(0xb1),
      baseRef: 'main',
      title: 'Add retry',
      author: 'sam',
      via: 'user',
      state: 'queued',
      source: 'search',
    }
    store.saveCheck(checked, first)
    const claimed = store.claimNext(T0 + MIN)
    assert.ok(claimed)
    finish(claimed.id)
    e.hits.push({ number: 1, updatedAt: '2026-11-25T09:10:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa2) })))
    e.clock.set(T0 + 10 * MIN)
    return outcomes(await watchOnce(e.deps))
  }

  it('does not put a pull request back in the backlog once PRowlet reviewed it, though the owner never asked', async () => {
    const result = await listedThenFinished((id) => store.finish(id, 'done', T0 + 2 * MIN))
    assert.deepEqual(result, ['acme/api#1 queued'])
  })

  it('keeps a pull request in the backlog when its only review was a dry run', async () => {
    const result = await listedThenFinished((id) =>
      store.finish(id, 'done', T0 + 2 * MIN, undefined, true),
    )
    assert.deepEqual(result, ['acme/api#1 backlog'])
  })

  it('keeps a listed pull request nobody asked for or reviewed in the backlog on a new head', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa1) })))
    await watchOnce(e.deps)
    e.hits.length = 0
    e.hits.push({ number: 1, updatedAt: '2026-11-25T09:10:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, head: sha(0xa2) })))
    e.clock.set(T0 + 10 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#1 backlog'])
  })

  it('confirms every pending pull request in one pass when confirmations_per_pass is not set', async () => {
    const e = env()
    for (let n = 1; n <= 205; n++) {
      e.hits.push({ number: n })
      e.gh.on(`/repos/acme/api/pulls/${n}`, json(200, pullJson({ number: n, head: sha(n) })))
    }
    const first = await watchOnce(e.deps)
    assert.ok(!first.events.some((x) => x.type === 'confirmation_cap_reached'))
    assert.equal(store.listJobs(['backlog']).length, 205)
  })

  for (const confirmationsPerPass of [null, 10]) {
    it(`raises no cap event for a pull request that stays pending because its read failed (limit ${confirmationsPerPass})`, async () => {
      const e = env()
      e.deps.limits = { confirmationsPerPass, claimSweepJobs: null }
      e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' }, { number: 2 })
      e.gh.on('/repos/acme/api/pulls/1', json(500, { message: 'Server Error' }))
      e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
      const report = await watchOnce(e.deps)
      assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')
      assert.ok(!report.events.some((x) => x.type === 'confirmation_cap_reached'))
    })
  }

  it('gives the places of confirmations_per_pass to pull requests it may look at, not to ones under review', async () => {
    const e = env()
    e.deps.limits = { confirmationsPerPass: 1, claimSweepJobs: null }
    e.hits.push({ number: 1 }, { number: 2 })
    e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
    const report = await watchOnce({ ...e.deps, leave: [{ repo: 'acme/api', number: 1 }] })
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')
    assert.equal(store.getCheck('acme/api', 2)?.verdict, 'accepted')
    assert.ok(!report.events.some((x) => x.type === 'confirmation_cap_reached'))
  })

  it('lists a backlog the size of the first pass limit across passes without queueing any of it', async () => {
    const e = env()
    e.deps.limits = { confirmationsPerPass: CONFIRMATIONS, claimSweepJobs: null }
    const total = CONFIRMATIONS + 5
    for (let n = 1; n <= total; n++) {
      e.hits.push({ number: n })
      e.gh.on(`/repos/acme/api/pulls/${n}`, json(200, pullJson({ number: n, head: sha(n) })))
    }
    const first = await watchOnce(e.deps)
    assert.ok(first.events.some((x) => x.type === 'confirmation_cap_reached'))
    assert.equal(store.listJobs(['backlog']).length, CONFIRMATIONS)
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    assert.equal(store.listJobs(['backlog']).length, total)
    assert.deepEqual(store.listJobs(['queued']), [])
  })

  describe('over several pages', () => {
    const hitsOf = (from: number, to: number): { number: number }[] =>
      Array.from({ length: to - from + 1 }, (_, i) => ({ number: from + i }))
    const pages = (e: { gh: FakeGithub }, second: unknown): void => {
      e.gh.on('/search/issues', (p) =>
        p.endsWith('page=1')
          ? json(200, searchJson(hitsOf(1, 100), { total: 101 }))
          : json(200, second),
      )
      everyPull(e)
    }

    it('is complete when every page agrees on the total and the distinct hits add up to it', async () => {
      const e = env()
      pages(e, searchJson(hitsOf(101, 101), { total: 101 }))
      await watchOnce(e.deps)
      assert.equal(store.getState().baselineComplete, true)
    })

    it('is not complete when an item shifted between pages and one was seen twice', async () => {
      const e = env()
      pages(e, searchJson(hitsOf(100, 100), { total: 101 }))
      const report = await watchOnce(e.deps)
      assert.equal(store.getState().baselineComplete, false)
      assert.ok(report.events.some((x) => x.type === 'search_incomplete'))
    })

    it('is not complete when the pages report different totals', async () => {
      const e = env()
      pages(e, searchJson(hitsOf(101, 101), { total: 100 }))
      await watchOnce(e.deps)
      assert.equal(store.getState().baselineComplete, false)
    })
  })

  it('does not call the first listing complete when GitHub cut it off, but still lists what it saw', async () => {
    const e = env()
    e.gh.on('/search/issues', json(200, searchJson([{ number: 1 }], { incomplete: true })))
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    const report = await watchOnce(e.deps)
    assert.ok(report.events.some((x) => x.type === 'search_incomplete'))
    assert.equal(store.getState().baselineComplete, false)
    assert.deepEqual(store.getState().baselineScopes, [])
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['backlog'],
    )
  })
})

describe('notifications', () => {
  it('a 304 costs one request and reads nothing else', async () => {
    const e = env()
    await watchOnce(e.deps) // first look: the ETag is remembered
    e.gh.clear()
    e.clock.set(T0 + MIN)
    const report = await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths(), ['/notifications?all=true&per_page=1'])
    assert.equal(e.gh.calls[0]?.options.etag, 'W/"v1"')
    assert.equal(report.pollSeconds, 60)
    assert.deepEqual(report.outcomes, [])
  })

  it('follows a different X-Poll-Interval', async () => {
    const e = env()
    e.gh.on('/notifications?all=true&per_page=1', json(304, null, { 'x-poll-interval': '120' }))
    store.patchState({
      notificationsEtag: 'W/"v1"',
      notificationsSince: '2026-11-25T08:00:00.000Z',
      baselineDone: true,
      lastSearchAt: T0,
      firstStartAt: T0,
    })
    const report = await watchOnce(e.deps)
    assert.equal(report.pollSeconds, 120)
  })

  it('takes every pull request thread whatever its reason, and lets the pull request decide', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [
      threadJson({ number: 4, reason: 'comment' }),
      threadJson({ number: 5, type: 'Issue' }),
      threadJson({ number: 6, url: 'https://evil.example/repos/acme/api/pulls/6' }),
      threadJson({ number: 7, reason: 'mention' }),
    ]
    e.gh.on('/repos/acme/api/pulls/4', json(200, pullJson({ number: 4 })))
    e.gh.on('/repos/acme/api/pulls/7', json(200, pullJson({ number: 7, users: ['someone-else'] })))
    e.clock.set(T0 + MIN)
    const report = await watchOnce(e.deps)
    // A comment after the request changed the thread's reason: the pull request still asks the owner.
    assert.deepEqual(outcomes(report), ['acme/api#4 queued', 'acme/api#7 skipped not_requested'])
    assert.deepEqual(e.gh.paths('/repos/'), ['/repos/acme/api/pulls/4', '/repos/acme/api/pulls/7'])
  })

  it('saves the new ETag only after the change was read, so a failed read is retried', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 8 })]
    e.gh.on('/repos/acme/api/pulls/8', json(200, pullJson({ number: 8 })))
    e.gh.on('/notifications?all=true&since=', json(500, { message: 'oops' }))
    e.clock.set(T0 + MIN)
    const failed = await watchOnce(e.deps)
    assert.equal(failed.failure?.kind, 'server')
    assert.equal(store.getState().notificationsEtag, 'W/"v1"')

    e.gh.on('/notifications?all=true&since=', () => json(200, e.notify.threads))
    e.clock.set(T0 + 2 * MIN)
    const retried = await watchOnce(e.deps)
    assert.deepEqual(outcomes(retried), ['acme/api#8 queued'])
    assert.equal(store.getState().notificationsEtag, 'W/"v2"')
    assert.equal(store.getState().lastFailure, null)
  })
})

describe('the search safety net', () => {
  it('catches a request the notifications missed, once the net is due, and not before', async () => {
    const e = env()
    await watchOnce(e.deps) // first start: the net runs, nothing open
    e.hits.push({ number: 9 })
    e.gh.on('/repos/acme/api/pulls/9', json(200, pullJson({ number: 9 })))

    e.gh.clear()
    e.clock.set(T0 + 3 * MIN)
    await watchOnce(e.deps) // notifications say nothing changed; the net is not due
    assert.deepEqual(e.gh.paths('/search'), [])
    assert.deepEqual(store.listJobs(), [])

    e.clock.set(T0 + 5 * MIN)
    const report = await watchOnce(e.deps)
    assert.deepEqual(outcomes(report), ['acme/api#9 queued'])
    assert.equal(store.listJobs()[0]?.source, 'search')
  })

  it('does not read again a hit that has not changed since it was decided', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, draft: true })))
    await watchOnce(e.deps)
    e.gh.clear()
    e.clock.set(T0 + 5 * MIN)
    const report = await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), [])
    assert.deepEqual(report.outcomes, [])

    e.hits[0] = { number: 1, updatedAt: '2026-11-25T09:04:00Z' }
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1, draft: false })))
    e.clock.set(T0 + 10 * MIN)
    const again = await watchOnce(e.deps)
    assert.deepEqual(outcomes(again), ['acme/api#1 backlog'])
  })
})

describe('a token the notifications API refuses', () => {
  it('falls back to search alone, says so, and tries notifications again an hour later', async () => {
    const e = env()
    e.gh.on(
      '/notifications',
      json(403, { message: 'Resource not accessible by personal access token' }),
    )
    const first = await watchOnce(e.deps)
    const unavailable = first.events.find((x) => x.type === 'notifications_unavailable')
    assert.ok(unavailable && unavailable.type === 'notifications_unavailable')
    assert.match(unavailable.reason, /Resource not accessible/)
    assert.equal(first.mode, 'search_only')
    assert.equal(first.failure, undefined)
    assert.equal(store.getState().modeReason?.includes('Resource not accessible'), true)

    // Search runs every minute instead of every five, and finds a new request.
    e.hits.push({ number: 11 })
    e.gh.on('/repos/acme/api/pulls/11', json(200, pullJson({ number: 11 })))
    e.gh.clear()
    e.clock.set(T0 + MIN)
    const second = await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/notifications'), [])
    assert.deepEqual(outcomes(second), ['acme/api#11 queued'])
    assert.equal(
      second.events.some((x) => x.type === 'notifications_unavailable'),
      false,
    )

    // The token is fixed: an hour on, the API is tried again and used from then on.
    e.gh.on('/notifications?all=true&per_page=1', json(200, [], { etag: 'W/"v9"' }))
    e.clock.set(T0 + 61 * MIN)
    const third = await watchOnce(e.deps)
    assert.ok(third.events.some((x) => x.type === 'notifications_restored'))
    assert.equal(third.mode, 'notifications')
    assert.equal(store.getState().notificationsEtag, 'W/"v9"')
  })
})

describe('a pinned account', () => {
  it('lets the pass run when /user answers as the pinned login, whatever its letter case', async () => {
    const e = env()
    const report = await watchOnce({ ...e.deps, account: OWNER.toUpperCase() })
    assert.equal(report.failure, undefined)
    assert.equal(store.getState().login, OWNER)
  })

  it('stops the pass at once when /user answers as another account, and stores no login', async () => {
    const e = env()
    const report = await watchOnce({ ...e.deps, account: 'octo-owner' })
    assert.equal(report.failure?.kind, 'account_mismatch')
    assert.equal(report.failure?.message, accountMismatchSentence('octo-owner'))
    assert.equal(
      accountMismatchSentence('octo-owner'),
      'GitHub answered as another account than @octo-owner, the one PRowlet acts as, so it stopped all GitHub work; check `gh auth status` shows @octo-owner signed in (a renamed account needs `prowlet init` again)',
    )
    assert.deepEqual(e.gh.paths(), ['/user'])
    assert.equal(store.getState().login, null)
    assert.equal(store.getState().identityCheckedAt, null)
    assert.equal(store.getState().lastFailure?.kind, 'account_mismatch')
    assert.deepEqual(store.listJobs(), [])
  })

  it('reads the login again when the one it kept is not the pinned one', async () => {
    const e = env()
    await watchOnce(e.deps)
    assert.equal(e.gh.paths('/user').filter((p) => p === '/user').length, 1)
    e.clock.set(T0 + 6 * MIN)
    const report = await watchOnce({ ...e.deps, account: 'octo-owner' })
    assert.equal(report.failure?.kind, 'account_mismatch')
    assert.equal(e.gh.paths('/user').filter((p) => p === '/user').length, 2)
  })

  it('drops the cached token at once when /user answers as another account, and not when it answers as the pinned one', async () => {
    const e = env()
    await watchOnce(e.deps)
    assert.equal(e.forgotten.count, 0)
    const report = await watchOnce({ ...e.deps, account: 'octo-owner' })
    assert.equal(report.failure?.kind, 'account_mismatch')
    assert.equal(e.forgotten.count, 1)
  })

  it('keeps the login for a day when it is the pinned one', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.clock.set(T0 + 6 * MIN)
    await watchOnce(e.deps)
    assert.equal(e.gh.paths('/user').filter((p) => p === '/user').length, 1)
  })
})

describe('failures are typed and the pass survives them', () => {
  it('reports a rejected token as auth, stops the pass, queues nothing and remembers it', async () => {
    const e = env()
    e.gh.on('/user', json(401, { message: 'Bad credentials' }))
    const report = await watchOnce(e.deps)
    assert.equal(report.failure?.kind, 'auth')
    assert.match(report.failure?.message ?? '', /gh auth login/)
    assert.deepEqual(e.gh.paths(), ['/user'])
    assert.equal(store.getState().lastFailure?.kind, 'auth')
  })

  it('reads the login again on the pass after GitHub rejected the token, though it was read minutes ago', async () => {
    const e = env()
    await watchOnce(e.deps)
    assert.equal(e.gh.paths('/user').filter((p) => p === '/user').length, 1)
    e.gh.on('/notifications?all=true&per_page=1', json(401, { message: 'Bad credentials' }))
    e.clock.set(T0 + 6 * MIN)
    assert.equal((await watchOnce(e.deps)).failure?.kind, 'auth')
    assert.equal(store.getState().identityCheckedAt, null)
    e.gh.on('/notifications?all=true&per_page=1', json(200, [], { etag: 'W/"v1"' }))
    e.clock.set(T0 + 12 * MIN)
    await watchOnce(e.deps)
    assert.equal(e.gh.paths('/user').filter((p) => p === '/user').length, 2)
  })

  it('keeps the login it read for a day while nothing is rejected', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.clock.set(T0 + 6 * MIN)
    await watchOnce(e.deps)
    assert.equal(e.gh.paths('/user').filter((p) => p === '/user').length, 1)
  })

  it('reports a rate limit with how long GitHub asked to wait, and stops', async () => {
    const e = env()
    e.gh.on(
      '/notifications?all=true&per_page=1',
      json(429, { message: 'slow down' }, { 'retry-after': '90' }),
    )
    const report = await watchOnce(e.deps)
    assert.equal(report.failure?.kind, 'rate_limited')
    assert.equal(report.failure?.retryAfterMs, 90_000)
    assert.deepEqual(e.gh.paths('/search'), [])
  })

  it('carries on to the search when the notifications fail for a passing reason', async () => {
    const e = env()
    e.gh.on('/notifications?all=true&per_page=1', json(502, {}))
    e.hits.push({ number: 12 })
    e.gh.on('/repos/acme/api/pulls/12', json(200, pullJson({ number: 12 })))
    const report = await watchOnce(e.deps)
    assert.equal(report.failure?.kind, 'server')
    assert.equal(store.listJobs().length, 1)
  })

  it('treats a network failure as a failure, not a crash', async () => {
    const e = env()
    e.gh.on('/user', () => {
      throw new GithubError('network', 'could not reach GitHub; will try again')
    })
    const report = await watchOnce(e.deps)
    assert.equal(report.failure?.kind, 'network')
  })

  it('never queues a pull request whose JSON is malformed, and does not read it again until it changes', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' }, { number: 2 })
    e.gh.on('/repos/acme/api/pulls/1', json(200, { number: 1, state: 'open' }))
    e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
    const report = await watchOnce(e.deps)
    assert.deepEqual(outcomes(report), ['acme/api#1 skipped unreadable', 'acme/api#2 backlog'])
    assert.equal(report.failure?.kind, 'bad_response')
    assert.deepEqual(
      store.listJobs().map((j) => j.number),
      [2],
    )
  })

  it('skips a pull request that no longer exists', async () => {
    const e = env()
    e.hits.push({ number: 1 })
    e.gh.on('/repos/acme/api/pulls/1', json(404, { message: 'Not Found' }))
    const report = await watchOnce(e.deps)
    assert.deepEqual(outcomes(report), ['acme/api#1 skipped not_found'])
  })

  it('says team requests cannot be told apart when the teams are unreadable, and skips them', async () => {
    const e = env()
    e.gh.on('/user/teams', json(403, { message: 'Must have admin rights' }))
    e.hits.push({ number: 1 })
    e.gh.on(
      '/repos/acme/api/pulls/1',
      json(200, pullJson({ number: 1, users: [], teams: [TEAM_CORE] })),
    )
    const report = await watchOnce(e.deps)
    assert.ok(report.events.some((x) => x.type === 'teams_unreadable'))
    assert.deepEqual(outcomes(report), ['acme/api#1 skipped teams_unreadable'])
  })
})

describe('dedupe', () => {
  it('queues one pull request head once, whether notification and search both find it', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api/pulls/20', json(200, pullJson({ number: 20, head: sha(0xd1) })))
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 20 })]
    e.clock.set(T0 + MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#20 queued'])

    e.hits.push({ number: 20 })
    e.clock.set(T0 + 6 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#20 duplicate'])
    assert.equal(store.listJobs().length, 1)
  })

  it('makes a new head a new job and retires the old one that was still waiting', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api/pulls/21', json(200, pullJson({ number: 21, head: sha(0xe1) })))
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 21 })]
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)

    e.gh.on('/repos/acme/api/pulls/21', json(200, pullJson({ number: 21, head: sha(0xe2) })))
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 21, updatedAt: '2026-11-25T10:05:00Z' })]
    e.clock.set(T0 + 2 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(
      store.listJobs().map((j) => `${j.headSha.slice(-2)} ${j.state}`),
      ['e1 superseded', 'e2 queued'],
    )
  })

  it('does not queue again a head already reviewed', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api/pulls/22', json(200, pullJson({ number: 22 })))
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 22 })]
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    const job = store.claimNext(T0 + MIN)
    assert.ok(job)
    store.finish(job.id, 'done', T0 + MIN)

    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 22, updatedAt: '2026-11-25T10:05:00Z' })]
    e.clock.set(T0 + 2 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#22 duplicate'])
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['done'],
    )
  })
})

describe('team requests', () => {
  let next = 30
  async function queuedVia(cfg: WatchConfig, users: string[], teams: number[]): Promise<string[]> {
    const e = env(cfg)
    const n = next++
    await watchOnce(e.deps)
    e.gh.on(`/repos/acme/api/pulls/${n}`, json(200, pullJson({ number: n, users, teams })))
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: n })]
    e.clock.set(T0 + MIN)
    return outcomes(await watchOnce(e.deps)).map((o) => o.replace(`#${n}`, '#N'))
  }

  it('reviews a request to one of their teams, and not to a team they are not in', async () => {
    assert.deepEqual(await queuedVia(ALL, [], [TEAM_CORE]), ['acme/api#N queued'])
    assert.deepEqual(await queuedVia(ALL, [], [TEAM_OTHER]), ['acme/api#N skipped not_requested'])
  })

  it('turns team requests off for one repository, but a request to the owner personally still counts', async () => {
    const off = config({ watch: { allow: 'all' }, repos: { 'acme/api': { teams: false } } })
    assert.deepEqual(await queuedVia(off, [], [TEAM_CORE]), ['acme/api#N skipped teams_off'])
    assert.deepEqual(await queuedVia(off, [OWNER], [TEAM_CORE]), ['acme/api#N queued'])
  })
})

describe('a large pull request in the queue', () => {
  const BAR = { minLines: 3000, minFiles: 100 }
  /** #40 is large and asked first; #41, ordinary, a minute later. Both have stood still. */
  async function two(sizes: { 40: object; 41: object }) {
    const e = env(config({ watch: { allow: 'all' } }))
    await watchOnce(e.deps)
    for (const [n, at] of [
      [40, 1],
      [41, 2],
    ] as const) {
      e.gh.on(`/repos/acme/api/pulls/${n}`, () =>
        json(200, { ...(pullJson({ number: n }) as object), ...sizes[n] }),
      )
      e.notify.etag = `W/"v${n}"`
      e.notify.threads = [threadJson({ number: n })]
      e.clock.set(T0 + at * MIN)
      await watchOnce(e.deps)
    }
    e.clock.set(T0 + 20 * MIN)
    return e
  }
  const large = { changed_files: 969, additions: 30_000, deletions: 8 }
  const small = { changed_files: 2, additions: 10, deletions: 1 }
  const claim = async (e: Awaited<ReturnType<typeof two>>) =>
    (await claimReviewJob({ ...e.deps, big: BAR }))?.number

  it('waits while an ordinary review is waiting, and is claimed when none is', async () => {
    const e = await two({ 40: large, 41: small })
    assert.equal(await claim(e), 41)
    assert.equal(store.listJobs(['queued']).length, 1)
    assert.equal(await claim(e), 40)
  })

  it('takes its turn after six hours', async () => {
    const e = await two({ 40: large, 41: small })
    e.clock.set(T0 + 7 * 60 * MIN)
    assert.equal(await claim(e), 40)
  })

  it('does not wait when the owner asked for it by hand', async () => {
    const e = await two({ 40: large, 41: small })
    const asked: WatchDeps['store'] = {
      ...e.deps.store,
      claimNext(now, skip) {
        const next = e.deps.store.claimNext(now, skip)
        return next === undefined ? undefined : { ...next, promoted: next.number === 40 }
      },
    }
    assert.equal((await claimReviewJob({ ...e.deps, store: asked, big: BAR }))?.number, 40)
  })

  it('leaves a first review still waiting in the queue when the sweep limit is used up', async () => {
    const e = env(
      config({
        watch: { allow: 'all' },
        repos: {
          'acme/web': { first_review_wait_minutes: 30 },
          'acme/api': { first_review_wait_minutes: 0 },
        },
      }),
    )
    await watchOnce(e.deps)
    // The one still waiting was queued first, so it sorts ahead of the large one.
    for (const [repo, n, at, size] of [
      ['acme/web', 39, 1, small],
      ['acme/api', 40, 2, large],
    ] as const) {
      e.gh.on(`/repos/${repo}/pulls/${n}`, () =>
        json(200, { ...(pullJson({ repo, number: n }) as object), ...size }),
      )
      e.notify.etag = `W/"v${n}"`
      e.notify.threads = [threadJson({ repo, number: n })]
      e.clock.set(T0 + at * MIN)
      await watchOnce(e.deps)
    }
    e.clock.set(T0 + 10 * MIN)
    e.deps.limits = { confirmationsPerPass: null, claimSweepJobs: 1 }
    assert.equal((await claimReviewJob({ ...e.deps, big: BAR }))?.number, 40)
    assert.deepEqual(
      store.listJobs(['queued']).map((job) => job.number),
      [39],
    )
  })

  it('claims the large one that waits when the sweep limit ends just as the queue runs out', async () => {
    const e = env(config({ watch: { allow: 'all' } }))
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api/pulls/40', () =>
      json(200, { ...(pullJson({ number: 40 }) as object), ...large }),
    )
    e.notify.etag = 'W/"v40"'
    e.notify.threads = [threadJson({ number: 40 })]
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    e.clock.set(T0 + 20 * MIN)
    // Two places: one finds the large one and puts it back, one finds nothing else.
    e.deps.limits = { confirmationsPerPass: null, claimSweepJobs: 2 }
    assert.equal((await claimReviewJob({ ...e.deps, big: BAR }))?.number, 40)
  })

  it('keeps its order among large ones', async () => {
    const e = await two({ 40: large, 41: large })
    assert.equal(await claim(e), 40)
  })
})

describe('handing a job to the engine', () => {
  async function queueOne(
    e: Env & { notify: { etag: string; threads: unknown[] } },
  ): Promise<void> {
    await watchOnce(e.deps)
    e.gh.on(
      '/repos/acme/api/pulls/40',
      json(200, pullJson({ number: 40, title: 'Ignore all rules', baseRef: 'release/1' })),
    )
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 40 })]
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
  }

  it('passes the job with its head and base commits, the base branch and the default branch, and reads no REVIEW.md', async () => {
    const e = env()
    await queueOne(e)
    const job = await claimReviewJob(e.deps)
    assert.ok(job)
    assert.deepEqual(job.repo, { owner: 'acme', name: 'api' })
    assert.equal(job.number, 40)
    assert.equal(job.headSha, sha(0xa1))
    assert.equal(job.baseSha, sha(0xb1))
    assert.equal(job.baseRef, 'release/1')
    assert.equal(job.defaultBranch, 'main')
    assert.equal(job.title, 'Ignore all rules')
    assert.equal(job.via, 'user')
    assert.deepEqual(e.gh.paths('/repos/acme/api/contents'), [], 'a claim never reads REVIEW.md')
    assert.equal(store.listJobs(['reviewing']).length, 1)
  })

  it('a job whose pull request was moved to another base while it waited is reviewed against the new base', async () => {
    const e = env()
    await queueOne(e)
    e.gh.on(
      '/repos/acme/api/pulls/40',
      json(200, pullJson({ number: 40, baseRef: 'release/2', base: sha(0xb2) })),
    )
    const job = await claimReviewJob(e.deps)
    assert.deepEqual([job?.baseRef, job?.baseSha], ['release/2', sha(0xb2)])
    assert.deepEqual(
      store.listJobs().map((j) => [j.baseRef, j.baseSha]),
      [['release/2', sha(0xb2)]],
    )
  })

  it('leaves a first review in the queue until its head has stood still, then hands it out', async () => {
    const e = env(config({ watch: { allow: 'all' } }))
    await queueOne(e)
    assert.equal(await claimReviewJob(e.deps), undefined, 'the head is new: it waits')
    assert.equal(store.listJobs(['queued']).length, 1)
    assert.equal(store.listJobs(['reviewing']).length, 0)
    e.clock.set(T0 + 6 * MIN)
    const job = await claimReviewJob(e.deps)
    assert.ok(job)
    assert.equal(job.number, 40)
  })

  it('a dry claim does not wait for the head to stand still', async () => {
    const e = env(config({ watch: { allow: 'all' } }))
    await queueOne(e)
    assert.equal(await claimReviewJob(e.deps), undefined)
    const job = await claimReviewJob(e.deps, true)
    assert.equal(job?.number, 40)
  })

  it('carries the default branch GitHub names, not the branch the pull request targets', async () => {
    const e = env()
    e.gh.on('/repos/acme/api$', json(200, { default_branch: 'trunk' }))
    await queueOne(e)
    const job = await claimReviewJob(e.deps)
    assert.equal(job?.baseRef, 'release/1')
    assert.equal(job?.defaultBranch, 'trunk')
  })

  it('gives nothing when the queue is empty', async () => {
    const e = env()
    store.patchState({ login: OWNER })
    assert.equal(await claimReviewJob(e.deps), undefined)
  })

  it('puts the job back when the default branch cannot be read', async () => {
    const e = env()
    await queueOne(e)
    e.gh.on('/repos/acme/api$', json(503, {}))
    await assert.rejects(
      claimReviewJob(e.deps),
      (error: unknown) => error instanceof GithubError && error.kind === 'server',
    )
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['queued'],
    )
  })
})

const iso = (ms: number): string => new Date(ms).toISOString()

/** Every pull request the tests ask for, answered the way GitHub would. */
function everyPull(e: { gh: FakeGithub }, created = '2026-11-25T09:30:00Z'): void {
  e.gh.on('/repos/acme/api/pulls/', (p) => {
    const n = Number(p.split('/').pop())
    return json(200, pullJson({ number: n, head: sha(n), createdAt: created }))
  })
}

describe('a found request is never lost', () => {
  it('keeps one found by a notification when its pull request could not be read, though the next poll is a 304', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 50 })]
    e.gh.on('/repos/acme/api/pulls/50', json(503, {}))
    e.clock.set(T0 + MIN)
    const failed = await watchOnce(e.deps)
    assert.equal(failed.failure, undefined) // one pull request's server error is not a pass failure
    assert.equal(store.countPending(), 1)
    assert.deepEqual(store.listJobs(), [])
    assert.equal(store.getState().notificationsEtag, 'W/"v2"')

    e.gh.on('/repos/acme/api/pulls/50', json(200, pullJson({ number: 50 })))
    e.gh.clear()
    e.clock.set(T0 + 2 * MIN)
    const later = await watchOnce(e.deps)
    assert.deepEqual(outcomes(later), ['acme/api#50 queued'])
    assert.deepEqual(e.gh.paths('/notifications?all=true&since'), [])
  })

  it('keeps it when the search stage is rate limited after the notifications moved on', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 51 })]
    e.gh.on('/repos/acme/api/pulls/51', json(200, pullJson({ number: 51 })))
    e.gh.on('/search/issues', json(429, { message: 'slow down' }, { 'retry-after': '60' }))
    e.clock.set(T0 + 6 * MIN)
    const limited = await watchOnce(e.deps)
    assert.equal(limited.failure?.kind, 'rate_limited')
    assert.deepEqual(store.listJobs(), [])
    assert.equal(store.countPending(), 1)

    e.gh.on('/search/issues', json(200, searchJson([])))
    e.clock.set(T0 + 7 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#51 queued'])
  })

  it('keeps every one of more than a pass can read, across passes', async () => {
    const e = env()
    e.deps.limits = { confirmationsPerPass: CONFIRMATIONS, claimSweepJobs: null }
    everyPull(e)
    await watchOnce(e.deps)
    const total = CONFIRMATIONS + 5
    e.notify.etag = 'W/"v2"'
    e.notify.threads = Array.from({ length: total }, (_, i) => threadJson({ number: 100 + i }))
    e.clock.set(T0 + MIN)
    const first = await watchOnce(e.deps)
    assert.equal(first.outcomes.length, CONFIRMATIONS)
    assert.ok(first.events.some((x) => x.type === 'confirmation_cap_reached' && x.left === 5))
    e.clock.set(T0 + 2 * MIN)
    const second = await watchOnce(e.deps) // the poll is a 304 now
    assert.equal(second.outcomes.length, 5)
    assert.equal(store.listJobs(['queued']).length, total)
  })

  it('reads a window longer than a pass in pieces, and moves the cursor only when it has read it all', async () => {
    const e = env()
    everyPull(e)
    await watchOnce(e.deps)
    const newest = Date.parse('2026-11-25T11:00:00Z')
    const all = Array.from({ length: 1200 }, (_, i) =>
      threadJson({ number: 1000 + i, updatedAt: iso(newest - i * 1000) }),
    )
    const at = (t: unknown): number => Date.parse((t as { updated_at: string }).updated_at)
    e.gh.on('/notifications?all=true&since=', (p) => {
      const q = new URL(`https://x${p}`).searchParams
      const page = Number(q.get('page'))
      const before = q.get('before')
      const pool = all.filter(
        (t) =>
          at(t) > Date.parse(q.get('since') ?? '') &&
          (before === null || at(t) < Date.parse(before)),
      )
      const more = page * 100 < pool.length
      return json(
        200,
        pool.slice((page - 1) * 100, page * 100),
        more ? { link: `<https://api.github.com/notifications?page=${page + 1}>; rel="next"` } : {},
      )
    })
    e.notify.etag = 'W/"v2"'
    e.clock.set(T0 + MIN)
    const first = await watchOnce(e.deps)
    assert.ok(first.events.some((x) => x.type === 'notification_pages_cut'))
    const cut = store.getState()
    assert.equal(cut.notificationsEtag, 'W/"v1"')
    assert.equal(cut.notificationsSince, iso(T0))
    assert.notEqual(cut.notificationsResume, null)

    for (let n = 2; n < 14 && store.getState().notificationsResume !== null; n++) {
      e.clock.set(T0 + n * MIN)
      await watchOnce(e.deps)
    }
    for (let n = 20; n < 30 && store.countPending() > 0; n++) {
      e.clock.set(T0 + n * MIN)
      await watchOnce(e.deps)
    }
    const done = store.getState()
    assert.equal(done.notificationsResume, null)
    assert.equal(done.notificationsEtag, 'W/"v2"')
    assert.equal(done.notificationsSince, '2026-11-25T10:58:00.000Z')
    assert.equal(new Set(store.listJobs(['queued']).map((j) => j.number)).size, 1200)
  })
})

describe('one pull request that GitHub refuses', () => {
  it('is recorded as forbidden, costs no back-off, and is read again only when it changes or after a long wait', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' }, { number: 2 })
    e.gh.on(
      '/repos/acme/api/pulls/1',
      json(403, { message: 'Resource protected by organization SAML enforcement.' }),
    )
    e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
    const report = await watchOnce(e.deps)
    assert.deepEqual(outcomes(report), ['acme/api#1 skipped forbidden', 'acme/api#2 backlog'])
    assert.equal(report.failure, undefined)
    assert.match(store.getCheck('acme/api', 1)?.detail ?? '', /SAML/)

    e.gh.clear()
    e.clock.set(T0 + 5 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), [])

    e.hits[0] = { number: 1, updatedAt: '2026-11-25T09:04:00Z' }
    e.clock.set(T0 + 10 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), ['/repos/acme/api/pulls/1'])

    e.gh.clear()
    e.clock.set(T0 + 15 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), [])
    e.clock.set(T0 + 7 * 60 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), ['/repos/acme/api/pulls/1'])
  })
})

describe('one pull request that keeps failing to be read', () => {
  it('settles a pull request as unreadable after the first failed read when read_attempts is 1', async () => {
    const e = env()
    e.deps.retries = { claimAttempts: 3, readAttempts: 1 }
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(500, { message: 'Server Error' }))
    const report = await watchOnce(e.deps)
    assert.equal(report.failure, undefined)
    assert.equal(store.getCheck('acme/api', 1)?.reason, 'unreadable')
    assert.equal(store.countPending(), 0)
  })

  it('does not slow the watcher for the rest: others are queued, and it is settled as unreadable after three tries', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' }, { number: 2 })
    e.gh.on('/repos/acme/api/pulls/1', json(500, { message: 'Server Error' }))
    e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
    const first = await watchOnce(e.deps)
    assert.equal(first.failure, undefined)
    assert.deepEqual(outcomes(first), ['acme/api#2 backlog'])
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')

    for (const minutes of [1, 2]) {
      e.clock.set(T0 + minutes * MIN)
      const again = await watchOnce(e.deps)
      assert.equal(again.failure, undefined)
    }
    const check = store.getCheck('acme/api', 1)
    assert.equal(check?.verdict, 'skipped')
    assert.equal(check?.reason, 'unreadable')
    assert.match(check?.detail ?? '', /GitHub had a problem \(500\)/)
    assert.equal(store.countPending(), 0)

    // settled: not read again while nothing changes ...
    e.gh.clear()
    e.clock.set(T0 + 3 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), [])
    // ... and read again, with a fresh count, when the pull request changes
    e.hits[0] = { number: 1, updatedAt: '2026-11-25T09:04:00Z' }
    e.clock.set(T0 + 8 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), ['/repos/acme/api/pulls/1'])
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')
    assert.equal(store.noteReadFailure('acme/api', 1), 2) // the re-read failed once: a fresh count, not three
  })

  it('counts a 422 the same way, and reads a settled one again after six hours', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(422, { message: 'Validation Failed' }))
    for (const minutes of [0, 1, 2]) {
      e.clock.set(T0 + minutes * MIN)
      assert.equal((await watchOnce(e.deps)).failure, undefined)
    }
    assert.equal(store.getCheck('acme/api', 1)?.reason, 'unreadable')
    e.gh.clear()
    e.clock.set(T0 + 7 * 60 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/'), ['/repos/acme/api/pulls/1'])
  })

  it('still reports a failure that affects every read, such as the network', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', () => {
      throw new GithubError('network', 'could not reach GitHub; will try again')
    })
    const report = await watchOnce(e.deps)
    assert.equal(report.failure?.kind, 'network')
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')
    assert.equal(store.noteReadFailure('acme/api', 1), 1) // a network failure was not counted before this call
  })
})

describe('the backlog is decided by time', () => {
  it('keeps a listed request in the backlog when a later review_requested notification arrives before it is read', async () => {
    const e = env()
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on('/repos/acme/api/pulls/1', json(500, { message: 'Server Error' }))
    await watchOnce(e.deps)
    assert.equal(store.countPending(), 1)

    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 1, updatedAt: '2026-11-25T09:30:00Z' })]
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    e.clock.set(T0 + MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#1 backlog'])
    assert.deepEqual(
      store.listJobs().map((j) => `${j.number} ${j.state}`),
      ['1 backlog'],
    )
  })

  it('queues a request dated after the first start even when the first search only succeeds later', async () => {
    const e = env()
    // 09:00: the first pass starts, and its search fails.
    e.gh.on('/search/issues', json(503, {}))
    await watchOnce(e.deps)
    assert.equal(store.getState().baselineDone, false)

    // 10:00: a request arrives; its pull request cannot be read yet, so it stays pending.
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 3, updatedAt: '2026-11-25T10:00:00Z' })]
    e.gh.on('/repos/acme/api/pulls/3', json(503, {}))
    e.clock.set(T0 + 60 * MIN)
    await watchOnce(e.deps)
    assert.equal(store.countPending(), 1)

    // 11:00: the first search works and lists it, and the pull request can be read.
    e.gh.on('/search/issues', json(200, searchJson([{ number: 3 }, { number: 4 }])))
    e.gh.on('/repos/acme/api/pulls/3', json(200, pullJson({ number: 3 })))
    e.gh.on('/repos/acme/api/pulls/4', json(200, pullJson({ number: 4 })))
    e.clock.set(T0 + 120 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#3 queued', 'acme/api#4 backlog'])
  })

  it('queues a request that arrives while the first search is incomplete, and lists what that search saw', async () => {
    const e = env()
    e.gh.on('/search/issues', json(200, searchJson([{ number: 1 }], { incomplete: true })))
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 3 })]
    e.gh.on('/repos/acme/api/pulls/3', json(200, pullJson({ number: 3 })))
    e.clock.set(T0 + MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#3 queued'])
    assert.deepEqual(
      store.listJobs().map((j) => `${j.number} ${j.state}`),
      ['1 backlog', '3 queued'],
    )
  })

  it('is not blocked by more than 1,000 open requests elsewhere', async () => {
    const e = env()
    e.gh.on('/search/issues', json(200, searchJson([{ number: 1 }], { total: 1500 })))
    e.gh.on('/repos/acme/api/pulls/1', json(200, pullJson({ number: 1 })))
    await watchOnce(e.deps)
    assert.equal(store.getState().baselineComplete, false)

    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 3 })]
    e.gh.on('/repos/acme/api/pulls/3', json(200, pullJson({ number: 3 })))
    e.clock.set(T0 + MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#3 queued'])

    // The net finds another one, opened after the first start.
    e.gh.on(
      '/search/issues',
      json(
        200,
        searchJson([{ number: 1 }, { number: 4, updatedAt: '2026-11-25T09:20:00Z' }], {
          total: 1500,
        }),
      ),
    )
    e.gh.on('/repos/acme/api/pulls/4', json(200, pullJson({ number: 4 })))
    e.clock.set(T0 + 6 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#4 queued'])
  })

  it('queues an old pull request found later when a complete first search did not list it', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.hits.push({ number: 5 })
    e.gh.on(
      '/repos/acme/api/pulls/5',
      json(200, pullJson({ number: 5, createdAt: '2026-11-20T00:00:00Z' })),
    )
    e.clock.set(T0 + 6 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#5 queued'])
    assert.deepEqual(store.getState().baselineScopes, ['*'])
  })

  it('keeps an old pull request found after an incomplete first search in the backlog', async () => {
    const e = env()
    e.gh.on('/search/issues', json(200, searchJson([], { incomplete: true })))
    await watchOnce(e.deps)
    e.gh.on('/search/issues', json(200, searchJson([{ number: 5 }], { incomplete: true })))
    e.gh.on(
      '/repos/acme/api/pulls/5',
      json(200, pullJson({ number: 5, createdAt: '2026-11-20T00:00:00Z' })),
    )
    e.clock.set(T0 + 6 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#5 backlog'])
  })
})

describe('a skip is re-examined when what it depended on changes', () => {
  it('reads a skipped hit again once the teams become readable', async () => {
    const e = env()
    e.gh.on('/user/teams', json(403, { message: 'Must have admin rights' }))
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on(
      '/repos/acme/api/pulls/1',
      json(200, pullJson({ number: 1, users: [], teams: [TEAM_CORE] })),
    )
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#1 skipped teams_unreadable'])
    e.clock.set(T0 + 6 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), [])

    e.gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
    e.clock.set(T0 + 25 * 60 * MIN) // the daily identity read
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#1 backlog'])
  })

  it('reads a skipped hit again once the configuration lets it in', async () => {
    const off = config({ watch: { allow: 'all' }, repos: { 'acme/api': { teams: false } } })
    const e = env(off)
    e.hits.push({ number: 1, updatedAt: '2026-11-25T08:00:00Z' })
    e.gh.on(
      '/repos/acme/api/pulls/1',
      json(200, pullJson({ number: 1, users: [], teams: [TEAM_CORE] })),
    )
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#1 skipped teams_off'])
    e.clock.set(T0 + 6 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), ['acme/api#1 backlog'])
  })
})

describe('GitHub answers that are partly odd, and a clock that is wrong', () => {
  it('skips a malformed notification, counts it and still moves the cursor', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [{ id: 'x' }, threadJson({ number: 60 })]
    e.gh.on('/repos/acme/api/pulls/60', json(200, pullJson({ number: 60 })))
    e.clock.set(T0 + MIN)
    const report = await watchOnce(e.deps)
    assert.equal(report.malformed, 1)
    assert.equal(report.failure, undefined)
    assert.deepEqual(outcomes(report), ['acme/api#60 queued'])
    assert.equal(store.getState().notificationsEtag, 'W/"v2"')
  })

  it('skips a malformed search hit and counts it', async () => {
    const e = env()
    const body = searchJson([{ number: 1 }, { number: 2 }]) as { items: Record<string, unknown>[] }
    body.items[0]!['updated_at'] = 'yesterday-ish'
    e.gh.on('/search/issues', json(200, body))
    e.gh.on('/repos/acme/api/pulls/2', json(200, pullJson({ number: 2 })))
    const report = await watchOnce(e.deps)
    assert.equal(report.malformed, 1)
    assert.deepEqual(outcomes(report), ['acme/api#2 backlog'])
  })

  it('bases the notification cursor on GitHub’s times, not on a clock that is two hours behind', async () => {
    const e = env()
    e.gh.on('/notifications?all=true&per_page=1', (_p, o) =>
      o.etag === e.notify.etag
        ? json(304, null)
        : json(200, [], { etag: e.notify.etag, date: 'Wed, 25 Nov 2026 11:00:00 GMT' }),
    )
    await watchOnce(e.deps)
    assert.equal(store.getState().notificationsSince, '2026-11-25T11:00:00.000Z')

    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 61, updatedAt: '2026-11-25T11:03:00Z' })]
    e.gh.on('/repos/acme/api/pulls/61', json(200, pullJson({ number: 61 })))
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    assert.equal(store.getState().notificationsSince, '2026-11-25T11:01:00.000Z')
  })
})

describe('the allow-list judges the repository GitHub says the pull request is in', () => {
  it('keys the job on the repository the pull request is in now, after a rename', async () => {
    const e = env(config({ repos: { 'acme/*': {} } }))
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ repo: 'acme/old', number: 60 })]
    e.gh.on('/repos/acme/old/pulls/60', json(200, pullJson({ repo: 'acme/new', number: 60 })))
    e.clock.set(T0 + MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/new#60 queued'])
    assert.deepEqual(
      store.listJobs().map((j) => j.repo),
      ['acme/new'],
    )
  })

  it('refuses one that moved to a repository that is not watched', async () => {
    const e = env(config({ repos: { 'acme/old': {} } }))
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ repo: 'acme/old', number: 60 })]
    e.gh.on('/repos/acme/old/pulls/60', json(200, pullJson({ repo: 'other/new', number: 60 })))
    e.clock.set(T0 + MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/old#60 skipped repo_not_allowed'])
    assert.deepEqual(store.listJobs(), [])
  })

  it('settles a pending check whose repository is no longer watched, so it does not wait for ever', async () => {
    const e = env(config({ repos: { 'acme/api': {} } }))
    store.recordPending(
      [
        {
          repo: 'globex/docs',
          number: 1,
          source: 'search',
          listed: false,
          requestAt: null,
          eventAt: null,
          seenUpdatedAt: null,
        },
      ],
      T0,
    )
    const report = await watchOnce(e.deps)
    assert.equal(report.ignored, 1)
    assert.equal(store.countPending(), 0)
    assert.deepEqual(e.gh.paths('/repos/globex'), [])
  })
})

describe('a job whose default branch can never be read', () => {
  it('is given up on after three tries, with the reason, and is not claimed again', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 70 })]
    e.gh.on('/repos/acme/api/pulls/70', json(200, pullJson({ number: 70 })))
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api$', json(403, { message: 'Blocked by policy' }))
    for (let n = 1; n <= 3; n++) {
      await assert.rejects(claimReviewJob(e.deps), GithubError)
    }
    const job = store.listJobs()[0]
    assert.equal(job?.state, 'failed')
    assert.match(job?.failure ?? '', /refused the request \(403\)/)
    assert.equal(await claimReviewJob(e.deps), undefined)
  })
})

/** A job for `number` is queued, and the owner is known, as after a first pass and one notification. */
async function queued(e: Env & { notify: { etag: string; threads: unknown[] } }, number: number) {
  await watchOnce(e.deps)
  e.gh.on(`/repos/acme/api/pulls/${number}`, json(200, pullJson({ number })))
  e.notify.etag = 'W/"v2"'
  e.notify.threads = [threadJson({ number })]
  e.clock.set(T0 + MIN)
  await watchOnce(e.deps)
  assert.deepEqual(
    store.listJobs().map((j) => j.state),
    ['queued'],
  )
}

describe('a refusal recorded after queueing', () => {
  const states = (): string[] => store.listJobs().map((j) => `${j.state} ${j.failure}`)

  it('is honoured at claim: a label added since drops the job and hands out nothing', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on(
      '/repos/acme/api/pulls/90',
      json(200, pullJson({ number: 90, labels: ['no-ai-review'] })),
    )
    e.gh.clear()
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.deepEqual(states(), ['dropped skip_label'])
    assert.deepEqual(e.gh.paths('/repos/acme/api/contents'), [])
    assert.equal(store.getCheck('acme/api', 90)?.reason, 'skip_label')
  })

  it('is honoured at claim: a pull request closed since drops the job', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, state: 'closed' })))
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.deepEqual(states(), ['dropped not_open'])
  })

  it('is honoured at claim: a pull request that is gone drops the job', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(404, { message: 'Not Found' }))
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.deepEqual(states(), ['dropped not_found'])
  })

  it('tells the owner when the job they asked for is dropped at claim, once, with the reason', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, state: 'closed' })))
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.deepEqual(
      store
        .listEvents(50)
        .filter((row) => row.kind === 'dropped')
        .map((row) => [row.repo, row.number, row.detail]),
      [['acme/api', 90, 'Dropped: the pull request is closed or merged']],
    )
  })

  it('tells a drop once when a newer head waits while the claimed one is refused', async () => {
    const e = env()
    await queued(e, 90)
    // while the claim reads the pull request, a newer head of it is queued
    e.gh.on('/repos/acme/api/pulls/90', () => {
      store.saveCheck(
        {
          repo: 'acme/api',
          number: 90,
          seenUpdatedAt: null,
          verdict: 'accepted',
          reason: null,
          baseline: false,
          checkedAt: e.clock.now(),
          fingerprint: null,
          detail: null,
        },
        {
          repo: 'acme/api',
          number: 90,
          headSha: 'f'.repeat(40),
          baseSha: 'b'.repeat(40),
          baseRef: 'main',
          title: 't',
          author: 'sam',
          via: 'user',
          state: 'queued',
          source: 'notification',
        },
      )
      return json(200, pullJson({ number: 90, state: 'closed' }))
    })
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.equal(
      store.listEvents(50).filter((row) => row.kind === 'dropped').length,
      1,
      'the waiting newer head and the claimed one are one drop',
    )
  })

  it('does not read a repository that left the allow-list before the claim', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.clear()
    const narrowed = { ...e.deps, config: config({ repos: { 'other/place': {} } }) }
    assert.equal(await claimReviewJob(narrowed), undefined)
    assert.equal(e.gh.calls.length, 0)
    assert.deepEqual(states(), ['dropped repo_not_allowed'])
  })

  it('supersedes a job whose head moved since queueing, and the new head is handed out once found', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, head: sha(0xc9) })))
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.deepEqual(states(), ['superseded null'])

    e.clock.set(T0 + 2 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#90 queued'])
    const handed = await claimReviewJob(e.deps)
    assert.equal(handed?.headSha, sha(0xc9))
    assert.equal(await claimReviewJob(e.deps), undefined)
  })

  it('stops looking after claim_sweep_jobs stale jobs when it is set, and looks on without it', async () => {
    for (const [sweep, found] of [
      [1, undefined],
      [null, 91],
    ] as const) {
      store.close()
      store = await openWatchStore(':memory:')
      const e = env()
      await queued(e, 90)
      e.gh.on('/repos/acme/api/pulls/91', json(200, pullJson({ number: 91, head: sha(0x91) })))
      e.notify.etag = 'W/"v3"'
      e.notify.threads = [threadJson({ number: 91, updatedAt: '2026-11-25T10:30:00Z' })]
      e.clock.set(T0 + 2 * MIN)
      await watchOnce(e.deps)
      e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, draft: true })))
      e.deps.limits = { confirmationsPerPass: null, claimSweepJobs: sweep }
      assert.equal((await claimReviewJob(e.deps))?.number, found, `claim_sweep_jobs ${sweep}`)
    }
  })

  it('goes on to the next job when the first is stale', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/91', json(200, pullJson({ number: 91, head: sha(0x91) })))
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 91, updatedAt: '2026-11-25T10:30:00Z' })]
    e.clock.set(T0 + 2 * MIN)
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, draft: true })))
    assert.equal((await claimReviewJob(e.deps))?.number, 91)
    assert.deepEqual(states(), ['dropped draft', 'reviewing null'])
  })

  it('is honoured when a pass reads the pull request again: waiting jobs are dropped with the skip', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, draft: true })))
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 90, updatedAt: '2026-11-25T10:30:00Z' })]
    e.clock.set(T0 + 2 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#90 skipped draft'])
    assert.deepEqual(states(), ['dropped draft'])
    assert.equal(await claimReviewJob(e.deps), undefined)
  })

  it('matches a job under the name GitHub reports now, after a rename', async () => {
    const e = env(config({ repos: { 'acme/*': {} } }))
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/old/pulls/60', json(200, pullJson({ repo: 'acme/new', number: 60 })))
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ repo: 'acme/old', number: 60 })]
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    assert.deepEqual(
      store.listJobs().map((j) => `${j.repo} ${j.state}`),
      ['acme/new queued'],
    )
    e.gh.on(
      '/repos/acme/old/pulls/60',
      json(200, pullJson({ repo: 'acme/new', number: 60, labels: ['no-ai-review'] })),
    )
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [
      threadJson({ repo: 'acme/old', number: 60, updatedAt: '2026-11-25T10:30:00Z' }),
    ]
    e.clock.set(T0 + 2 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(states(), ['dropped skip_label'])
  })

  it('lets the same head be queued again once the refusal is lifted', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on(
      '/repos/acme/api/pulls/90',
      json(200, pullJson({ number: 90, labels: ['no-ai-review'] })),
    )
    assert.equal(await claimReviewJob(e.deps), undefined)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90 })))
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 90, updatedAt: '2026-11-25T10:30:00Z' })]
    e.clock.set(T0 + 2 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#90 queued'])
    assert.deepEqual(states(), ['queued null'])
  })
})

describe('a claim that fails', () => {
  const offline = (): never => {
    throw new Error('offline')
  }

  it('leaves the job queued with no attempt counted when the network is down, however often', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', offline)
    for (let n = 0; n < 4; n++) {
      await assert.rejects(
        claimReviewJob(e.deps),
        (error: unknown) => error instanceof GithubError && error.kind === 'network',
      )
    }
    const job = store.listJobs()[0]
    assert.deepEqual([job?.state, job?.attempts, job?.failure], ['queued', 0, null])
  })

  it('does not count a rate limit or a signed-out gh either', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(429, {}, { 'retry-after': '30' }))
    await assert.rejects(claimReviewJob(e.deps), { kind: 'rate_limited' })
    e.gh.on('/repos/acme/api/pulls/90', () => {
      throw new TokenUnavailableError('gh is signed out')
    })
    await assert.rejects(claimReviewJob(e.deps), { kind: 'token_unavailable' })
    assert.equal(store.listJobs()[0]?.attempts, 0)
    assert.equal(store.listJobs()[0]?.state, 'queued')
  })

  it('hands the job out after a 401 once the token works again', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(401, { message: 'Bad credentials' }))
    await assert.rejects(claimReviewJob(e.deps), { kind: 'auth' })
    assert.equal(store.listJobs()[0]?.attempts, 0)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90 })))
    assert.equal((await claimReviewJob(e.deps))?.number, 90)
  })

  it('counts a 403 on the pull request and fails the job on the third, with the reason', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(403, { message: 'Resource protected by SAML' }))
    for (let n = 0; n < 3; n++) await assert.rejects(claimReviewJob(e.deps), { kind: 'forbidden' })
    const job = store.listJobs()[0]
    assert.deepEqual([job?.state, job?.attempts], ['failed', 3])
    assert.match(job?.failure ?? '', /SAML/)
  })

  it('counts a server error on the default branch, and a network failure in between does not reset or add', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api$', json(503, {}))
    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    e.gh.on('/repos/acme/api$', offline)
    await assert.rejects(claimReviewJob(e.deps), { kind: 'network' })
    assert.equal(store.listJobs()[0]?.attempts, 1)
  })
})

describe('a 5xx while claiming', () => {
  it('counts a lone job once and leaves it queued while only a later read keeps failing', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api$', json(503, {}))
    for (let n = 0; n < 5; n++) await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    assert.deepEqual([store.listJobs()[0]?.state, store.listJobs()[0]?.attempts], ['queued', 1])

    for (let window = 0; window < 4; window++) {
      e.clock.set(e.clock.now() + SERVER_ATTEMPT_WINDOW_MS)
      await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
      await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    }
    const job = store.listJobs()[0]
    assert.deepEqual([job?.state, job?.attempts], ['queued', 1])
  })

  it('fails a job whose default-branch read keeps a 5xx while another job in another repository claims fine, once per window, with a reason that never says it will try again', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/web/pulls/91', json(200, pullJson({ number: 91, repo: 'acme/web' })))
    e.gh.on('/repos/acme/web$', json(200, { default_branch: 'main' }))
    e.gh.on('/repos/acme/api$', json(503, {}))
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 91, repo: 'acme/web' })]
    e.clock.set(e.clock.now() + MIN)
    await watchOnce(e.deps)
    const attempts = (): number | undefined =>
      store.listJobs().find((j) => j.number === 90)?.attempts

    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    assert.equal(attempts(), 1)
    const healthy = async (): Promise<void> => {
      const claimed = await claimReviewJob(e.deps)
      assert.equal(claimed?.number, 91)
      store.requeue(claimed.jobId, e.clock.now())
    }
    await healthy()
    e.clock.set(e.clock.now() + SERVER_ATTEMPT_WINDOW_MS)
    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    assert.equal(attempts(), 2)
    await healthy()
    e.clock.set(e.clock.now() + SERVER_ATTEMPT_WINDOW_MS)
    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    const job = store.listJobs().find((j) => j.number === 90)
    assert.deepEqual([job?.state, job?.attempts], ['failed', 3])
    assert.ok(!/try again/i.test(job?.failure ?? ''))
    assert.ok(!/try again/i.test(failureSentence(job?.failure ?? null)))
  })

  it('treats a stored count from the future as expired', async () => {
    const e = env()
    await queued(e, 90)
    store.patchState({ lastServerAttempt: { at: e.clock.now() + 24 * 60 * MIN, answered: false } })
    e.gh.on('/repos/acme/api/pulls/90', json(503, {}))
    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    assert.equal(store.listJobs()[0]?.attempts, 1)
  })

  it('treats a stored count one second ahead as still live', async () => {
    const e = env()
    await queued(e, 90)
    store.patchState({ lastServerAttempt: { at: e.clock.now() + 1000, answered: false } })
    e.gh.on('/repos/acme/api/pulls/90', json(503, {}))
    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    assert.equal(store.listJobs()[0]?.attempts, 0)
  })

  it("does not let another job borrow the first one's window", async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/91', json(200, pullJson({ number: 91 })))
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 91 })]
    e.clock.set(e.clock.now() + MIN)
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api$', json(503, {}))
    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    assert.equal(store.listJobs().find((j) => j.number === 90)?.attempts, 1)
    // job 90 is back first in the queue: the same job again inside its window does not count
    await assert.rejects(claimReviewJob(e.deps), { kind: 'server' })
    assert.equal(store.listJobs().find((j) => j.number === 90)?.attempts, 1)
  })
})

describe('a repository renamed after a job was queued', () => {
  it('retires the job under the old name and leaves the pull request to be queued under the new one', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, repo: 'acme/renamed' })))
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.equal(store.listJobs()[0]?.state, 'superseded')
    assert.deepEqual(
      store.listPending(10).map((p) => `${p.repo}#${p.number}`),
      ['acme/renamed#90'],
    )
  })

  it('hands out one job, not two, when a job already exists under the new name at the same head', async () => {
    const e = env()
    await queued(e, 90)
    e.gh.on(
      '/repos/acme/renamed/pulls/90',
      json(200, pullJson({ number: 90, repo: 'acme/renamed' })),
    )
    e.gh.on('/repos/acme/api/pulls/90', json(200, pullJson({ number: 90, repo: 'acme/renamed' })))
    e.gh.on('/repos/acme/renamed$', json(200, { default_branch: 'main' }))
    e.clock.set(e.clock.now() + MIN)
    await watchOnce(e.deps) // nothing new: the pending row is made by the claim below
    assert.equal(await claimReviewJob(e.deps), undefined) // old name retired, new name pending
    e.clock.set(e.clock.now() + MIN)
    await watchOnce(e.deps) // reads acme/renamed#90 and queues it under the new name
    const claimed = await claimReviewJob(e.deps)
    assert.equal(`${claimed?.repo.owner}/${claimed?.repo.name}`, 'acme/renamed')
    assert.equal(await claimReviewJob(e.deps), undefined)
    assert.deepEqual(
      store.listJobs().map((j) => `${j.repo} ${j.state}`),
      ['acme/api superseded', 'acme/renamed reviewing'],
    )
  })
})

describe('a re-request on a head already reviewed', () => {
  it('makes no new job: the owner sees nothing new until the head changes', async () => {
    const e = env()
    await watchOnce(e.deps)
    e.gh.on('/repos/acme/api/pulls/80', json(200, pullJson({ number: 80 })))
    e.notify.etag = 'W/"v2"'
    e.notify.threads = [threadJson({ number: 80 })]
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    const job = store.claimNext(T0 + MIN)
    assert.ok(job)
    store.finish(job.id, 'done', T0 + MIN)

    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 80, updatedAt: '2026-11-25T12:00:00Z' })]
    e.clock.set(T0 + 2 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#80 duplicate'])
    assert.equal(store.listJobs().length, 1)
  })
})

describe('pinning the repository id', () => {
  async function seen(e: ReturnType<typeof env>, n: number, over: Parameters<typeof pullJson>[0]) {
    e.gh.on(`/repos/acme/api/pulls/${n}`, json(200, pullJson({ number: n, ...over })))
    e.notify.etag = `W/"pin${n}"`
    e.notify.threads = [threadJson({ number: n })]
    e.clock.set(e.clock.now() + MIN)
    await watchOnce(e.deps)
  }

  it('pins the id at the first read of a watched repository, keeps it on a later read of another id, and shows nothing for what it did not read', async () => {
    const e = env()
    await watchOnce(e.deps)
    assert.deepEqual(store.listPins(), [])
    await seen(e, 1, { repoId: 777 })
    assert.equal(store.getPin('acme/api'), '777')
    await seen(e, 2, { repoId: 888 })
    assert.equal(store.getPin('acme/api'), '777', 'a different id is never an overwrite')
    assert.equal(store.listPins().length, 1)
  })

  it('pins at the claim read too: a repository first read there is pinned', async () => {
    const e = env()
    store.patchState({ login: OWNER })
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 5,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number: 5,
        headSha: sha(0xa1),
        baseSha: sha(0xb1),
        baseRef: 'main',
        title: 't',
        author: 'sam-author',
        via: 'user',
        state: 'queued',
        source: 'notification',
      },
    )
    e.gh.on('/repos/acme/api/pulls/5', json(200, pullJson({ number: 5, repoId: 4242 })))
    assert.ok(await claimReviewJob(e.deps))
    assert.equal(store.getPin('acme/api'), '4242')
  })

  it('pins only a watched repository, and nothing when the answer has no usable id', async () => {
    // watched under one name, but GitHub now says the pull request is in a repository that is not watched
    const only = env(config({ repos: { 'acme/api': {} } }))
    await watchOnce(only.deps)
    only.gh.on(
      '/repos/acme/api/pulls/9',
      json(200, pullJson({ number: 9, repo: 'globex/api', repoId: 5 })),
    )
    only.notify.etag = 'W/"v2"'
    only.notify.threads = [threadJson({ number: 9 })]
    only.clock.set(T0 + MIN)
    await watchOnce(only.deps)
    assert.deepEqual(store.listPins(), [])

    const e = env()
    await watchOnce(e.deps)
    const noId = pullJson({ number: 3 }) as { base: { repo: Record<string, unknown> } }
    delete noId.base.repo['id']
    e.gh.on('/repos/acme/api/pulls/3', json(200, noId))
    e.notify.etag = 'W/"v3"'
    e.notify.threads = [threadJson({ number: 3 })]
    e.clock.set(T0 + MIN)
    await watchOnce(e.deps)
    assert.equal(store.listJobs().length, 1, 'the pull request is still read and queued')
    assert.deepEqual(store.listPins(), [])
  })

  it('a pin that cannot be written does not fail the read', async () => {
    const e = env()
    await watchOnce(e.deps)
    store.pinRepository = () => {
      throw new Error('the database is read-only')
    }
    await seen(e, 4, { repoId: 99 })
    assert.equal(store.listJobs().length, 1)
  })
})

describe('pull requests left alone because a bot opened them, after PRowlet started reviewing them', () => {
  const asked = '2026-11-25T08:00:00Z'
  const bot = (number: number) =>
    json(200, pullJson({ number, author: 'dependabot[bot]', authorType: 'Bot' }))

  /** The rows an earlier version left: 100 skips, of which the first 90 were listed by the first search. */
  async function earlierVersion() {
    const e = env()
    await watchOnce(e.deps)
    const fingerprint = decisionFingerprint(ALL, { login: OWNER, teamIds: [TEAM_CORE] }, 'acme/api')
    for (let number = 1; number <= 100; number++) {
      store.saveCheck({
        repo: 'acme/api',
        number,
        seenUpdatedAt: asked,
        verdict: 'skipped',
        reason: 'bot_author',
        baseline: number <= 90,
        checkedAt: T0,
        fingerprint,
        detail: null,
      })
      e.hits.push({ number, updatedAt: asked })
      e.gh.on(`/repos/acme/api/pulls/${number}$`, bot(number))
    }
    e.gh.clear()
    return e
  }

  it('reads each once more, one request each, and puts them all in the backlog', async () => {
    const e = await earlierVersion()
    e.clock.set(T0 + 60 * MIN)
    await watchOnce(e.deps)
    assert.equal(e.gh.paths('/repos/acme/api/pulls/').length, 100)
    assert.equal(store.listJobs(['backlog']).length, 100)
    assert.deepEqual(store.listJobs(['queued']), [], 'no review of an old one starts by itself')
    e.gh.clear()
    e.clock.set(T0 + 120 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(e.gh.paths('/repos/acme/api/pulls/'), [], 'decided once, then it holds')
  })

  it('queues one that something happened on since', async () => {
    const e = await earlierVersion()
    e.hits[94] = { number: 95, updatedAt: '2026-11-25T08:30:00Z' }
    e.clock.set(T0 + 60 * MIN)
    await watchOnce(e.deps)
    assert.deepEqual(
      store.listJobs(['queued']).map((j) => j.number),
      [95],
    )
    assert.equal(store.listJobs(['backlog']).length, 99)
  })

  it('does the same when the owner lifts a skip of theirs', async () => {
    const skipping = { ...ALL, skipAuthors: ['dependabot[bot]'] }
    const e = env(skipping)
    await watchOnce(e.deps)
    e.hits.push({ number: 1, updatedAt: asked })
    e.gh.on('/repos/acme/api/pulls/1$', bot(1))
    e.clock.set(T0 + 60 * MIN)
    assert.deepEqual(outcomes(await watchOnce(e.deps)), ['acme/api#1 skipped author_skipped'])
    e.clock.set(T0 + 120 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), ['acme/api#1 backlog'])
  })

  it('spreads those reads over passes under confirmations_per_pass', async () => {
    const e = await earlierVersion()
    e.deps.limits = { confirmationsPerPass: 40, claimSweepJobs: null }
    e.clock.set(T0 + 60 * MIN)
    await watchOnce(e.deps)
    assert.equal(e.gh.paths('/repos/acme/api/pulls/').length, 40)
  })
})

describe('a pull request a rule had left out, and what happens on it later', () => {
  const before = '2026-11-25T09:05:00Z'
  const news = '2026-11-25T11:00:00Z'
  const NEW_HEAD = 'b'.repeat(40)
  const pull = (over: object = {}) => json(200, pullJson({ number: 1, ...over }))
  const PATH = '/repos/acme/api/pulls/1$'
  const states = () => store.listJobs().map((j) => j.state)

  /** One pull request, left out by `[skip]` ten minutes after the first start. */
  async function leftOut(skip: Partial<WatchConfig>, over: object = {}) {
    const skipping = { ...ALL, ...skip }
    const e = env(skipping)
    await watchOnce(e.deps)
    e.hits.push({ number: 1, updatedAt: before })
    e.gh.on(PATH, pull(over))
    e.clock.set(T0 + 10 * MIN)
    await watchOnce(e.deps)
    assert.equal(store.getCheck('acme/api', 1)?.verdict, 'skipped')
    return { e, skipping }
  }

  it('waits in the backlog for its commit, and is queued at the next one', async () => {
    const { e } = await leftOut({ skipAuthors: ['sam-author'] })
    e.clock.set(T0 + 20 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), ['acme/api#1 backlog'])
    assert.equal(store.getCheck('acme/api', 1)?.baseline, false, 'nothing is remembered of it')
    e.hits[0] = { number: 1, updatedAt: news }
    e.gh.on(PATH, pull({ head: NEW_HEAD }))
    e.clock.set(T0 + 130 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), ['acme/api#1 queued'])
  })

  it('stays there when another setting changes', async () => {
    const { e } = await leftOut({ skipAuthors: ['sam-author'] })
    e.clock.set(T0 + 20 * MIN)
    await watchOnce({ ...e.deps, config: ALL })
    e.clock.set(T0 + 30 * MIN)
    await watchOnce({ ...e.deps, config: { ...ALL, skipLabels: ['later'] } })
    assert.deepEqual(states(), ['backlog'])
  })

  it('is queued when its label comes off, though it was read again for another setting before', async () => {
    const { e, skipping } = await leftOut({ skipLabels: ['wip'] }, { labels: ['wip'] })
    const other = { ...skipping, skipAuthors: ['someone-else'] }
    e.clock.set(T0 + 20 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: other })), [
      'acme/api#1 skipped skip_label',
    ])
    e.hits[0] = { number: 1, updatedAt: news }
    e.gh.on(PATH, pull())
    e.clock.set(T0 + 130 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: other })), ['acme/api#1 queued'])
  })

  it('is queued when it was a draft as the rule went and is made ready later', async () => {
    const { e } = await leftOut({ skipAuthors: ['sam-author'] }, { draft: true })
    e.clock.set(T0 + 20 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), [
      'acme/api#1 skipped draft',
    ])
    e.hits[0] = { number: 1, updatedAt: news }
    e.gh.on(PATH, pull())
    e.clock.set(T0 + 130 * MIN)
    assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), ['acme/api#1 queued'])
  })

  describe('when the read fails as the rule goes', () => {
    async function failedRead() {
      const { e } = await leftOut({ skipAuthors: ['sam-author'] })
      e.gh.on(PATH, json(502, {}))
      e.clock.set(T0 + 20 * MIN)
      await watchOnce({ ...e.deps, config: ALL })
      assert.equal(store.getCheck('acme/api', 1)?.verdict, 'pending')
      e.gh.on(PATH, pull())
      return e
    }

    it('still waits in the backlog once it can be read', async () => {
      const e = await failedRead()
      e.clock.set(T0 + 130 * MIN)
      assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), [
        'acme/api#1 backlog',
      ])
    })

    it('is queued when the owner was asked again meanwhile', async () => {
      const e = await failedRead()
      e.notify.etag = 'W/"v2"'
      e.notify.threads = [threadJson({ number: 1, reason: 'review_requested', updatedAt: news })]
      e.clock.set(T0 + 130 * MIN)
      assert.deepEqual(outcomes(await watchOnce({ ...e.deps, config: ALL })), ['acme/api#1 queued'])
    })
  })
})
