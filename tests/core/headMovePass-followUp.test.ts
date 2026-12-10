// A push to a pull request PRowlet has spoken on brings it back for a follow-up review, once the new head has stayed
// the head for the quiet period: one flagged job for the last head, after a Comment or a draft as after a needs-you.
// The pass against a real in-memory state database and a scripted GitHub.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import type { NewJob, OutcomeKind, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, pullJson, sha, teamsJson, viewerJson } from '../fixtures/github.js'
import { TEAM_CORE } from '../fixtures/github.js'

const T0 = Date.parse('2026-11-27T20:00:00Z')
const MIN = 60_000
const FOLLOW_UP_LINE = 'queued a follow-up review: new commits since the last review'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER })
})
afterEach(() => store.close())

type Pull = Parameters<typeof pullJson>[0]
const heads: Record<number, Pull> = {}

function rig(
  followUp: { onNewCommits: boolean; quietMinutes: number } | undefined = {
    onNewCommits: true,
    quietMinutes: 10,
  },
  reviews: Record<number, unknown[]> = {},
) {
  for (const key of Object.keys(heads)) delete heads[Number(key)]
  const gh = new FakeGithub()
  const clock = fixedClock(T0)
  gh.on('/user', json(200, viewerJson()))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
  gh.on('/repos/acme/api/pulls/', (p) => {
    if (p.includes('/reviews')) return json(200, reviews[Number(p.split('/')[5])] ?? [])
    const n = Number(p.split('/').pop())
    return json(200, pullJson({ number: n, head: sha(0xa0 + n), users: [], ...heads[n] }))
  })
  const deps: HeadMovePassDeps = {
    http: gh,
    store,
    clock,
    dry: false,
    account: OWNER,
    limits: NO_LIMITS,
    ...(followUp === undefined ? {} : { followUp }),
  }
  return { gh, clock, deps }
}

/** PRowlet spoke on the pull request at `head`; the job came from a review the owner was asked for. */
function speak(n: number, kind: OutcomeKind, head = sha(0xa0 + n), withDraft = false): number {
  const job: NewJob = {
    repo: 'acme/api',
    number: n,
    headSha: head,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: 'a title',
    author: 'sam-author',
    via: 'team',
    state: 'queued',
    source: 'notification',
  }
  store.saveCheck(
    {
      repo: 'acme/api',
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 60_000,
      fingerprint: null,
      detail: null,
    },
    job,
  )
  const claimed = store.claimNext(T0 - 50_000)
  assert.ok(claimed)
  store.finish(claimed.id, 'done', T0 - 40_000, 1, false, undefined, {
    kind,
    reviewId: kind === 'needs_you' && !withDraft ? null : 4242,
    postedHead: head,
    repositoryId: '5001',
  })
  return claimed.id
}

const followUps = () => store.listJobs().filter((j) => j.rereview)
const lines = () => store.listEvents(50).map((e) => e.detail)

describe('a push after a Comment', () => {
  it('queues one follow-up for the new head only after the quiet period, measured from when the head was first seen', async () => {
    const r = rig()
    speak(1, 'posted')
    heads[1] = { head: sha(0xee) }
    const first = await headMovePass(r.deps)
    assert.deepEqual([first.queued, followUps().length], [0, 0], 'the head was first seen just now')
    r.clock.set(T0 + 9 * MIN + 59_000)
    assert.equal((await headMovePass(r.deps)).queued, 0, 'just short of the quiet period')
    r.clock.set(T0 + 10 * MIN)
    const third = await headMovePass(r.deps)
    assert.equal(third.queued, 1)
    const queued = followUps()
    assert.equal(queued.length, 1)
    assert.deepEqual(
      [queued[0]?.headSha, queued[0]?.state, queued[0]?.rereview, queued[0]?.ownerRequested],
      [sha(0xee), 'queued', true, true],
    )
    r.clock.set(T0 + 30 * MIN)
    for (let i = 0; i < 2; i++) await headMovePass(r.deps)
    assert.equal(followUps().length, 1, 'never a second job for a head that has one')
    assert.deepEqual(
      lines().filter((l) => l === FOLLOW_UP_LINE),
      [FOLLOW_UP_LINE],
    )
    assert.equal(
      r.gh.paths('/repos/acme/api/pulls/1/reviews').length,
      0,
      'a Comment needs no reviews read',
    )
  })

  it('two pushes inside the window give one job, for the last head, and a newer head restarts the wait', async () => {
    const r = rig()
    speak(2, 'posted')
    heads[2] = { head: sha(0xe1) }
    await headMovePass(r.deps)
    r.clock.set(T0 + 8 * MIN)
    heads[2] = { head: sha(0xe2) }
    await headMovePass(r.deps)
    r.clock.set(T0 + 12 * MIN)
    assert.equal(
      (await headMovePass(r.deps)).queued,
      0,
      'the first head would be ripe by now, the second is not',
    )
    r.clock.set(T0 + 18 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 1)
    assert.deepEqual(
      followUps().map((j) => j.headSha),
      [sha(0xe2)],
    )
  })

  it('quiet_minutes = 0 queues at the first pass that sees the head', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(3, 'posted')
    heads[3] = { head: sha(0xee) }
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it('on_new_commits = false keeps today: nothing is queued, and the pull request is not even read', async () => {
    const r = rig({ onNewCommits: false, quietMinutes: 0 })
    speak(4, 'posted')
    heads[4] = { head: sha(0xee) }
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.pulls, report.queued, followUps().length], [0, 0, 0])
    assert.equal(r.gh.paths('/repos/acme/api/pulls/').length, 0)
  })

  it('the commit date is never used: only when PRowlet first saw the head counts', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 10 })
    speak(5, 'posted')
    heads[5] = { head: sha(0xee), createdAt: '2020-01-01T00:00:00Z' }
    assert.equal((await headMovePass(r.deps)).queued, 0)
  })

  it('a head that has not moved is not queued, and a pull request that is a draft waits', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(6, 'posted')
    speak(7, 'posted')
    heads[7] = { head: sha(0xee), draft: true }
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, followUps().length], [0, 0])
  })

  it('a closed pull request is forgotten, and a pull request the owner was removed from after a Comment still gets its follow-up', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(8, 'posted')
    heads[8] = { state: 'closed' }
    const closed = await headMovePass(r.deps)
    assert.equal(closed.forgotten, 1)
    speak(9, 'posted')
    heads[9] = { head: sha(0xee), users: [] }
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it('a dry run queues nothing, writes no first-seen time, and says it would queue', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(10, 'posted')
    heads[10] = { head: sha(0xee) }
    const report = await headMovePass({ ...r.deps, dry: true })
    assert.deepEqual([report.queued, report.wouldQueue, followUps().length], [0, 1, 0])
    assert.equal(store.headSeenAt('acme/api', 10, sha(0xee)), null)
  })

  it('applies the quiet period to a needs-you outcome too once follow-ups are on', async () => {
    const r = rig()
    speak(11, 'needs_you')
    heads[11] = { head: sha(0xee), users: [OWNER] }
    assert.equal((await headMovePass(r.deps)).queued, 0)
    r.clock.set(T0 + 10 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })
})

describe('a push after a draft', () => {
  const marker = (head: string): string => `<!-- prowlet:reviewed-head=${head} -->`
  const pending = (head: string): unknown => ({
    id: 4242,
    state: 'PENDING',
    user: { login: OWNER },
    body: `PRowlet found 1 blocking finding.\n\n${marker(head)}`,
  })

  it('is held while PRowlet’s own earlier draft is still pending, then queued once the draft is gone', async () => {
    const reviews: Record<number, unknown[]> = { 20: [pending(sha(0xa0 + 20))] }
    const r = rig({ onNewCommits: true, quietMinutes: 0 }, reviews)
    speak(20, 'draft')
    heads[20] = { head: sha(0xee), users: [OWNER] }
    const held = await headMovePass(r.deps)
    assert.deepEqual([held.queued, followUps().length], [0, 0])
    assert.ok(lines().some((l) => l.includes('re-review waits')))
    reviews[20] = []
    assert.equal((await headMovePass(r.deps)).queued, 1)
    assert.equal(followUps().length, 1)
  })

  it('is queued at once when no draft of PRowlet’s is pending', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(21, 'draft')
    heads[21] = { head: sha(0xee), users: [OWNER] }
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })
})

describe('the proof that the earlier review was requested', () => {
  it('a follow-up queued from a requested review carries it, and so does the follow-up of that follow-up', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(30, 'posted')
    heads[30] = { head: sha(0xe1) }
    await headMovePass(r.deps)
    const first = followUps()[0]
    assert.equal(first?.ownerRequested, true)
    const claimed = store.claimNext(T0 + 1000)
    assert.equal(claimed?.id, first?.id)
    store.finish(first?.id ?? 0, 'done', T0 + 2000, 1, false, undefined, {
      kind: 'posted',
      reviewId: 4343,
      postedHead: sha(0xe1),
      repositoryId: '5001',
    })
    heads[30] = { head: sha(0xe2) }
    await headMovePass(r.deps)
    const second = followUps().find((j) => j.headSha === sha(0xe2))
    assert.equal(second?.ownerRequested, true)
  })

  it('a follow-up queued from a job that cannot prove the request does not carry one', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    // a re-review job whose own source was never recorded as requested: the same as a row from before the fact was stored
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 31,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0 - 60_000,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number: 31,
        headSha: sha(0xa0 + 31),
        baseSha: sha(0xb1),
        baseRef: 'main',
        title: 'a title',
        author: 'sam-author',
        via: 'user',
        state: 'queued',
        source: 'search',
        rereview: true,
      },
    )
    const claimed = store.claimNext(T0 - 50_000)
    assert.ok(claimed)
    assert.equal(claimed.ownerRequested, false)
    store.finish(claimed.id, 'done', T0 - 40_000, 1, false, undefined, {
      kind: 'posted',
      reviewId: 4242,
      postedHead: sha(0xa0 + 31),
      repositoryId: '5001',
    })
    heads[31] = { head: sha(0xee) }
    await headMovePass(r.deps)
    const queued = followUps().find((j) => j.headSha === sha(0xee))
    assert.equal(queued?.ownerRequested, false)
  })

  it('a job the owner asked for again counts as requested', () => {
    const id = speak(32, 'posted')
    assert.equal(store.requestReview('acme/api', 32, T0), 'again')
    const again = store.claimNext(T0 + 1)
    assert.equal(again?.id, id)
    assert.equal(again?.ownerRequested, true)
    assert.equal(again?.asked, 1)
  })
})
