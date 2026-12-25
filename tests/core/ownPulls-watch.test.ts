// Finding the owner's own open pull requests: the second search, and what of it may queue itself.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { gate } from '../../src/core/gate.js'
import { DEFAULT_RETRIES } from '../../src/core/giveUp.js'
import { OWN_PULLS_QUERY, SEARCH_MAX_PAGES } from '../../src/core/github-api.js'
import { parsePull } from '../../src/core/github-parse.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { decisionFingerprint } from '../../src/core/recheck.js'
import { watchOnce } from '../../src/core/watcher.js'
import type { PassReport, WatchDeps } from '../../src/core/watcher.js'
import { parseWatchConfig } from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import type { Viewer } from '../../src/core/watch-types.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'
import {
  OWNER,
  TEAM_CORE,
  pullJson,
  searchJson,
  sha,
  teamsJson,
  threadJson,
  viewerJson,
} from '../fixtures/github.js'
import type { PullOptions } from '../fixtures/github.js'

const T0 = Date.parse('2026-11-25T09:00:00Z')
const MIN = 60_000
const at = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString()
/** Opened an hour before the first pass. */
const OLD = at(-60)

function config(raw: unknown): WatchConfig {
  const parsed = parseWatchConfig(raw)
  assert.ok(parsed.ok, 'the test configuration is valid')
  return parsed.config
}
const listing = (own: string | undefined, repos: Record<string, object> = { 'acme/api': {} }) =>
  config({ watch: own === undefined ? {} : { own_pull_requests: own }, repos })
const ON = listing('private')
const OFF = listing('off')

type Hit = { repo?: string; number: number; updatedAt?: string }

/** A GitHub with the two searches scripted apart, and the pull requests read by name and number. */
function world() {
  const gh = new FakeGithub()
  const asked: Hit[] = []
  const own: Hit[] = []
  const threads: unknown[] = []
  const clock = fixedClock(T0)
  const notify = { etag: 'W/"v1"' }
  gh.on('/user', json(200, viewerJson()))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on('/notifications?all=true&per_page=1', (_p, o) =>
    o.etag === notify.etag
      ? json(304, null, { 'x-poll-interval': '60' })
      : json(200, [], { etag: notify.etag, 'x-poll-interval': '60' }),
  )
  gh.on('/notifications?all=true&since=', () => json(200, threads))
  gh.on('/search/issues', (path) =>
    json(200, searchJson(decodeURIComponent(path).includes('author:@me') ? own : asked)),
  )
  const pull = (o: PullOptions & { number: number }): void => {
    const repo = o.repo ?? 'acme/api'
    gh.on(`/repos/${repo}/pulls/${o.number}$`, json(200, pullJson(o)))
  }
  /** An open pull request of the owner's: nobody is asked, and the author search lists it. */
  const mine = (o: PullOptions & { number: number }, updatedAt?: string): void => {
    pull({ author: OWNER, users: [], createdAt: OLD, ...o })
    const hit = {
      repo: o.repo ?? 'acme/api',
      number: o.number,
      ...(updatedAt ? { updatedAt } : {}),
    }
    const i = own.findIndex((h) => h.repo === hit.repo && h.number === hit.number)
    if (i === -1) own.push(hit)
    else own[i] = hit
  }
  return { gh, asked, own, threads, clock, notify, pull, mine }
}
type World = ReturnType<typeof world>

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

/** One pass at `minutes` after the start, under `cfg`: a new config is what a restart reads. */
async function pass(w: World, cfg: WatchConfig, minutes: number): Promise<PassReport> {
  w.clock.set(T0 + minutes * MIN)
  const deps: WatchDeps = {
    http: w.gh,
    store,
    clock: w.clock,
    config: cfg,
    retries: DEFAULT_RETRIES,
    limits: NO_LIMITS,
    account: OWNER,
    forgetToken: () => {},
  }
  return watchOnce(deps)
}

const ownSearches = (w: World): string[] =>
  w.gh.paths('/search/issues').filter((p) => decodeURIComponent(p).includes('author:@me'))
const jobs = (): string[] =>
  store
    .listJobs()
    .map((j) => `${j.repo}#${j.number} ${j.state}`)
    .sort()

describe('without own_pull_requests', () => {
  const scenario = async (cfg: WatchConfig): Promise<{ requests: unknown; queue: string[] }> => {
    const w = world()
    w.pull({ number: 1 })
    w.pull({ number: 2, author: OWNER, users: [], teams: [TEAM_CORE], createdAt: OLD })
    w.mine({ number: 3 })
    w.asked.push({ number: 1 }, { number: 2 })
    await pass(w, cfg, 0)
    w.notify.etag = 'W/"v2"'
    w.threads.push(threadJson({ number: 2, reason: 'comment', updatedAt: at(4) }))
    await pass(w, cfg, 6)
    await pass(w, cfg, 12)
    return { requests: w.gh.calls, queue: jobs() }
  }

  it('sends the requests of a watcher that has never heard of the key, absent or off', async () => {
    const absent = await scenario(listing(undefined))
    store.close()
    store = await openWatchStore(':memory:')
    const off = await scenario(OFF)
    assert.deepEqual(off, absent)
    const paths = (absent.requests as { path: string }[]).map((c) => c.path)
    const search =
      '/search/issues?q=is%3Apr%20is%3Aopen%20archived%3Afalse%20review-requested%3A%40me&per_page=100&page=1'
    assert.deepEqual(paths, [
      '/user',
      '/user/teams?per_page=100&page=1',
      '/notifications?all=true&per_page=1',
      search,
      '/repos/acme/api/pulls/1',
      '/repos/acme/api/pulls/2',
      '/notifications?all=true&per_page=1',
      `/notifications?all=true&since=${encodeURIComponent(at(0))}&per_page=100&page=1`,
      search,
      '/repos/acme/api/pulls/2',
      '/notifications?all=true&per_page=1',
      search,
    ])
    assert.deepEqual(absent.queue, ['acme/api#1 backlog'])
    assert.deepEqual(store.getState().ownSince, {})
    assert.equal(store.getState().lastOwnSearchAt, null)
  })

  it('leaves the decision fingerprint as it was, and changes it where the key is on', () => {
    const viewer: Viewer = { login: OWNER, teamIds: [] }
    const print = (cfg: WatchConfig): string => decisionFingerprint(cfg, viewer, 'acme/api')
    assert.equal(print(OFF), print(listing(undefined)))
    assert.notEqual(print(ON), print(OFF))
    assert.equal(print(ON), print(listing('post')))
  })
})

describe('the gate, by the setting', () => {
  const viewer: Viewer = { login: OWNER, teamIds: [] }
  const facts = (o: PullOptions = {}) => {
    return parsePull(pullJson({ author: OWNER, users: [], ...o }))
  }

  it('lets an own pull request through only where the key is on', () => {
    assert.deepEqual(gate(facts(), viewer, ON), { ok: true, via: 'user' })
    assert.deepEqual(gate(facts(), viewer, listing('post')), { ok: true, via: 'user' })
    assert.deepEqual(gate(facts(), viewer, OFF), { ok: false, reason: 'own_pull_request' })
  })

  it('holds a draft and a skip label, and ignores the bot and skip-author rules', () => {
    const skipping = config({
      watch: { own_pull_requests: 'private' },
      repos: { 'acme/api': {} },
      skip: { authors: [OWNER] },
    })
    assert.deepEqual(gate(facts({ authorType: 'Bot' }), viewer, skipping), {
      ok: true,
      via: 'user',
    })
    assert.deepEqual(gate(facts({ draft: true }), viewer, ON), { ok: false, reason: 'draft' })
    assert.deepEqual(gate(facts({ labels: ['no-ai-review'] }), viewer, ON), {
      ok: false,
      reason: 'skip_label',
    })
    assert.deepEqual(gate(facts({ state: 'closed' }), viewer, ON), {
      ok: false,
      reason: 'not_open',
    })
  })
})

describe('the search for your own pull requests', () => {
  it('runs only where a listed repository has the key on', async () => {
    for (const cfg of [
      OFF,
      listing('private', { 'acme/api': { own_pull_requests: 'off' } }),
      config({ watch: { own_pull_requests: 'private' } }),
    ]) {
      const w = world()
      await pass(w, cfg, 0)
      assert.deepEqual(ownSearches(w), [])
    }
    const w = world()
    await pass(w, listing(undefined, { 'acme/api': { own_pull_requests: 'post' } }), 0)
    assert.equal(ownSearches(w).length, 1)
    assert.equal(
      ownSearches(w)[0],
      `/search/issues?q=${encodeURIComponent(OWN_PULLS_QUERY)}&per_page=100&page=1`,
    )
  })

  it('runs at most once every five minutes, whatever the pass and the first search do', async () => {
    const w = world()
    const often = config({
      watch: { own_pull_requests: 'private', safety_net_search_minutes: 1 },
      repos: { 'acme/api': {} },
    })
    const counts: number[] = []
    for (const minute of [0, 1, 4, 5, 6, 10]) {
      await pass(w, often, minute)
      counts.push(ownSearches(w).length)
    }
    assert.deepEqual(counts, [1, 1, 1, 2, 2, 3])
  })

  it('reads no more pages than the first search does', async () => {
    const w = world()
    w.gh.on('/search/issues', (path) =>
      json(
        200,
        searchJson(
          decodeURIComponent(path).includes('author:@me')
            ? Array.from({ length: 100 }, (_, i) => ({ repo: 'globex/docs', number: i + 1 }))
            : [],
          decodeURIComponent(path).includes('author:@me') ? { total: 5000 } : {},
        ),
      ),
    )
    const report = await pass(w, ON, 0)
    assert.equal(ownSearches(w).length, SEARCH_MAX_PAGES)
    assert.equal(report.ignored, 0)
    assert.ok(report.events.some((e) => e.type === 'search_incomplete'))
  })

  it('does not slow or break the first search when it fails', async () => {
    const w = world()
    w.pull({ number: 1 })
    w.asked.push({ number: 1 })
    w.gh.on('/search/issues', (path) =>
      decodeURIComponent(path).includes('author:@me')
        ? json(502, {})
        : json(200, searchJson(w.asked)),
    )
    const report = await pass(w, ON, 0)
    assert.equal(report.failure, undefined)
    assert.ok(report.events.some((e) => e.type === 'own_search_failed'))
    assert.deepEqual(jobs(), ['acme/api#1 backlog'])
    await pass(w, ON, 1)
    assert.equal(ownSearches(w).length, 1, 'a failed search waits its five minutes too')
  })

  it('runs after the colleagues are decided, so a rate limit from it costs them nothing', async () => {
    const w = world()
    w.pull({ number: 1 })
    w.asked.push({ number: 1 })
    w.gh.on('/search/issues', (path) =>
      decodeURIComponent(path).includes('author:@me')
        ? json(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
        : json(200, searchJson(w.asked)),
    )
    const report = await pass(w, ON, 0)
    assert.equal(report.failure?.kind, 'rate_limited')
    assert.deepEqual(jobs(), ['acme/api#1 backlog'])
  })

  it('makes one entry of a pull request both searches find', async () => {
    const w = world()
    w.mine({ number: 2, teams: [TEAM_CORE], createdAt: at(30) })
    w.asked.push({ number: 2 })
    await pass(w, ON, 0)
    await pass(w, ON, 6)
    assert.equal(w.gh.paths('/repos/acme/api/pulls/2').length, 1)
    assert.equal(store.listJobs().length, 1)
  })
})

describe('what is already open when the key is switched on', () => {
  it('goes to the backlog, and only what is opened afterwards is queued', async () => {
    const w = world()
    w.mine({ number: 1 })
    // a minute past the switch-on by GitHub's clock: within what a slow clock here could hide
    w.mine({ number: 2, createdAt: at(1) })
    await pass(w, ON, 0)
    await pass(w, ON, 1)
    assert.deepEqual(jobs(), ['acme/api#1 backlog', 'acme/api#2 backlog'])
    w.mine({ number: 3, createdAt: at(20) })
    await pass(w, ON, 25)
    await pass(w, ON, 26)
    assert.deepEqual(jobs(), ['acme/api#1 backlog', 'acme/api#2 backlog', 'acme/api#3 queued'])
  })

  it('holds for a running PRowlet: a pull request it had skipped, and one a notification names first', async () => {
    const w = world()
    w.pull({ number: 2, author: OWNER, users: [], teams: [TEAM_CORE], createdAt: at(30) })
    w.asked.push({ number: 2 })
    await pass(w, OFF, 0)
    await pass(w, OFF, 60)
    assert.deepEqual(jobs(), [])
    w.mine({ number: 1, createdAt: at(40) })
    w.notify.etag = 'W/"v2"'
    w.threads.push(threadJson({ number: 1, reason: 'comment', updatedAt: at(99) }))
    await pass(w, ON, 100)
    await pass(w, ON, 101)
    assert.deepEqual(jobs(), ['acme/api#1 backlog', 'acme/api#2 backlog'])
  })

  it('reads an earlier own_pull_request skip again and lists it', async () => {
    const w = world()
    w.mine({ number: 1 })
    w.asked.push({ number: 1 })
    await pass(w, OFF, 0)
    assert.equal(store.getCheck('acme/api', 1)?.reason, 'own_pull_request')
    w.asked.length = 0
    await pass(w, ON, 10)
    await pass(w, ON, 11)
    assert.deepEqual(jobs(), ['acme/api#1 backlog'])
  })

  it('holds across a restart, and when the search failed until then', async () => {
    const w = world()
    let down = true
    w.gh.on('/search/issues', (path) => {
      const mineOnly = decodeURIComponent(path).includes('author:@me')
      return mineOnly && down ? json(502, {}) : json(200, searchJson(mineOnly ? w.own : []))
    })
    w.mine({ number: 1 })
    await pass(w, ON, 0)
    down = false
    w.mine({ number: 2, createdAt: at(10) })
    await pass(w, ON, 30)
    await pass(w, ON, 31)
    assert.deepEqual(jobs(), ['acme/api#1 backlog', 'acme/api#2 queued'])
  })

  it('holds for a repository added later, counted from when it was added', async () => {
    const w = world()
    w.mine({ number: 1 })
    await pass(w, ON, 0)
    await pass(w, ON, 1)
    const both = listing('private', { 'acme/api': {}, 'acme/web': {} })
    w.mine({ repo: 'acme/web', number: 5, createdAt: at(30) })
    w.gh.on(
      '/repos/acme/web/pulls/5$',
      json(
        200,
        pullJson({ repo: 'acme/web', number: 5, author: OWNER, users: [], createdAt: at(30) }),
      ),
    )
    await pass(w, both, 60)
    await pass(w, both, 61)
    assert.deepEqual(jobs(), ['acme/api#1 backlog', 'acme/web#5 backlog'])
  })

  it('starts over when the key went off and on again', async () => {
    const w = world()
    w.mine({ number: 1 })
    await pass(w, ON, 0)
    await pass(w, ON, 1)
    await pass(w, OFF, 10)
    assert.deepEqual(store.getState().ownSince, {})
    // opened while it was off, and a new head on the one listed before
    w.mine({ number: 2, createdAt: at(15) })
    w.mine({ number: 1, head: sha(0xc1) }, at(16))
    await pass(w, ON, 20)
    await pass(w, ON, 21)
    assert.deepEqual(
      store.listJobs(['queued']).map((j) => j.number),
      [],
    )
    assert.deepEqual(
      store
        .listJobs(['backlog'])
        .map((j) => j.number)
        .sort(),
      [1, 2],
    )
  })

  it('looks again at what it decided before the key went off', async () => {
    const w = world()
    w.mine({ number: 1, createdAt: at(10) })
    await pass(w, ON, 0)
    await pass(w, ON, 20)
    await pass(w, ON, 21)
    assert.equal(w.gh.paths('/repos/acme/api/pulls/1').length, 1)
    await pass(w, OFF, 25)
    await pass(w, ON, 30)
    await pass(w, ON, 31)
    assert.equal(w.gh.paths('/repos/acme/api/pulls/1').length, 2)
  })

  it('keeps one time per listed place, gone with the repository', async () => {
    const w = world()
    const two = listing('private', { 'acme/api': {}, 'globex/*': {} })
    await pass(w, two, 0)
    assert.deepEqual(store.getState().ownSince, { 'acme/api': T0, 'globex/*': T0 })
    await pass(w, ON, 7)
    assert.deepEqual(store.getState().ownSince, { 'acme/api': T0 })
    await pass(w, config({ watch: { own_pull_requests: 'private' } }), 8)
    assert.deepEqual(store.getState().ownSince, {}, 'also when nothing at all is watched')
    const all = config({ watch: { allow: 'all', own_pull_requests: 'private' } })
    await pass(w, all, 9)
    assert.deepEqual(store.getState().ownSince, { '*': T0 + 9 * MIN })
  })
})

describe('after the first review of your own pull request', () => {
  it('queues nothing for new commits by itself: the quiet period and its switch are not this path', async () => {
    const w = world()
    w.mine({ number: 1, createdAt: at(10) })
    await pass(w, ON, 0)
    await pass(w, ON, 30)
    await pass(w, ON, 31)
    const first = store.claimNext(T0 + 40 * MIN, [])
    assert.ok(first)
    // with its outcome, which the head-move pass follows
    store.finish(first.id, 'done', T0 + 40 * MIN, 0, false, undefined, {
      kind: 'needs_you',
      reviewId: null,
      postedHead: first.headSha,
      repositoryId: '5001',
    })
    w.mine({ number: 1, createdAt: at(10), head: sha(0xc1) }, at(45))
    await pass(w, ON, 50)
    await pass(w, ON, 51)
    assert.deepEqual(jobs(), ['acme/api#1 done'])
  })

  it('keeps a review you asked for by hand going through a push', async () => {
    const w = world()
    w.mine({ number: 1 })
    await pass(w, ON, 0)
    await pass(w, ON, 1)
    store.requestReview('acme/api', 1, T0 + 2 * MIN)
    w.mine({ number: 1, head: sha(0xc1) }, at(3))
    await pass(w, ON, 6)
    await pass(w, ON, 7)
    assert.deepEqual(
      store.listJobs(['queued']).map((j) => j.headSha),
      [sha(0xc1)],
    )
  })
})
