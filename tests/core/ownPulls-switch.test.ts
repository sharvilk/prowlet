// What follows a change of the settings or of the account: what was open while `own_pull_requests` was off for its
// repository never queues by itself, a review that left nothing to follow does not lose later commits, and nothing of a
// former account is taken for the owner's own.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { ownCountsFrom, ownTimes, parseWatchConfig } from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { OWNER } from '../fixtures/github.js'
import { MIN, config, ownRig } from '../ownRig.js'
import type { OwnRig, Pull } from '../ownRig.js'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

function from(raw: Record<string, unknown>): WatchConfig {
  const parsed = parseWatchConfig(raw)
  assert.ok(parsed.ok)
  return parsed.config
}

const queued = (): number[] => store.listJobs(['queued']).map((j) => j.number)
const listed = (): number[] => store.listJobs(['backlog']).map((j) => j.number)

/** Passes until the pull request is claimed. */
async function claimed(r: OwnRig): Promise<ReviewJob> {
  for (let i = 0; i < 8; i++) {
    await r.pass()
    const job = await r.claim()
    if (job !== undefined) return job
  }
  return assert.fail('nothing was claimed')
}

async function ownOpen(r: OwnRig, number = 1): Promise<Pull> {
  await r.pass()
  r.clock.set(r.clock.now() + 10 * MIN)
  return r.open(number, true)
}

const ON = { own_pull_requests: 'private' }
const OFF = { own_pull_requests: 'off' }

const WAYS: readonly [string, WatchConfig, WatchConfig][] = [
  [
    'its own entry turns the key on',
    config('private', { 'acme/*': {}, 'acme/api': OFF }),
    config('private', { 'acme/*': {}, 'acme/api': ON }),
  ],
  [
    'its own entry loses the key',
    config('private', { 'acme/*': {}, 'acme/api': OFF }),
    config('private', { 'acme/*': {}, 'acme/api': {} }),
  ],
  [
    'its own entry goes and the owner’s entry covers it',
    config('private', { 'acme/*': {}, 'acme/api': OFF }),
    config('private', { 'acme/*': {} }),
  ],
  [
    'its own entry goes and "all" covers it',
    from({ watch: { allow: 'all', ...ON }, repos: { 'acme/api': OFF } }),
    from({ watch: { allow: 'all', ...ON } }),
  ],
  [
    'the owner’s entry that had it off goes',
    from({ watch: { allow: 'all', ...ON }, repos: { 'acme/*': OFF } }),
    from({ watch: { allow: 'all', ...ON } }),
  ],
  [
    'an entry that took [watch]’s "off" goes and the owner’s entry has it on',
    config(undefined, { 'acme/*': ON, 'acme/api': {} }),
    config(undefined, { 'acme/*': ON }),
  ],
  [
    'an entry with the key is added above [watch]’s "off"',
    from({ watch: { allow: 'all' } }),
    from({ watch: { allow: 'all' }, repos: { 'acme/api': ON } }),
  ],
  [
    'the allow-list opens to everything',
    config('private', { 'acme/web': {} }),
    from({ watch: { allow: 'all', ...ON }, repos: { 'acme/web': {} } }),
  ],
  ['[watch] turns it on', config('off'), config('private')],
]

describe('what was open while the key was off for its repository', () => {
  for (const [name, before, after] of WAYS) {
    it(`waits for a click when ${name}`, async () => {
      const r = ownRig(() => store)
      r.state.watch = before
      await r.pass()
      r.clock.set(r.clock.now() + 60 * MIN)
      r.open(1, true)
      await r.pass()
      await r.pass()
      r.state.watch = after
      await r.pass()
      await r.pass()
      assert.deepEqual(queued(), [])
      // and one opened from now on queues
      r.clock.set(r.clock.now() + 10 * MIN)
      r.open(2, true)
      await r.pass()
      await r.pass()
      assert.deepEqual(queued(), [2])
    })
  }

  it('leaves the other repositories under the wider place as they were', () => {
    const before = config('private', { 'acme/*': {}, 'acme/api': OFF })
    const after = config('private', { 'acme/*': {} })
    const start = ownTimes({ since: {}, off: [], backOn: {} }, before, 1)
    const next = ownTimes(
      { since: start.ownSince, off: start.ownOff, backOn: start.ownBackOn },
      after,
      50,
    )
    assert.equal(ownCountsFrom(next, after, 'acme/api'), 50)
    assert.equal(ownCountsFrom(next, after, 'acme/web'), 1)
  })

  it('remembers at most 100 entries that were off, and counts every place from the oldest it lets go', () => {
    const off = Array.from({ length: 101 }, (_, i) => `acme/r${i}`)
    const backOn = Object.fromEntries(off.slice(1).map((name, i) => [name, 100 + i]))
    const next = ownTimes(
      { since: { '*': 1 }, off: [off[0] as string], backOn },
      from({ watch: { allow: 'all', ...ON } }),
      500,
    )
    assert.equal(Object.keys(next.ownBackOn).length, 100)
    assert.equal(next.ownSince['*'], 100)
  })
})

describe('new commits on an own pull request whose review left nothing to follow', () => {
  it('are read when it was closed, seen closed and reopened', async () => {
    const r = ownRig(() => store)
    const p = await ownOpen(r)
    r.finish(await claimed(r))
    p.closed = true
    await r.pass()
    p.closed = false
    await r.pass()
    r.push(p)
    assert.equal((await claimed(r)).headSha, p.head)
  })

  it('are read when the review finished without an outcome', async () => {
    const r = ownRig(() => store)
    const p = await ownOpen(r)
    const job = await claimed(r)
    store.finish(job.jobId, 'done', r.clock.now(), 1, false)
    r.push(p)
    assert.equal((await claimed(r)).headSha, p.head)
  })
})

describe('a review asked by hand with the key off', () => {
  it('goes on to the new head after a push', async () => {
    const r = ownRig(() => store)
    r.state.watch = config('off')
    const p = await ownOpen(r)
    // the command reads the pull request itself; a pass of a repository with the key off does not list it
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 1,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: r.clock.now(),
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number: 1,
        headSha: p.head,
        baseSha: p.head,
        baseRef: 'main',
        title: 't',
        author: OWNER,
        via: 'user',
        state: 'backlog',
        source: 'search',
      },
    )
    store.requestReview('acme/api', 1, r.clock.now())
    r.push(p)
    assert.equal(await r.claim(), undefined)
    assert.equal((await claimed(r)).headSha, p.head)
  })
})

describe('the owner’s own quiet period', () => {
  it('holds no other own review back', async () => {
    const r = ownRig(() => store)
    r.state.quietMinutes = 60
    const p = await ownOpen(r)
    r.finish(await claimed(r))
    r.push(p)
    await r.pass(1)
    assert.equal(store.getState().followUpReadyAt, null)
    r.open(2, true)
    let second: ReviewJob | undefined
    for (let i = 0; i < 30 && second === undefined; i++) {
      await r.pass(1)
      second = await r.claim()
    }
    assert.equal(second?.number, 2)
  })
})

describe('a changed [github] account', () => {
  for (const [mode, posted] of [
    ['post', true],
    ['private', false],
  ] as const) {
    it(`takes nothing of the former account’s ${mode} reviews for its own, and follows none`, () =>
      changed(mode, posted))
  }

  it('is noticed in the day a login from before the upgrade is still trusted for', async () => {
    const r = ownRig(() => store)
    r.state.watch = config('post', { 'acme/api': { publish: 'post' } })
    const first = await ownOpen(r, 1)
    r.finish(await claimed(r), true)
    // what a database of an older version holds: a login, and nothing said of whose the own ones are
    store.patchState({ ownLogin: null })
    r.push(first)
    for (let i = 0; i < 4; i++) await r.pass()
    assert.deepEqual(queued(), [1])
    assert.equal(store.getState().ownLogin, OWNER)
    r.state.account = 'new-login'
    store.patchState({ login: null, teamIds: null, identityCheckedAt: null })
    await r.pass()
    assert.deepEqual(queued(), [])
    assert.equal(await r.claim(), undefined)
  })

  it('puts the new account’s own, queued for the former one, in the backlog', async () => {
    const r = ownRig(() => store)
    r.state.watch = config('private')
    await ownOpen(r, 1)
    r.open(2, false, { by: 'new-login', asked: true })
    await r.pass()
    assert.ok(queued().includes(2))
    r.state.account = 'new-login'
    store.patchState({ login: null, teamIds: null, identityCheckedAt: null })
    for (let i = 0; i < 3; i++) await r.pass()
    assert.deepEqual(queued(), [])
    assert.deepEqual(listed(), [2])
  })

  async function changed(mode: string, posted: boolean): Promise<void> {
    const r = ownRig(() => store)
    r.state.watch = config(mode, { 'acme/api': { publish: 'post' } })
    const first = await ownOpen(r, 1)
    r.finish(await claimed(r), posted)
    const second = r.open(2, true)
    r.finish(await claimed(r), posted)
    r.push(first)
    for (let i = 0; i < 4; i++) await r.pass()
    assert.deepEqual(queued(), [1])
    // the new account has a pull request of its own that was open all along
    r.open(3, false, { by: 'new-login' })
    r.open(3, true, { by: 'new-login' })

    // as the service does when the pin moves
    r.state.account = 'new-login'
    store.patchState({ login: null, teamIds: null, identityCheckedAt: null })
    await r.pass()
    assert.deepEqual(queued(), [])
    r.push(second)
    for (let i = 0; i < 6; i++) await r.pass()
    assert.deepEqual(queued(), [])
    assert.equal(await r.claim(), undefined)
    assert.deepEqual(listed(), [3])
    assert.deepEqual(store.listOwnReviews(OWNER, 10), [])
  }
})
