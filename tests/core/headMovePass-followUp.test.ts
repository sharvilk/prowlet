// A push to a pull request PRowlet has spoken on brings it back for a follow-up review, once the new head has stayed
// the head for the quiet period: one flagged job for the last head, after a Comment or a draft as after a needs-you.
// The pass against a real in-memory state database and a scripted GitHub.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { requestRemovedByHand } from '../../src/core/publishFacts.js'
import { claimReviewJob, prepareReviewJob } from '../../src/core/watcher.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { DEFAULT_RETRIES } from '../../src/core/giveUp.js'
import { DEFAULT_WATCH_CONFIG } from '../../src/core/watch-scope.js'
import type { NewJob, OutcomeKind, WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, pullJson, sha, teamsJson, viewerJson } from '../fixtures/github.js'
import { TEAM_CORE } from '../fixtures/github.js'
import { HEAD, build } from '../publishStepRig.js'

const T0 = Date.parse('2026-11-27T20:00:00Z')
const MIN = 60_000
const FOLLOW_UP_LINE = 'queued a follow-up review: new commits since the last review'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER })
})
afterEach(() => store.close())

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-followup-pass-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** PRowlet's own submitted Comment on the pull request, the last review of the owner's on it unless a test says otherwise. */
const ownReview = (n: number, head = sha(0xa0 + n), at = '2026-11-27T19:00:00Z'): unknown => ({
  id: 900 + n,
  user: { login: OWNER },
  state: 'COMMENTED',
  body: `a review\n\n<!-- prowlet:reviewed-head=${head} -->`,
  submitted_at: at,
})

type Pull = Parameters<typeof pullJson>[0]
const heads: Record<number, Pull> = {}
/** Each pull request's timeline, 100 events a page; a number is a status. */
const timelines: Record<number, unknown[] | number> = {}

function rig(
  followUp: { onNewCommits: boolean; quietMinutes: number } | undefined = {
    onNewCommits: true,
    quietMinutes: 10,
  },
  reviews: Record<number, unknown[]> = {},
) {
  for (const key of Object.keys(heads)) delete heads[Number(key)]
  for (const key of Object.keys(timelines)) delete timelines[Number(key)]
  const gh = new FakeGithub()
  const clock = fixedClock(T0)
  gh.on('/user', json(200, viewerJson()))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
  gh.on('/repos/acme/api/issues/', (p) => {
    const n = Number(p.split('/')[5])
    const events = timelines[n] ?? []
    if (typeof events === 'number') return json(events, { message: 'x' })
    const page = Number(/[?&]page=(\d+)/.exec(p)?.[1] ?? 1)
    return json(200, events.slice((page - 1) * 100, page * 100))
  })
  gh.on('/repos/acme/api/pulls/', (p) => {
    if (p.includes('/reviews')) {
      const n = Number(p.split('/')[5])
      return json(200, reviews[n] ?? [ownReview(n)])
    }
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
    ...(followUp === undefined ? {} : followUp),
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
      1,
      'the owner is off the list: one read of the reviews shows nothing of theirs came after the Comment',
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
    heads[31] = { head: sha(0xee), users: [OWNER] }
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

const QUEUED_LINE = 'the head moved after PRowlet spoke: a fresh review is queued'
const OTHERS = 'someone-else'

/** What the follow-up job does when it comes to publish a clean review, with the owner on or off the requested reviewers. */
async function publishes(
  gh: FakeGithub,
  claimed: Parameters<typeof prepareReviewJob>[1],
  ownerListed: boolean,
  reviews: unknown[] = [ownReview(0, sha(0xa0))],
  commentOnly?: ReviewJob['commentOnly'],
): Promise<{ approved: number; commented: number }> {
  const job = await prepareReviewJob(gh, claimed)
  const t = build({
    publish: 'post',
    approve: true,
    asked: job.asked,
    pull: { head: HEAD, users: ownerListed ? [OWNER] : [OTHERS] },
    reviews,
  })
  t.w.approveWith(() => ({ ok: true, reviewId: 4242 }))
  t.w.commentWith(() => ({ ok: true, reviewId: 78 }))
  if (commentOnly !== undefined) t.input.job = { ...t.input.job, commentOnly }
  await t.step()
  return {
    approved: t.w.approved().length,
    commented: t.w.commented().length,
  }
}

describe('the owner taking themselves off the list after the follow-up was queued', () => {
  for (const kind of ['draft', 'needs_you'] as const) {
    it(`after a ${kind} outcome the follow-up publishes although the owner left the list while it waited`, async () => {
      const r = rig({ onNewCommits: true, quietMinutes: 0 })
      speak(40, kind)
      heads[40] = { head: sha(0xee), users: [OWNER] }
      assert.equal((await headMovePass(r.deps)).queued, 1)
      const queued = followUps()[0]
      assert.deepEqual([queued?.ownerRequested, queued?.requestSpent], [true, false])
      const claimed = store.claimNext(T0 + 1)
      assert.ok(claimed)
      const gone = await publishes(r.gh, claimed, false)
      assert.deepEqual(gone, { approved: 1, commented: 0 })
    })
  }

  for (const kind of ['posted'] as const) {
    it(`after a ${kind} outcome PRowlet's own review took the owner off the list, so the carried request stands in for it`, async () => {
      const r = rig({ onNewCommits: true, quietMinutes: 0 })
      speak(41, kind)
      heads[41] = { head: sha(0xee), users: [] }
      assert.equal((await headMovePass(r.deps)).queued, 1)
      const queued = followUps()[0]
      assert.deepEqual([queued?.ownerRequested, queued?.requestSpent], [true, true])
      const claimed = store.claimNext(T0 + 1)
      assert.ok(claimed)
      const result = await publishes(r.gh, claimed, false)
      assert.deepEqual(result, { approved: 1, commented: 0 })
    })
  }

  it('the follow-up of a follow-up that was queued after a draft carries the proof, and stands in once its own Comment took the owner off', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(42, 'draft')
    heads[42] = { head: sha(0xe1), users: [OWNER] }
    await headMovePass(r.deps)
    const first = store.claimNext(T0 + 1)
    assert.ok(first)
    store.finish(first.id, 'done', T0 + 2, 1, false, undefined, {
      kind: 'posted',
      reviewId: 4343,
      postedHead: sha(0xe1),
      repositoryId: '5001',
    })
    heads[42] = { head: sha(0xe2), users: [] }
    await headMovePass(r.deps)
    const second = followUps().find((j) => j.headSha === sha(0xe2))
    assert.deepEqual([second?.ownerRequested, second?.requestSpent], [true, true])
  })
})

describe('the stored proof reaches the approval, through the real store and the real functions', () => {
  const REVIEWED = sha(0xa0 + 50)

  async function approvesAfterPush(via: 'user' | 'team'): Promise<void> {
    const r = rig()
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 50,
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
        number: 50,
        headSha: REVIEWED,
        baseSha: sha(0xb1),
        baseRef: 'main',
        title: 'a title',
        author: 'sam-author',
        via,
        state: 'queued',
        source: 'notification',
      },
    )
    const first = store.claimNext(T0 - 50_000)
    assert.ok(first)
    store.finish(first.id, 'done', T0 - 40_000, 1, false, undefined, {
      kind: 'posted',
      reviewId: 4242,
      postedHead: REVIEWED,
      repositoryId: '5001',
    })
    heads[50] = { head: sha(0xee), users: [], teams: via === 'team' ? [] : [] }
    assert.equal((await headMovePass(r.deps)).queued, 0, 'quiet period')
    r.clock.set(T0 + 10 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 1)
    const claimed = store.claimNext(T0 + 10 * MIN + 1)
    assert.ok(claimed)
    assert.equal(claimed.rereview, true)
    const result = await publishes(r.gh, claimed, false)
    assert.deepEqual(result, { approved: 1, commented: 0 })
  }

  it('a requested review, then a push: the follow-up approves on a clean review although the owner is off the list', async () => {
    await approvesAfterPush('user')
  })

  it('the same for a review that was requested through a team', async () => {
    await approvesAfterPush('team')
  })

  it('a job row from before the proof was stored: a plain job is back-filled and approves, a re-review row that cannot prove it queues no follow-up', async () => {
    const path = join(dir, 'v17.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 17)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 17')
    const row = (n: number, rereview: number): void => {
      raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, rereview, asked, created_at, updated_at, outcome, review_id, posted_head, repository_id, outcome_at)
                VALUES ('acme/api', ${n}, '${sha(0xa0 + n)}', '${sha(0xb1)}', 'main', 't', 'sam-author', 'user', 'done', 'search', ${rereview}, 0, 5, 6, 'posted', 4242, '${sha(0xa0 + n)}', '5001', ${T0 - 40_000})`)
    }
    row(51, 0)
    row(52, 1)
    raw.close()
    store.close()
    store = await openWatchStore(path)
    store.patchState({ login: OWNER })
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    heads[51] = { head: sha(0xee), users: [] }
    heads[52] = { head: sha(0xee), users: [] }
    const report = await headMovePass(r.deps)
    assert.equal(report.queued, 1)
    assert.deepEqual(
      followUps()
        .filter((j) => j.headSha === sha(0xee))
        .map((j) => j.number),
      [51],
    )
    const claimed = store.claimNext(T0 + 1)
    assert.ok(claimed)
    assert.equal((await publishes(r.gh, claimed, false)).approved, 1)
  })
})

describe('which job the proof comes from', () => {
  /** A second review on pull request `n`, newer than the first, from a re-review job that carries no proof. */
  function newerWithoutProof(n: number): void {
    speak(n, 'posted')
    const head2 = sha(0xd0 + n)
    store.saveCheck(
      {
        repo: 'acme/api',
        number: n,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0 - 30_000,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number: n,
        headSha: head2,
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
    const claimed = store.claimNext(T0 - 25_000)
    assert.ok(claimed)
    assert.equal(claimed.ownerRequested, false)
    store.finish(claimed.id, 'done', T0 - 20_000, 1, false, undefined, {
      kind: 'posted',
      reviewId: 4444,
      postedHead: head2,
      repositoryId: '5001',
    })
    heads[n] = { head: sha(0xee), users: [OWNER] }
  }

  it('an older requested job and a newer one without the proof: the follow-up has no proof, because the newest outcome decides', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    newerWithoutProof(60)
    assert.equal((await headMovePass(r.deps)).queued, 1)
    const queued = followUps().find((j) => j.headSha === sha(0xee))
    assert.deepEqual([queued?.ownerRequested, queued?.requestSpent], [false, true])
  })

  it('with no proof and the owner off the list, no follow-up is queued at all', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    newerWithoutProof(61)
    heads[61] = { head: sha(0xee), users: [] }
    const report = await headMovePass(r.deps)
    assert.deepEqual(
      [report.queued, followUps().filter((j) => j.headSha === sha(0xee)).length],
      [0, 0],
    )
    assert.equal(
      lines().filter((l) => l.includes('nothing shows the review was yours to ask for')).length,
      1,
    )
    await headMovePass(r.deps)
  })

  it('a record whose job is missing from the read proves nothing', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(62, 'posted')
    heads[62] = { head: sha(0xee), users: [OWNER] }
    const blind = Object.assign(Object.create(store) as WatchStore, {
      listJobs: () => [],
    })
    const report = await headMovePass({ ...r.deps, store: blind })
    assert.equal(report.queued, 1)
    const queued = followUps().find((j) => j.headSha === sha(0xee))
    assert.equal(queued?.ownerRequested, false)
  })

  it('a superseded job is never the source of the proof', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    const id = speak(63, 'posted')
    heads[63] = { head: sha(0xee), users: [OWNER] }
    const jobs = store.listJobs()
    const asSuperseded = Object.assign(Object.create(store) as WatchStore, {
      listJobs: () => jobs.map((j) => (j.id === id ? { ...j, state: 'superseded' as const } : j)),
    })
    const report = await headMovePass({ ...r.deps, store: asSuperseded })
    assert.equal(report.queued, 1)
    assert.equal(followUps().find((j) => j.headSha === sha(0xee))?.ownerRequested, false)
  })

  it('a follow-up from a job that cannot prove the request is not queued while the owner is off the list, and is while they are on it', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    newerWithoutProof(64)
    heads[64] = { head: sha(0xee), users: [] }
    assert.equal((await headMovePass({ ...r.deps, dry: true })).wouldQueue, 0)
    assert.equal((await headMovePass(r.deps)).queued, 0)
    heads[64] = { head: sha(0xee), users: [OWNER] }
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })
})

describe('the setting off', () => {
  it('after a needs-you outcome the re-review is queued at once, with no quiet period and the earlier wording', async () => {
    const r = rig({ onNewCommits: false, quietMinutes: 30 })
    speak(70, 'needs_you')
    heads[70] = { head: sha(0xee), users: [OWNER] }
    assert.equal((await headMovePass(r.deps)).queued, 1)
    assert.ok(lines().includes(QUEUED_LINE))
    assert.ok(!lines().includes(FOLLOW_UP_LINE))
  })

  it('after a draft the pull request is not read and nothing is queued', async () => {
    const r = rig({ onNewCommits: false, quietMinutes: 0 })
    speak(71, 'draft')
    heads[71] = { head: sha(0xee), users: [OWNER] }
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.pulls, report.queued, followUps().length], [0, 0, 0])
  })
})

describe('heads that come and go', () => {
  it('A, B, A, C: the return to the reviewed head queues nothing, and the wait is counted from C alone', async () => {
    const r = rig()
    speak(80, 'posted')
    const reviewed = sha(0xa0 + 80)
    heads[80] = { head: sha(0xe1) }
    await headMovePass(r.deps)
    r.clock.set(T0 + 5 * MIN)
    heads[80] = { head: reviewed }
    assert.equal((await headMovePass(r.deps)).queued, 0, 'back on the reviewed commit')
    r.clock.set(T0 + 6 * MIN)
    heads[80] = { head: sha(0xe2) }
    await headMovePass(r.deps)
    r.clock.set(T0 + 12 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 0, 'six minutes of C is not ten')
    r.clock.set(T0 + 16 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 1)
    assert.deepEqual(
      followUps().map((j) => j.headSha),
      [sha(0xe2)],
    )
  })

  it('a pull request pushed again and again, faster than the quiet period, is never reviewed until it settles', async () => {
    const r = rig()
    speak(81, 'posted')
    let queued = 0
    for (let i = 0; i < 8; i++) {
      r.clock.set(T0 + i * 6 * MIN)
      heads[81] = { head: sha(0xe0 + i) }
      queued += (await headMovePass(r.deps)).queued
    }
    assert.equal(queued, 0)
    r.clock.set(T0 + 7 * 6 * MIN + 10 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })
})

describe('a draft that is still pending, with a quiet period', () => {
  const marker = (head: string): string => `<!-- prowlet:reviewed-head=${head} -->`
  const pending = (head: string): unknown => ({
    id: 4242,
    state: 'PENDING',
    user: { login: OWNER },
    body: `PRowlet found 1 blocking finding.\n\n${marker(head)}`,
  })

  it('waits out the quiet period, is then held while the draft is pending, and is released once it is gone', async () => {
    const reviews: Record<number, unknown[]> = { 90: [pending(sha(0xa0 + 90))] }
    const r = rig({ onNewCommits: true, quietMinutes: 10 }, reviews)
    speak(90, 'draft')
    heads[90] = { head: sha(0xee), users: [OWNER] }
    assert.equal((await headMovePass(r.deps)).queued, 0)
    assert.equal(
      r.gh.paths('/repos/acme/api/pulls/90/reviews').length,
      0,
      'quiet: no reviews read yet',
    )
    r.clock.set(T0 + 10 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 0)
    assert.ok(
      lines().some((l) => l.includes('re-review waits')),
      'held, not dropped',
    )
    reviews[90] = []
    r.clock.set(T0 + 11 * MIN)
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it('after a draft with the owner taken off by hand, no follow-up is queued', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 }, { 91: [] })
    speak(91, 'draft')
    heads[91] = { head: sha(0xee), users: [] }
    timelines[91] = [requestedUser, removedUser]
    assert.equal((await headMovePass(r.deps)).queued, 0)
    assert.ok(lines().some((l) => l.includes('taken off the requested reviewers')))
  })
})

describe('reading every pull request in turn', () => {
  it('with a budget of one pull request per pass, each pull request with an outcome is read in turn', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    const limited = { ...r.deps, limits: { ...NO_LIMITS, pullsPerPass: 1 } }
    for (const n of [100, 101, 102]) {
      speak(n, 'posted')
      heads[n] = { head: sha(0xee), users: [OWNER] }
    }
    const read = (): number[] =>
      [100, 101, 102].filter((n) => r.gh.paths(`/repos/acme/api/pulls/${n}`).length > 0)
    const order: number[] = []
    for (let i = 0; i < 3; i++) {
      r.gh.clear()
      r.clock.set(T0 + i * 1000)
      await headMovePass(limited)
      order.push(...read())
    }
    assert.deepEqual(
      [...order].sort(),
      [100, 101, 102],
      'every pull request was read once in three passes',
    )
    assert.equal(followUps().length, 3)
  })
})

describe('pull requests that cannot be read do not starve the others', () => {
  it('N pull requests that fail to read, with N places per pass, still let a readable one have its turn', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    const limited = { ...r.deps, limits: { ...NO_LIMITS, pullsPerPass: 2 } }
    for (const n of [91, 92, 93]) speak(n, 'posted')
    heads[93] = { head: sha(0xee), users: [OWNER] }
    // one answers 404, one answers with another repository's name (a renamed repository)
    r.gh.on('/repos/acme/api/pulls/91$', json(404, { message: 'Not Found' }))
    r.gh.on('/repos/acme/api/pulls/92$', json(200, pullJson({ number: 92, repo: 'acme/renamed' })))
    const first = await headMovePass(limited)
    assert.equal(first.queued, 0, 'the two that cannot be read take both places')
    r.clock.set(T0 + 1000)
    const second = await headMovePass(limited)
    assert.equal(second.queued, 1, 'the readable one is read on the second pass')
    assert.equal(followUps()[0]?.number, 93)
  })

  it('with one place per pass, a 404 and a renamed repository that come first by never being read do not starve a readable one', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    const limited = { ...r.deps, limits: { ...NO_LIMITS, pullsPerPass: 1 } }
    for (const n of [91, 92, 93]) speak(n, 'posted')
    heads[93] = { head: sha(0xee), users: [OWNER] }
    r.gh.on('/repos/acme/api/pulls/91$', json(404, { message: 'Not Found' }))
    r.gh.on('/repos/acme/api/pulls/92$', json(200, pullJson({ number: 92, repo: 'acme/renamed' })))
    assert.deepEqual(
      store.listOutcomePulls(1, 0, true).map((p) => p.number),
      [91],
      'pull requests never read tie, and the lowest number comes first',
    )
    let queued = 0
    for (let i = 0; i < 3; i++) {
      r.clock.set(T0 + i * 1000)
      queued += (await headMovePass(limited)).queued
    }
    assert.equal(queued, 1, 'the readable pull request is read within three passes')
    assert.equal(followUps()[0]?.number, 93)
  })

  it('a pull request that was read moves behind one that never was', () => {
    speak(96, 'posted')
    speak(97, 'posted')
    assert.deepEqual(
      store.listOutcomePulls(null, 0, true).map((p) => p.number),
      [96, 97],
      'neither read: the lowest number first',
    )
    store.noteRead('acme/api', 96, T0 + 5)
    assert.deepEqual(
      store.listOutcomePulls(null, 0, true).map((p) => p.number),
      [97, 96],
      'the one read now waits behind the one never read',
    )
    assert.deepEqual(
      store.listOutcomePulls(1, 0, true).map((p) => p.number),
      [97],
    )
  })

  it('the turn and the first sight are kept by the repository name without regard to case', () => {
    store.noteRead('ACME/API', 94, T0 + 5)
    assert.equal(
      store.headSeenAt('acme/api', 94, sha(0xee)),
      null,
      'a pull request read but never seen has no head',
    )
    assert.equal(store.noteHeadSeen('Acme/Api', 94, sha(0xee), T0 + 6), T0 + 6)
    assert.equal(store.headSeenAt('acme/API', 94, sha(0xee)), T0 + 6)
    store.noteRead('ACME/api', 94, T0 + 9)
    assert.equal(
      store.headSeenAt('acme/api', 94, sha(0xee)),
      T0 + 6,
      'a read keeps the first sight',
    )
  })

  it('a dry run does not stamp a turn', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(95, 'posted')
    heads[95] = { head: sha(0xee), users: [OWNER] }
    await headMovePass({ ...r.deps, dry: true })
    assert.equal(store.headSeenAt('acme/api', 95, sha(0xee)), null)
    const stamped = store.listOutcomePulls(null, 0, true)
    assert.deepEqual(stamped, [{ repo: 'acme/api', number: 95 }])
  })
})

describe('the owner reviewed by hand after PRowlet spoke', () => {
  const byHand = (n: number, state: string, at = '2026-11-27T20:00:00Z'): unknown => ({
    id: 700 + n,
    user: { login: OWNER },
    state,
    body: 'my own look',
    submitted_at: at,
  })

  for (const state of ['CHANGES_REQUESTED', 'COMMENTED']) {
    it(`no follow-up is queued after a hand review (${state}) that came after PRowlet's Comment`, async () => {
      const reviews: Record<number, unknown[]> = { 110: [ownReview(110), byHand(110, state)] }
      const r = rig({ onNewCommits: true, quietMinutes: 0 }, reviews)
      speak(110, 'posted')
      heads[110] = { head: sha(0xee), users: [] }
      const report = await headMovePass(r.deps)
      assert.deepEqual([report.queued, followUps().length], [0, 0])
      assert.ok(lines().some((l) => l.includes('you reviewed it yourself since')))
    })
  }

  it('a follow-up is queued when the owner has only PRowlet’s own reviews, an approval of it that was dismissed included', async () => {
    const dismissed = {
      ...(ownReview(111, sha(0xa0 + 111), '2026-11-27T19:30:00Z') as object),
      id: 5,
      state: 'DISMISSED',
    }
    const reviews: Record<number, unknown[]> = { 111: [ownReview(111), dismissed] }
    const r = rig({ onNewCommits: true, quietMinutes: 0 }, reviews)
    speak(111, 'posted')
    heads[111] = { head: sha(0xee), users: [] }
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it('an unreadable review list queues nothing and counts the pull request as unchecked', async () => {
    const reviews: Record<number, unknown[]> = { 112: [ownReview(112)] }
    const r = rig({ onNewCommits: true, quietMinutes: 0 }, reviews)
    speak(112, 'posted')
    heads[112] = { head: sha(0xee), users: [] }
    r.gh.on('/repos/acme/api/pulls/112/reviews', json(500, { message: 'x' }))
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, report.unread], [0, 1])
  })

  it('a dry run counts no follow-up either', async () => {
    const reviews: Record<number, unknown[]> = {
      113: [ownReview(113), byHand(113, 'CHANGES_REQUESTED')],
    }
    const r = rig({ onNewCommits: true, quietMinutes: 0 }, reviews)
    speak(113, 'posted')
    heads[113] = { head: sha(0xee), users: [] }
    const report = await headMovePass({ ...r.deps, dry: true })
    assert.deepEqual([report.wouldQueue, lines().length], [0, 0])
  })
})

describe('the carried request down a chain of follow-ups', () => {
  it('a Comment, then a follow-up that ended as a draft, then a push: the next follow-up carries the request and its spent word', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(120, 'posted')
    heads[120] = { head: sha(0xe1), users: [] }
    assert.equal((await headMovePass(r.deps)).queued, 1)
    const first = store.claimNext(T0 + 1)
    assert.ok(first)
    // the follow-up ended as a private draft: the owner is still off the list
    store.finish(first.id, 'done', T0 + 2, 1, false, undefined, {
      kind: 'draft',
      reviewId: 4343,
      postedHead: sha(0xe1),
      repositoryId: '5001',
    })
    r.gh.on('/repos/acme/api/pulls/120/reviews', json(200, [ownReview(120)]))
    heads[120] = { head: sha(0xe2), users: [] }
    r.clock.set(T0 + 1000)
    assert.equal((await headMovePass(r.deps)).queued, 1)
    const second = followUps().find((j) => j.headSha === sha(0xe2))
    assert.deepEqual([second?.ownerRequested, second?.requestSpent], [true, true])
  })

  it('a chain whose request is spent but whose owner reviewed by hand since queues nothing', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(121, 'posted')
    heads[121] = { head: sha(0xe1), users: [] }
    assert.equal((await headMovePass(r.deps)).queued, 1)
    const first = store.claimNext(T0 + 1)
    assert.ok(first)
    store.finish(first.id, 'done', T0 + 2, 1, false, undefined, {
      kind: 'needs_you',
      reviewId: null,
      postedHead: sha(0xe1),
      repositoryId: '5001',
    })
    const byHand = {
      id: 77,
      user: { login: OWNER },
      state: 'CHANGES_REQUESTED',
      body: 'no',
      submitted_at: '2026-11-27T20:30:00Z',
    }
    r.gh.on('/repos/acme/api/pulls/121/reviews', json(200, [ownReview(121), byHand]))
    heads[121] = { head: sha(0xe2), users: [] }
    r.clock.set(T0 + 1000)
    assert.equal((await headMovePass(r.deps)).queued, 0)
    assert.equal(followUps().filter((j) => j.headSha === sha(0xe2)).length, 0)
  })
})

describe('the state the pass read is kept for the window', () => {
  const seen = (n: number) => store.pullSince('acme/api', n).seen

  it('stores open, closed and merged with the time of the read, even when the outcomes are then forgotten', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 10 })
    speak(40, 'posted')
    speak(41, 'posted')
    speak(42, 'posted')
    heads[41] = { state: 'closed' }
    heads[42] = { state: 'closed', merged: true }
    const report = await headMovePass(r.deps)
    assert.equal(report.forgotten, 2)
    assert.deepEqual(
      [40, 41, 42].map((n) => [seen(n)?.state, seen(n)?.stateAt]),
      [
        ['open', T0],
        ['closed', T0],
        ['merged', T0],
      ],
    )
    assert.deepEqual(store.listOutcomes('acme/api', 42), [])
  })

  it('moves a stored state on when a later read says something else, and the head with it', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 10 })
    speak(43, 'approved')
    await headMovePass(r.deps)
    assert.equal(seen(43)?.state, 'open')
    heads[43] = { head: sha(0xee) }
    r.clock.set(T0 + 3 * MIN)
    await headMovePass(r.deps)
    assert.deepEqual(
      [seen(43)?.head, seen(43)?.state, seen(43)?.stateAt],
      [sha(0xee), 'open', T0 + 3 * MIN],
    )
  })

  it('a dry run stores no state', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(44, 'posted')
    await headMovePass({ ...r.deps, dry: true })
    assert.equal(seen(44)?.state ?? null, null)
  })

  it('a read that answers for another repository (a rename or a transfer) writes neither the head nor the state', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(46, 'posted')
    heads[46] = { repo: 'acme/elsewhere', state: 'closed', merged: true, head: sha(0xee) }
    const report = await headMovePass(r.deps)
    assert.equal(report.unread, 1)
    assert.deepEqual(seen(46), { head: '', lastReadAt: T0, state: null, stateAt: null })
    assert.equal(store.headSeenAt('acme/api', 46, sha(0xee)), null)
    assert.deepEqual(store.listOutcomes('acme/api', 46).length, 1, 'and nothing was forgotten')
  })

  it('a pull request that is not read (follow-ups off, a Comment) has no state to say', async () => {
    const r = rig(undefined)
    r.deps.onNewCommits = false
    speak(45, 'posted')
    await headMovePass(r.deps)
    assert.equal(seen(45), null)
  })
})

const requestedTeam = { event: 'review_requested', requested_team: { id: TEAM_CORE } }
const requestedUser = { event: 'review_requested', requested_reviewer: { login: OWNER } }
const removedTeam = { event: 'review_request_removed', requested_team: { id: TEAM_CORE } }
const removedUser = { event: 'review_request_removed', requested_reviewer: { login: OWNER } }
const reviewed = (login: string) => ({ event: 'reviewed', user: { login }, state: 'approved' })
const filler = (n: number) => Array.from({ length: n }, () => ({ event: 'committed' }))

/** What the timeline holds once PRowlet has posted, by how the request went away during the review. */
const TEAMMATE = [requestedTeam, reviewed('team-mate'), reviewed(OWNER)]
const TEAM_REMOVED = [requestedTeam, removedTeam, reviewed(OWNER)]
const OWNER_REMOVED = [requestedUser, removedUser, reviewed(OWNER)]

describe('a push after a Comment, by how the request went away', () => {
  async function pushed(timeline: unknown[] | number, kind: OutcomeKind = 'posted') {
    const r = rig({ onNewCommits: true, quietMinutes: 0 }, kind === 'posted' ? {} : { 60: [] })
    store.patchState({ teamIds: [TEAM_CORE] })
    speak(60, kind)
    heads[60] = { head: sha(0xee), users: [] }
    timelines[60] = timeline
    const memory = { unread: '', dry: '', wait: '' }
    const pass = () => headMovePass({ ...r.deps, memory })
    const report = await pass()
    const reads = () => r.gh.paths('/repos/acme/api/issues/60/timeline').length
    return { r, pass, report, reads, queued: () => followUps().length }
  }
  const taken = () => lines().filter((l) => l?.includes('taken off the requested reviewers'))

  it('a teammate’s review used the request up: the follow-up is queued', async () => {
    assert.equal((await pushed(TEAMMATE)).queued(), 1)
  })

  it('the team taken off by hand: nothing is queued, it is said once and not read again', async () => {
    const t = await pushed(TEAM_REMOVED)
    await t.pass()
    assert.deepEqual([t.queued(), taken().length, t.reads()], [0, 1, 1])
  })

  it('the owner taken off by hand: nothing is queued', async () => {
    assert.equal((await pushed(OWNER_REMOVED)).queued(), 0)
  })

  it('asked again after a removal: queued', async () => {
    const again = [requestedTeam, removedTeam, requestedTeam, reviewed('team-mate')]
    assert.equal((await pushed(again)).queued(), 1)
  })

  it('a removal of somebody else, or of a team the owner is not on, changes nothing', async () => {
    const other = { event: 'review_request_removed', requested_team: { id: 9 } }
    const person = { event: 'review_request_removed', requested_reviewer: { login: 'another' } }
    assert.equal((await pushed([requestedTeam, other, person])).queued(), 1)
  })

  it('reads a timeline of several pages', async () => {
    const t = await pushed([requestedTeam, ...filler(150), removedTeam])
    assert.deepEqual([t.queued(), t.reads()], [0, 2])
  })

  it('a timeline cut short or refused leaves the follow-up queued, as before', async () => {
    const cut = await pushed([requestedTeam, removedTeam, ...filler(600)])
    assert.deepEqual([cut.queued(), cut.reads()], [1, 5])
  })

  it('a refused timeline leaves the follow-up queued, as before', async () => {
    assert.equal((await pushed(403)).queued(), 1)
  })

  it('is not read while the owner is still listed', async () => {
    const r = rig({ onNewCommits: true, quietMinutes: 0 })
    speak(61, 'posted')
    heads[61] = { head: sha(0xee), users: [OWNER] }
    await headMovePass(r.deps)
    assert.equal(r.gh.paths('/repos/acme/api/issues/').length, 0)
  })

  for (const kind of ['draft', 'needs_you'] as const) {
    it(`after a ${kind} outcome: a used-up request queues, a removal by hand does not`, async () => {
      assert.equal((await pushed([requestedTeam, reviewed('team-mate')], kind)).queued(), 1)
    })

    it(`after a ${kind} outcome: a removal by hand queues nothing`, async () => {
      const t = await pushed([requestedTeam, removedTeam], kind)
      await t.pass()
      assert.deepEqual([t.queued(), taken().length, t.reads()], [0, 1, 1])
    })

    it(`after a ${kind} outcome: an unreadable timeline queues nothing and is tried again after an hour`, async () => {
      const t = await pushed(500, kind)
      assert.deepEqual([t.queued(), t.report.unread], [0, 1])
      const reads = t.reads()
      timelines[60] = [requestedTeam, reviewed('team-mate')]
      t.r.clock.set(T0 + 59 * MIN)
      await t.pass()
      assert.deepEqual([t.queued(), t.reads()], [0, reads])
      t.r.clock.set(T0 + 60 * MIN)
      await t.pass()
      assert.equal(t.queued(), 1)
    })
  }

  const claimDeps = (http: FakeGithub, clock: HeadMovePassDeps['clock']) => ({
    http,
    store,
    clock,
    config: { ...DEFAULT_WATCH_CONFIG, allow: 'all' as const },
    retries: DEFAULT_RETRIES,
    limits: NO_LIMITS,
    account: OWNER,
    forgetToken: () => undefined,
  })

  it('a follow-up still waiting is dropped when the owner is taken off by hand meanwhile', async () => {
    const t = await pushed(TEAMMATE)
    timelines[60] = [...TEAMMATE, requestedTeam, removedTeam]
    assert.equal(await claimReviewJob(claimDeps(t.r.gh, t.r.clock)), undefined)
    assert.deepEqual(
      followUps().map((j) => j.state),
      ['dropped'],
    )
  })

  const REMOVED_SINCE = [requestedTeam, removedTeam]

  it('a follow-up the owner asked for is not dropped for a removal', async () => {
    const t = await pushed(TEAMMATE)
    const [job] = followUps()
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 60,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0,
        fingerprint: null,
        detail: null,
      },
      { ...job!, state: 'queued', rereview: true, asked: 1 },
    )
    timelines[60] = REMOVED_SINCE
    assert.equal((await claimReviewJob(claimDeps(t.r.gh, t.r.clock)))?.number, 60)
  })

  it('the follow-up of a request for changes that stands is not dropped for a removal', async () => {
    const t = await pushed(TEAMMATE)
    const [job] = followUps()
    store.logChangeRequest({
      jobId: job!.id,
      repo: 'acme/api',
      number: 60,
      headSha: job!.headSha,
      repositoryId: '5001',
      now: T0,
      findingKeys: ['a|b|c'],
    })
    timelines[60] = REMOVED_SINCE
    const claimed = await claimReviewJob(claimDeps(t.r.gh, t.r.clock))
    assert.deepEqual([claimed?.number, claimed?.commentOnly], [60, 'removed'])
    const sent = await publishes(t.r.gh, followUps()[0]!, false, undefined, claimed?.commentOnly)
    assert.deepEqual(sent, { approved: 0, commented: 1 })
  })

  it('a team taken off while the owner’s teams cannot be listed is no answer, not "not removed"', async () => {
    const r = rig()
    timelines[62] = REMOVED_SINCE
    const owner = { login: OWNER, teamIds: null }
    assert.equal(await requestRemovedByHand(r.gh, 'acme/api', 62, owner), null)
  })

  it('a follow-up still waiting runs when a review used the request up', async () => {
    const t = await pushed(TEAMMATE)
    const claimed = await claimReviewJob(claimDeps(t.r.gh, t.r.clock))
    assert.deepEqual([claimed?.number, claimed?.commentOnly], [60, undefined])
  })

  it('taken off by hand before it began, and the timeline cannot be read whole: it only comments', async () => {
    const t = await pushed([requestedTeam, removedTeam, ...filler(600)])
    const claimed = await claimReviewJob(claimDeps(t.r.gh, t.r.clock))
    assert.deepEqual([claimed?.number, claimed?.commentOnly], [60, 'unread'])
    const sent = await publishes(t.r.gh, followUps()[0]!, false, undefined, claimed?.commentOnly)
    assert.deepEqual(sent, { approved: 0, commented: 1 })
  })
})
