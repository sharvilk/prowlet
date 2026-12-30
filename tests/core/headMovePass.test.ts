// The head-move pass against a real in-memory state database and a scripted GitHub: each decision
// is applied once, a re-review is one flagged job that the claim-time gate lets past "not
// requested" only, and no loop, no write and no GitHub failure turns into a needs-you.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { GithubError } from '../../src/core/github-errors.js'
import { HEAD_MOVE_EVERY_MS, headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import { DEFAULT_RETRIES } from '../../src/core/giveUp.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { claimReviewJob } from '../../src/core/watcher.js'
import { parseWatchConfig } from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import type { NewJob, OutcomeKind, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, TEAM_CORE, pullJson, sha, teamsJson, viewerJson } from '../fixtures/github.js'

const T0 = Date.parse('2026-11-27T20:00:00Z')

const parsed = parseWatchConfig({ watch: { allow: 'all' } })
assert.ok(parsed.ok)
const ALL: WatchConfig = parsed.config

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER })
})
afterEach(() => store.close())

type Pull = Parameters<typeof pullJson>[0]

type Reviews = unknown[] | 'fail'

/** Each pull request's timeline for the test running; `fail` is a read that fails. */
const timelines: Record<number, unknown[] | 'fail'> = {}
afterEach(() => {
  for (const key of Object.keys(timelines)) delete timelines[Number(key)]
})

function rig(
  pulls: Record<number, Pull | 'fail' | 'network' | '404'> = {},
  reviews: Record<number, Reviews> = {},
) {
  const gh = new FakeGithub()
  const clock = fixedClock(T0)
  gh.on('/user', json(200, viewerJson()))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
  // the owner asked and then taken off by hand, unless a test says otherwise
  gh.on('/repos/acme/api/issues/', (p) => {
    const events = timelines[Number(p.split('/')[5])] ?? [
      { event: 'review_requested', requested_reviewer: { login: OWNER } },
      { event: 'review_request_removed', requested_reviewer: { login: OWNER } },
    ]
    return events === 'fail' ? json(500, { message: 'boom' }) : json(200, events)
  })
  gh.on('/repos/acme/api/pulls/', (p) => {
    if (p.includes('/reviews')) {
      const listed = reviews[Number(p.split('/')[5])] ?? []
      return listed === 'fail' ? json(500, { message: 'boom' }) : json(200, listed)
    }
    const n = Number(p.split('/').pop())
    const want = pulls[n]
    if (want === 'network') throw new GithubError('network', 'no route')
    if (want === 'fail') return json(500, { message: 'boom' })
    if (want === '404') return json(404, { message: 'Not Found' })
    return json(200, pullJson({ number: n, head: sha(0xa0 + n), users: [OWNER], ...want }))
  })
  const deps: HeadMovePassDeps = {
    http: gh,
    store,
    clock,
    dry: false,
    account: OWNER,
    limits: NO_LIMITS,
  }
  return {
    gh,
    clock,
    deps,
    watchDeps: {
      http: gh,
      store,
      clock,
      config: ALL,
      retries: DEFAULT_RETRIES,
      limits: NO_LIMITS,
      account: OWNER,
      forgetToken: () => undefined,
    },
  }
}

/** The pull request's reads, not counting anything else. */
const pullReads = (gh: FakeGithub): string[] => gh.paths('/repos/acme/api/pulls/')

/** PRowlet spoke on the pull request at `head`: a job made, claimed and finished with an outcome. */
function speak(
  n: number,
  kind: OutcomeKind,
  head = sha(0xa0 + n),
  over: { repositoryId?: string; at?: number; repo?: string; withDraft?: boolean } = {},
): number {
  const repo = over.repo ?? 'acme/api'
  const job: NewJob = {
    repo,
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
      repo,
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
  store.finish(claimed.id, 'done', over.at ?? T0 - 40_000, 1, false, undefined, {
    kind,
    reviewId: kind === 'needs_you' && !over.withDraft ? null : 4242,
    postedHead: head,
    repositoryId: over.repositoryId ?? '5001',
  })
  return claimed.id
}

const rereviewJobs = () => store.listJobs().filter((j) => j.rereview)
const notificationsOf = () =>
  store.listRecent(50).filter((x) => x.episode?.startsWith('head_move:'))

describe('the head-move pass: each decision, once', () => {
  it('a closed or merged pull request is forgotten, and the second pass finds nothing to read', async () => {
    const r = rig({ 1: { state: 'closed' }, 2: { merged: true, state: 'closed' } })
    speak(1, 'needs_you')
    speak(2, 'needs_you')
    const first = await headMovePass(r.deps)
    assert.equal(first.forgotten, 2)
    assert.deepEqual(store.listOutcomePulls(10), [])
    assert.equal(store.listOutcomes('acme/api', 1).length, 0)
    r.gh.clear()
    const second = await headMovePass(r.deps)
    assert.deepEqual([second.pulls, second.forgotten, pullReads(r.gh)], [0, 0, []])
    assert.equal(store.listJobs().length, 2, 'nothing was queued')
  })

  it('a moved head after a needs-you outcome queues exactly one flagged job, once, however many passes', async () => {
    const r = rig({ 3: { head: sha(0xee) } })
    const earlier = speak(3, 'needs_you', sha(0xa3))
    for (let i = 0; i < 3; i++) await headMovePass(r.deps)
    const queued = rereviewJobs()
    assert.equal(queued.length, 1)
    assert.deepEqual(
      [queued[0]?.headSha, queued[0]?.state, queued[0]?.via, queued[0]?.source, queued[0]?.title],
      [sha(0xee), 'queued', 'team', 'search', 'Add the retry helper'],
    )
    assert.equal(store.listJobs().find((j) => j.id === earlier)?.rereview, false)
    assert.equal(store.listRereviews()[0]?.count, 1)
    const lines = store.listEvents(50).filter((e) => e.kind === 'head_move')
    assert.deepEqual(
      lines.map((e) => e.detail),
      ['queued a new review: new commits arrived after PRowlet posted'],
    )
  })

  it('reads and decides nothing for a pull request that is under review', async () => {
    const r = rig({ 3: { head: sha(0xee) } })
    speak(3, 'needs_you', sha(0xa3))
    await headMovePass({ ...r.deps, leave: [{ repo: 'Acme/API', number: 3 }] })
    assert.deepEqual([pullReads(r.gh), rereviewJobs()], [[], []])
    await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 1)
  })

  it('gives the places of pulls_per_pass to pull requests that are not under review', async () => {
    const r = rig({ 3: { head: sha(0xee) }, 4: { head: sha(0xee) } })
    speak(3, 'needs_you', sha(0xa3))
    speak(4, 'needs_you', sha(0xa4))
    const limits = { ...NO_LIMITS, pullsPerPass: 1 }
    await headMovePass({ ...r.deps, limits, leave: [{ repo: 'Acme/API', number: 3 }] })
    assert.deepEqual(
      rereviewJobs().map((job) => job.number),
      [4],
    )
  })

  it('a draft outcome waits for someone to ask again: nothing is queued', async () => {
    const r = rig({ 4: { head: sha(0xee) } })
    speak(4, 'draft', sha(0xa4))
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, report.notified, report.forgotten], [0, 0, 0])
    assert.equal(rereviewJobs().length, 0)
  })

  it('a posted Comment waits for someone to ask again: nothing is queued, nothing is posted', async () => {
    const r = rig({ 4: { head: sha(0xee) } })
    speak(4, 'posted', sha(0xa4))
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, report.notified, report.forgotten], [0, 0, 0])
    assert.equal(rereviewJobs().length, 0)
  })

  it('an older needs-you does not drive a re-review once a later head was posted: head A needs-you, head B posted, push C', async () => {
    const r = rig({ 6: { head: sha(0xcc), users: [] } }, { 6: [] })
    speak(6, 'needs_you', sha(0xaa), { at: T0 - 90_000 })
    speak(6, 'posted', sha(0xbb), { at: T0 - 80_000 })
    for (let i = 0; i < 3; i++) await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 0)
    assert.equal(notificationsOf().length, 0)
    assert.deepEqual(
      store.listOutcomes('acme/api', 6).map((o) => [o.kind, o.postedHead]),
      [
        ['needs_you', sha(0xaa)],
        ['posted', sha(0xbb)],
      ],
    )
  })

  it('the same push with only the older needs-you does queue a re-review (the control)', async () => {
    const r = rig({ 6: { head: sha(0xcc) } })
    speak(6, 'needs_you', sha(0xaa), { at: T0 - 90_000 })
    await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 1)
  })

  it('a pull request that is a draft now waits, and a head that has not moved does nothing', async () => {
    const r = rig({ 5: { head: sha(0xee), draft: true }, 6: {} })
    speak(5, 'needs_you', sha(0xa5))
    speak(6, 'needs_you')
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, report.notified, report.forgotten], [0, 0, 0])
    assert.equal(store.listJobs().length, 2)
  })

  it('a record that cannot be trusted raises one needs-you with a fixed sentence, once per record', async () => {
    const r = rig({ 7: { head: sha(0xee), repoId: 9999 } })
    const id = speak(7, 'needs_you', sha(0xa7))
    for (let i = 0; i < 3; i++) await headMovePass(r.deps)
    const rows = notificationsOf()
    assert.equal(rows.length, 1)
    assert.deepEqual(
      [rows[0]?.kind, rows[0]?.jobId, rows[0]?.episode, rows[0]?.dry],
      ['needs_you', id, `head_move:${id}`, false],
    )
    assert.equal(
      rows[0]?.summary,
      'This pull request is no longer in the repository PRowlet reviewed it in, so it needs your own review.',
    )
    assert.equal(rereviewJobs().length, 0, 'a needs-you queues no review')
  })

  it('without an approval writer an approved record is never withdrawn: the owner is told instead', async () => {
    const r = rig({ 8: { head: sha(0xee) } })
    speak(8, 'approved', sha(0xa8))
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, report.notified, report.withdrawn], [0, 1, 0])
    assert.equal(
      notificationsOf()[0]?.summary?.startsWith('PRowlet cannot confirm its earlier approval'),
      true,
    )
    assert.deepEqual(r.gh.paths('/repos/acme/api/pulls/8/reviews'), [], 'the reviews are not read')
  })
})

describe('the head-move pass: no loop, no repeat', () => {
  it('a head that already has a job in any state is not queued again', async () => {
    const r = rig({ 9: { head: sha(0xdd) } })
    speak(9, 'needs_you', sha(0xa9))
    // the new head was reviewed and finished with no outcome row, as a dry run is
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 9,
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
        number: 9,
        headSha: sha(0xdd),
        baseSha: sha(0xb1),
        baseRef: 'main',
        title: 't',
        author: 'sam-author',
        via: 'user',
        state: 'queued',
        source: 'search',
      },
    )
    const claimed = store.claimNext(T0)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', T0, 0, true)
    const before = store.listJobs().length
    const report = await headMovePass(r.deps)
    assert.equal(report.queued, 0)
    assert.equal(store.listJobs().length, before)
  })

  it('a head whose job was dropped or superseded is not revived by the pass', async () => {
    const r = rig({ 14: { head: sha(0xdd) } })
    speak(14, 'needs_you', sha(0xae))
    await headMovePass(r.deps)
    const queued = store.claimNext(T0)
    assert.ok(queued)
    store.retire(queued.id, 'dropped', 'draft', T0)
    const report = await headMovePass(r.deps)
    assert.equal(report.queued, 0)
    assert.deepEqual(
      store.listJobs().map((j) => j.state),
      ['done', 'dropped'],
    )
  })

  it('after the re-review is done at the new head, the next pass has nothing to do', async () => {
    const r = rig({ 10: { head: sha(0xee) } })
    speak(10, 'needs_you', sha(0xa0 + 10))
    await headMovePass(r.deps)
    const queued = store.claimNext(T0)
    assert.ok(queued)
    assert.equal(queued.rereview, true)
    store.finish(queued.id, 'done', T0 + 1000, 1, false, undefined, {
      kind: 'needs_you',
      reviewId: null,
      postedHead: sha(0xee),
      repositoryId: '5001',
    })
    const jobs = store.listJobs().length
    const again = await headMovePass(r.deps)
    assert.deepEqual([again.queued, again.notified, store.listJobs().length], [0, 0, jobs])
  })
})

describe('the head-move pass: a read that fails is soft', () => {
  it('an HTTP error and a missing pull request raise nothing, forget nothing and are tried again', async () => {
    const r = rig({ 11: 'fail', 12: '404' })
    speak(11, 'needs_you')
    speak(12, 'needs_you')
    const report = await headMovePass(r.deps)
    assert.equal(report.unread, 2)
    assert.deepEqual([report.queued, report.notified, report.forgotten], [0, 0, 0])
    assert.equal(notificationsOf().length, 0)
    assert.equal(store.listOutcomePulls(10).length, 2, 'nothing was forgotten')
    const lines = store.listEvents(50).filter((e) => e.kind === 'head_move')
    assert.deepEqual(
      lines.map((e) => e.detail),
      ['2 pull requests could not be checked for new commits, and will be at the next check'],
    )
  })

  it('a network fault ends the pass at the first read', async () => {
    const r = rig({ 21: 'network', 22: 'network', 23: 'network' })
    speak(21, 'needs_you', undefined, { at: T0 - 3000 })
    speak(22, 'needs_you', undefined, { at: T0 - 2000 })
    speak(23, 'needs_you', undefined, { at: T0 - 1000 })
    const report = await headMovePass(r.deps)
    assert.equal(pullReads(r.gh).length, 1)
    assert.equal(report.unread, 3, 'the failing pull request and the two not reached')
    assert.deepEqual(
      store.listEvents(10).map((e) => e.detail),
      ['3 pull requests could not be checked for new commits, and will be at the next check'],
    )
  })

  it('a store that refuses to answer ends the pass quietly', async () => {
    const r = rig()
    speak(1, 'needs_you')
    const broken = {
      ...store,
      listOutcomePulls: () => {
        throw new Error('disk gone')
      },
    }
    const report = await headMovePass({ ...r.deps, store: broken })
    assert.equal(report.pulls, 0)
  })

  it('a store write that throws mid-pass is one unread pull request, not an escape', async () => {
    const r = rig({ 1: { head: sha(0xee) } })
    speak(1, 'needs_you', sha(0xa1))
    const broken = {
      ...store,
      saveCheck: () => {
        throw new Error('disk full')
      },
    }
    const report = await headMovePass({ ...r.deps, store: broken })
    assert.deepEqual([report.queued, report.unread], [0, 1])
  })

  it('the pass waits, with one line, when the login is not known yet', async () => {
    const r = rig()
    speak(1, 'needs_you')
    store.patchState({ login: null })
    await headMovePass(r.deps)
    assert.deepEqual(pullReads(r.gh), [])
    assert.deepEqual(
      store.listEvents(10).map((e) => e.detail),
      ['new commits were not checked for: your GitHub login is not known yet'],
    )
  })
})

describe('the head-move pass: the stored login against the pin', () => {
  it('waits, with the same one line, when the stored login is another account than the pin', async () => {
    const r = rig()
    speak(1, 'needs_you')
    store.patchState({ login: 'old-owner' })
    const report = await headMovePass(r.deps)
    assert.deepEqual(pullReads(r.gh), [])
    assert.equal(report.pulls, 0)
    assert.deepEqual(
      store.listEvents(10).map((e) => e.detail),
      ['new commits were not checked for: your GitHub login is not known yet'],
    )
  })

  it('compares the login without regard to case', async () => {
    const r = rig({ 1: { head: sha(0xee) } })
    speak(1, 'needs_you', sha(0xa1))
    store.patchState({ login: OWNER.toUpperCase() })
    await headMovePass(r.deps)
    assert.deepEqual(pullReads(r.gh).length > 0, true)
  })
})

describe('the head-move pass: a dry run', () => {
  it('queues nothing and raises nothing, and says once what it would have done', async () => {
    const r = rig({ 1: { head: sha(0xee) }, 2: { head: sha(0xee), repoId: 9999 } })
    speak(1, 'needs_you', sha(0xa1))
    speak(2, 'needs_you', sha(0xa2))
    const memory = { unread: '', dry: '', wait: '' }
    const dryDeps = { ...r.deps, dry: true, memory }
    const report = await headMovePass(dryDeps)
    assert.deepEqual(
      [report.queued, report.notified, report.wouldQueue, report.wouldNotify],
      [0, 0, 1, 1],
    )
    assert.equal(store.listJobs().length, 2, 'no job was queued')
    assert.deepEqual(
      store.listRecent(50).filter((n) => n.episode !== null),
      [],
    )
    await headMovePass(dryDeps)
    assert.deepEqual(
      store.listEvents(20).map((e) => e.detail),
      [
        'new commits (dry run): would queue 1 new review and tell you 1 time that a pull request needs you (This pull request is no longer in the repository PRowlet reviewed it in, so it needs your own review.); nothing was queued or raised',
      ],
      'the same line is not written twice',
    )
  })

  it('a real pass afterwards queues and raises as usual', async () => {
    const r = rig({ 1: { head: sha(0xee) }, 2: { head: sha(0xee), repoId: 9999 } })
    speak(1, 'needs_you', sha(0xa1))
    const id = speak(2, 'needs_you', sha(0xa2))
    await headMovePass({ ...r.deps, dry: true })
    const real = await headMovePass(r.deps)
    assert.deepEqual([real.queued, real.notified], [1, 1])
    assert.equal(rereviewJobs().length, 1)
    assert.equal(notificationsOf()[0]?.episode, `head_move:${id}`)
    assert.equal(notificationsOf()[0]?.dry, false)
  })
})

describe('the head-move pass: the unread line', () => {
  it('is written when the set of unread pull requests changes, not at every pass', async () => {
    const pulls: Record<number, 'fail' | '404' | Pull> = { 1: '404' }
    const r = rig(pulls)
    speak(1, 'needs_you')
    speak(2, 'needs_you')
    const memory = { unread: '', dry: '', wait: '' }
    const deps = { ...r.deps, memory }
    const lines = () => store.listEvents(50).map((e) => e.detail)
    for (let i = 0; i < 4; i++) await headMovePass(deps)
    assert.deepEqual(lines(), [
      '1 pull request could not be checked for new commits, and will be at the next check',
    ])
    pulls[2] = 'fail'
    await headMovePass(deps)
    await headMovePass(deps)
    assert.deepEqual(lines(), [
      '1 pull request could not be checked for new commits, and will be at the next check',
      '2 pull requests could not be checked for new commits, and will be at the next check',
    ])
    delete pulls[1]
    delete pulls[2]
    await headMovePass(deps)
    pulls[1] = '404'
    await headMovePass(deps)
    assert.equal(lines().length, 3, 'a recovered pass resets it, so a new failure is told again')
  })
})

describe('the head-move pass: a repository name in another case', () => {
  it('is the same repository, for the read and for the job match', async () => {
    const r = rig()
    r.gh.on(
      '/repos/Acme/Api/pulls/',
      json(200, pullJson({ number: 40, head: sha(0xee), users: [OWNER] })),
    )
    speak(40, 'needs_you', sha(0xa0), { repo: 'Acme/Api' })
    const first = await headMovePass(r.deps)
    assert.deepEqual([first.unread, first.queued], [0, 1])
    const second = await headMovePass(r.deps)
    assert.deepEqual([second.unread, second.queued], [0, 0])
    assert.equal(store.listJobs().length, 2)
  })
})

describe('the head-move pass: a job under the lower-case name', () => {
  it('counts as the job for the head, so it is not queued a second time', async () => {
    const r = rig()
    r.gh.on(
      '/repos/Acme/Api/pulls/',
      json(200, pullJson({ number: 41, head: sha(0xee), users: [OWNER] })),
    )
    speak(41, 'needs_you', sha(0xa0), { repo: 'Acme/Api' })
    speak(41, 'draft', sha(0xee), { repo: 'acme/api', at: T0 - 90_000 })
    const before = store.listJobs().length
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, store.listJobs().length], [0, before])
  })
})

describe("the head-move pass: PRowlet's earlier draft is still pending", () => {
  const marker = (head: string): string => `<!-- prowlet:reviewed-head=${head} -->`
  const pendingDraft = (head: string, over: Record<string, unknown> = {}): unknown => ({
    id: 4242,
    state: 'PENDING',
    user: { login: OWNER },
    body: `PRowlet found 1 blocking finding.\n\n${marker(head)}`,
    ...over,
  })
  const WAIT = "1 new review waits because PRowlet's earlier draft is still pending"
  const lines = () => store.listEvents(50).map((e) => e.detail)

  it('queues nothing while the draft that came with the needs-you notice is still pending, and says so once', async () => {
    const r = rig({ 50: { head: sha(0xee) } }, { 50: [pendingDraft(sha(0xa0 + 50))] })
    speak(50, 'needs_you', sha(0xa0 + 50), { withDraft: true })
    const deps = { ...r.deps, memory: { unread: '', dry: '', wait: '' } }
    const first = await headMovePass(deps)
    const second = await headMovePass(deps)
    assert.deepEqual([first.queued, second.queued, first.notified], [0, 0, 0])
    assert.equal(store.listJobs().length, 1)
    assert.deepEqual(lines(), [WAIT])
    assert.equal(
      r.gh.paths('/repos/acme/api/pulls/50/reviews').length,
      2,
      'one reviews read per pass',
    )
  })

  it('queues the re-review once that draft is submitted or deleted', async () => {
    const reviews: Record<number, Reviews> = { 51: [pendingDraft(sha(0xa0 + 51))] }
    const r = rig({ 51: { head: sha(0xee) } }, reviews)
    speak(51, 'needs_you', sha(0xa0 + 51), { withDraft: true })
    await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 0)
    reviews[51] = [pendingDraft(sha(0xa0 + 51), { state: 'COMMENTED' })]
    await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 1)
  })

  it('a pending review that carries no PRowlet marker (their own) does not hold it back', async () => {
    const r = rig(
      { 52: { head: sha(0xee) } },
      { 52: [pendingDraft(sha(0xa0), { body: 'their own draft' })] },
    )
    speak(52, 'needs_you', sha(0xa0 + 52), { withDraft: true })
    await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 1)
  })

  it('a reviews read that fails queues nothing, raises nothing and counts as unchecked', async () => {
    const r = rig({ 53: { head: sha(0xee) } }, { 53: 'fail' })
    speak(53, 'needs_you', sha(0xa0 + 53), { withDraft: true })
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, report.notified, report.unread], [0, 0, 1])
    assert.equal(store.listJobs().length, 1)
    assert.equal(notificationsOf().length, 0)
    assert.deepEqual(lines(), [
      '1 pull request could not be checked for new commits, and will be at the next check',
    ])
  })

  it('a needs-you record with no review id, while they are still requested, queues and reads no reviews', async () => {
    const r = rig({ 54: { head: sha(0xee) } }, { 54: [pendingDraft(sha(0xa0 + 54))] })
    speak(54, 'needs_you', sha(0xa0 + 54))
    await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 1)
    assert.deepEqual(r.gh.paths('/repos/acme/api/pulls/54/reviews'), [])
  })
})

describe('the head-move pass: after a needs-you, only while the owner is still asked or reviewed it themselves', () => {
  const REMOVED =
    'no new review until you are asked again: new commits arrived after it needed you, but you were taken off its reviewers'
  const reviewsRead = (r: ReturnType<typeof rig>, n: number): number =>
    r.gh.paths(`/repos/acme/api/pulls/${n}/reviews`).length
  const lines = () => store.listEvents(50).map((e) => e.detail)

  it('removed without a review: no re-review on the next push, one line, and no read repeated on later passes', async () => {
    const r = rig({ 60: { head: sha(0xee), users: [] } })
    speak(60, 'needs_you', sha(0xa0 + 60))
    const deps = { ...r.deps, memory: { unread: '', dry: '', wait: '' } }
    const first = await headMovePass(deps)
    assert.deepEqual([first.queued, first.unread, rereviewJobs().length], [0, 0, 0])
    assert.equal(reviewsRead(r, 60), 1)
    await headMovePass(deps)
    await headMovePass(deps)
    assert.equal(reviewsRead(r, 60), 1, 'the stop is remembered for this head')
    assert.deepEqual(lines().filter((l) => l === REMOVED).length, 1)
    assert.equal(store.listJobs().length, 1)
  })

  it('removed without a review, then asked again: the next pass re-reviews', async () => {
    const pulls: Record<number, Parameters<typeof pullJson>[0]> = {
      61: { head: sha(0xee), users: [] },
    }
    const r = rig(pulls)
    speak(61, 'needs_you', sha(0xa0 + 61))
    const deps = { ...r.deps, memory: { unread: '', dry: '', wait: '' } }
    assert.equal((await headMovePass(deps)).queued, 0)
    pulls[61] = { head: sha(0xee), users: [OWNER] }
    assert.equal((await headMovePass(deps)).queued, 1)
    assert.equal(rereviewJobs().length, 1)
  })

  it('still a requested reviewer: re-reviews, and reads no reviews', async () => {
    const r = rig({ 62: { head: sha(0xee), users: [OWNER] } })
    speak(62, 'needs_you', sha(0xa0 + 62))
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, rereviewJobs().length, reviewsRead(r, 62)], [1, 1, 0])
  })

  it('asked through a team they belong to counts as still requested', async () => {
    const r = rig({ 63: { head: sha(0xee), users: [], teams: [TEAM_CORE] } })
    store.patchState({ teamIds: [TEAM_CORE] })
    speak(63, 'needs_you', sha(0xa0 + 63))
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it('a team request that cannot be matched because their teams are unreadable does not count as the owner being asked', async () => {
    timelines[70] = [{ event: 'review_requested', requested_team: { id: TEAM_CORE } }]
    const r = rig({ 70: { head: sha(0xee), users: [], teams: [TEAM_CORE] } })
    store.patchState({ teamIds: null })
    speak(70, 'needs_you', sha(0xa0 + 70))
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, reviewsRead(r, 70)], [1, 1], 'nothing was taken off by hand')
  })

  it('a dry run writes no history line when the owner was taken off the pull request', async () => {
    const r = rig({ 71: { head: sha(0xee), users: [] } })
    speak(71, 'needs_you', sha(0xa0 + 71))
    const report = await headMovePass({ ...r.deps, dry: true })
    assert.deepEqual([report.queued, report.wouldQueue, lines().includes(REMOVED)], [0, 0, false])
    await headMovePass(r.deps)
    assert.ok(lines().includes(REMOVED), 'the real pass says it')
  })

  it('left the list by reviewing it themselves: re-reviews', async () => {
    const mine = { id: 9, state: 'COMMENTED', user: { login: OWNER }, body: 'looks fine' }
    const r = rig({ 64: { head: sha(0xee), users: [] } }, { 64: [mine] })
    speak(64, 'needs_you', sha(0xa0 + 64))
    timelines[64] = [{ event: 'review_requested', requested_reviewer: { login: OWNER } }]
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, rereviewJobs().length, reviewsRead(r, 64)], [1, 1, 1])
  })

  it('a request used up by another’s review is not a removal: the re-review is queued', async () => {
    timelines[67] = [{ event: 'review_requested', requested_team: { id: TEAM_CORE } }]
    const r = rig({ 67: { head: sha(0xee), users: [] } })
    store.patchState({ teamIds: [TEAM_CORE] })
    speak(67, 'needs_you', sha(0xa0 + 67))
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it("someone else's review does not count as their own", async () => {
    const theirs = { id: 9, state: 'APPROVED', user: { login: 'sam-author' }, body: 'lgtm' }
    const r = rig({ 65: { head: sha(0xee), users: [] } }, { 65: [theirs] })
    speak(65, 'needs_you', sha(0xa0 + 65))
    assert.equal((await headMovePass(r.deps)).queued, 0)
  })

  it('a reviews read that fails queues nothing and counts the pull request as unchecked', async () => {
    const r = rig({ 66: { head: sha(0xee), users: [] } }, { 66: 'fail' })
    speak(66, 'needs_you', sha(0xa0 + 66))
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, report.unread], [0, 1])
  })

  it('a needs-you with a draft still waits for a re-request, removed or not', async () => {
    const draft = {
      id: 4242,
      state: 'PENDING',
      user: { login: OWNER },
      body: `PRowlet found 1 blocking finding.\n\n<!-- prowlet:reviewed-head=${sha(0xa0 + 67)} -->`,
    }
    const r = rig({ 67: { head: sha(0xee), users: [] } }, { 67: [draft] })
    speak(67, 'needs_you', sha(0xa0 + 67), { withDraft: true })
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, reviewsRead(r, 67)], [0, 1])
    assert.ok(lines().some((l) => l.includes('new review waits')))
    assert.ok(!lines().includes(REMOVED))
  })

  it('a dry run predicts the stop: nothing would be queued for a pull request they were removed from', async () => {
    const r = rig({ 69: { head: sha(0xee), users: [] } })
    speak(69, 'needs_you', sha(0xa0 + 69))
    const report = await headMovePass({ ...r.deps, dry: true })
    assert.deepEqual([report.wouldQueue, report.queued], [0, 0])
  })
})

describe('the head-move pass: its limits', () => {
  it('looks at every pull request in one pass when pulls_per_pass is not set', async () => {
    const r = rig()
    for (let n = 100; n < 160; n++) speak(n, 'needs_you', undefined, { at: T0 - 100_000 + n })
    const report = await headMovePass(r.deps)
    assert.equal(report.pulls, 60)
    assert.equal(pullReads(r.gh).length, 60)
  })

  it('looks at no more than pulls_per_pass pull requests in one pass', async () => {
    const r = rig()
    for (let n = 100; n < 160; n++) speak(n, 'needs_you', undefined, { at: T0 - 100_000 + n })
    const limits = { ...NO_LIMITS, pullsPerPass: 50, reservedNonApprovalPulls: 20 }
    const report = await headMovePass({ ...r.deps, limits })
    assert.equal(report.pulls, 50)
    assert.equal(pullReads(r.gh).length, 50)
  })

  it('runs every five minutes', () => {
    assert.equal(HEAD_MOVE_EVERY_MS, 300_000)
  })
})

describe('a re-review job at claim', () => {
  const claim = async (r: ReturnType<typeof rig>, over: Pull) => {
    speak(30, 'needs_you', sha(0xa0 + 30))
    // off the list by a review, not by hand
    timelines[30] = [{ event: 'review_requested', requested_reviewer: { login: OWNER } }]
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [OWNER] })),
    )
    await headMovePass(r.deps)
    assert.equal(rereviewJobs().length, 1)
    // GitHub drops the owner from the requested reviewers once they have reviewed: by the claim they are off the list
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [], ...over })),
    )
    return claimReviewJob(r.watchDeps)
  }

  it('is claimed although the owner is no longer a requested reviewer', async () => {
    const r = rig()
    const job = await claim(r, {})
    assert.equal(job?.headSha, sha(0xee))
    assert.equal(job?.number, 30)
  })

  it('is claimed when the owner is asked by a team the token cannot list', async () => {
    const r = rig()
    store.patchState({ teamIds: null })
    const job = await claim(r, { teams: [TEAM_CORE] })
    assert.equal(job?.headSha, sha(0xee))
  })

  it('is still refused when the pull request is a draft', async () => {
    const r = rig()
    // the pass itself waits on a draft, so queue the job first and let the pull request turn into a draft after
    speak(30, 'needs_you', sha(0xa0 + 30))
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [OWNER] })),
    )
    await headMovePass(r.deps)
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [], draft: true })),
    )
    assert.equal(await claimReviewJob(r.watchDeps), undefined)
    assert.equal(store.listJobs(['dropped']).length, 1)
    assert.equal(store.listJobs(['dropped'])[0]?.failure, 'draft')
  })

  it('is still refused when the pull request carries the skip label', async () => {
    const r = rig()
    speak(30, 'needs_you', sha(0xa0 + 30))
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [OWNER] })),
    )
    await headMovePass(r.deps)
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [], labels: ['no-ai-review'] })),
    )
    assert.equal(await claimReviewJob(r.watchDeps), undefined)
    assert.equal(store.listJobs(['dropped'])[0]?.failure, 'skip_label')
  })

  it("is still refused for the owner's own pull request", async () => {
    const r = rig()
    speak(30, 'needs_you', sha(0xa0 + 30))
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [OWNER] })),
    )
    await headMovePass(r.deps)
    r.gh.on(
      '/repos/acme/api/pulls/30',
      json(200, pullJson({ number: 30, head: sha(0xee), users: [], author: OWNER })),
    )
    assert.equal(await claimReviewJob(r.watchDeps), undefined)
    assert.equal(store.listJobs(['dropped'])[0]?.failure, 'own_pull_request')
  })

  it('an ordinary job is still refused when the owner is not requested (the pass does not loosen the gate)', async () => {
    const r = rig({ 31: { users: [] } })
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 31,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0 - 5 * 60_000,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number: 31,
        headSha: sha(0xa0 + 31),
        baseSha: sha(0xb1),
        baseRef: 'main',
        title: 't',
        author: 'sam-author',
        via: 'user',
        state: 'queued',
        source: 'notification',
      },
    )
    assert.equal(await claimReviewJob(r.watchDeps), undefined)
    assert.equal(store.listJobs(['dropped'])[0]?.failure, 'not_requested')
  })
})
