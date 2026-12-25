// What follows a review of the owner's own pull request: its new commits, and switching `own_pull_requests` off.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { claimReviewJob } from '../../src/core/watcher.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { config, ownRig } from '../ownRig.js'
import type { OwnRig, Pull } from '../ownRig.js'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

const rig = (): OwnRig => ownRig(() => store)
const tail = (head: string): string => head.slice(-3)

/** An own pull request opened after the key was on, found, waited for and reviewed. */
async function reviewed(r: OwnRig, posted = false, number = 1): Promise<Pull> {
  await r.pass(0)
  const pull = r.open(number, true, { createdAt: r.clock.now() + 3 * 60_000 })
  await r.pass()
  await r.pass(1)
  await r.pass(11)
  const job = await r.claim()
  assert.equal(job?.number, number)
  r.finish(job as ReviewJob, posted)
  return pull
}

/** Passes until a head pushed now has been quiet long enough. */
async function quiet(r: OwnRig): Promise<void> {
  await r.pass(1)
  await r.pass(11)
}

describe('new commits on a reviewed pull request of the owner’s own', () => {
  for (const posted of [false, true]) {
    it(`give one follow-up on the newest commit, after the quiet period (${posted ? 'post' : 'private'})`, async () => {
      const r = rig()
      r.state.watch = config(posted ? 'post' : 'private')
      const pull = await reviewed(r, posted)
      const first = tail(pull.head)
      r.push(pull)
      await r.pass(1)
      r.push(pull)
      await r.pass(5)
      const last = tail(r.push(pull))
      await r.pass(1)
      await r.pass(8)
      assert.deepEqual(r.jobs(1), [`${first} done`], 'not quiet for long enough yet')
      await r.pass(3)
      await r.pass()
      assert.deepEqual(r.jobs(1), [`${first} done`, `${last} queued`])
      const job = store.listJobs(['queued'])[0]
      assert.deepEqual(
        [job?.rereview, job?.promoted, job?.ownerRequested, job?.requestSpent],
        [true, false, false, false],
      )
      assert.deepEqual(r.gh.paths('/repos/acme/api/pulls/1/reviews'), [])
      assert.equal((await r.claim())?.headSha, pull.head)
    })
  }

  it('are not read with on_new_commits off, or with the key off', async () => {
    const r = rig()
    const pull = await reviewed(r)
    r.state.onNewCommits = false
    r.push(pull)
    await quiet(r)
    assert.equal(r.jobs(1).length, 1)
    r.state.onNewCommits = true
    r.state.watch = config('off')
    await quiet(r)
    assert.equal(r.jobs(1).length, 1)
  })

  it('wait while it is a draft or carries a skip label, and are read once it does not', async () => {
    const r = rig()
    const pull = await reviewed(r)
    r.push(pull)
    pull.labels = ['no-ai-review']
    await quiet(r)
    assert.equal(r.jobs(1).length, 1, 'nothing is queued that the claim would only drop')
    pull.labels = []
    pull.draft = true
    await quiet(r)
    assert.equal(r.jobs(1).length, 1)
    pull.draft = false
    await quiet(r)
    assert.equal(r.jobs(1).length, 2)
  })

  it('raise no needs-you notice, whatever the pass cannot tell', async () => {
    const r = rig()
    await r.pass(0)
    r.open(1, true, { createdAt: r.clock.now() + 3 * 60_000 })
    await r.pass()
    await r.pass(1)
    await r.pass(11)
    const job = (await r.claim()) as ReviewJob
    // a record of a repository this pull request is no longer in: the pass cannot say what changed
    store.finish(job.jobId, 'done', r.clock.now(), 1, false, undefined, {
      kind: 'needs_you',
      reviewId: null,
      postedHead: job.headSha,
      repositoryId: '9999',
    })
    await quiet(r)
    assert.equal(store.listPullNotifications('acme/api', 1, 10).length, 0)
  })

  it('made while a review is under way are not put aside, and are read after it', async () => {
    const r = rig()
    await r.pass(0)
    const pull = r.open(1, true, { createdAt: r.clock.now() - 60 * 60_000 })
    await r.pass()
    await r.pass()
    const waiting = store.listJobs(['backlog'])[0]
    store.promoteBacklog(waiting?.repo ?? '', waiting?.number ?? 0, r.clock.now())
    const job = (await r.claim()) as ReviewJob
    const last = tail(r.push(pull))
    await r.pass()
    await r.pass()
    assert.equal(r.jobs(1).length, 1, 'nothing is decided while it runs')
    r.finish(job)
    await quiet(r)
    await r.pass()
    assert.deepEqual(r.jobs(1), [`${tail(job.headSha)} done`, `${last} queued`])
  })
})

describe('a colleague’s follow-up in its quiet period', () => {
  it('is noted, so that an own review is held back before it is queued', async () => {
    const r = rig()
    r.state.watch = config('private')
    await r.pass(0)
    const theirs = r.open(2, false, { createdAt: r.clock.now() + 3 * 60_000 })
    await r.pass()
    await r.pass(11)
    const job = await r.claim()
    assert.equal(job?.number, 2)
    if (job !== undefined) r.finish(job, true)
    assert.equal(store.getState().followUpReadyAt, null)
    r.push(theirs)
    await r.pass(1)
    assert.equal(store.getState().followUpReadyAt, r.clock.now() + r.state.quietMinutes * 60_000)
  })
})

describe('switching own_pull_requests off', () => {
  const two = (api: string, web: string) =>
    config(undefined, {
      'acme/api': { own_pull_requests: api },
      'acme/web': { own_pull_requests: web },
    })
  const states = (): string[] =>
    store
      .listJobs()
      .map((j) => `${j.repo}#${j.number} ${j.state}`)
      .sort()

  it('drops the own jobs that wait in that repository, and nothing else', async () => {
    const r = rig()
    r.state.watch = two('private', 'private')
    await r.pass(0)
    const later = () => ({ createdAt: r.clock.now() + 3 * 60_000 })
    r.open(1, true, later())
    r.open(2, true, { ...later(), repo: 'acme/web' })
    r.open(3, false)
    r.open(4, true, { createdAt: r.clock.now() - 60 * 60_000 })
    r.open(5, true, later())
    r.open(6, true, later())
    await r.pass()
    await r.pass(11)
    await r.pass()
    const five = store.listJobs().find((j) => j.number === 5)
    store.requestReview(five?.repo ?? '', 5, r.clock.now(), undefined, true)
    const six = store.listJobs().find((j) => j.number === 6)
    const running = store.claimNext(
      r.clock.now(),
      store
        .listJobs()
        .filter((j) => j.id !== six?.id)
        .map((j) => j.id),
    )
    assert.equal(running?.number, 6)
    r.state.watch = two('off', 'private')
    await r.pass()
    assert.deepEqual(states(), [
      'acme/api#1 dropped',
      'acme/api#3 queued',
      'acme/api#4 dropped',
      'acme/api#5 queued',
      'acme/api#6 reviewing',
      'acme/web#2 queued',
    ])
  })

  it('and on again puts what was waiting, and reviewed ones with new commits, in the backlog', async () => {
    const r = rig()
    const pull = await reviewed(r)
    const first = tail(pull.head)
    r.open(2, true, { createdAt: r.clock.now() + 3 * 60_000 })
    const second = tail(r.push(pull))
    await quiet(r)
    r.state.watch = config('off')
    await r.pass()
    assert.deepEqual(r.jobs(1), [`${first} done`, `${second} dropped`])
    r.state.watch = config('private')
    await quiet(r)
    await r.pass()
    assert.deepEqual(r.jobs(1), [`${first} done`, `${second} backlog`])
    assert.match(r.jobs(2).join(), /^\w+ backlog$/)
    assert.equal(await r.claim(), undefined)
    // one click, and it is followed like any again
    const waiting = store.listJobs(['backlog']).find((j) => j.number === 1)
    store.promoteBacklog(waiting?.repo ?? '', waiting?.number ?? 0, r.clock.now())
    const job = (await claimReviewJob({
      http: r.gh,
      store,
      clock: r.clock,
      config: r.state.watch,
      retries: { claimAttempts: 3, readAttempts: 3 },
      limits: { claimSweepJobs: null, confirmationsPerPass: null },
      account: 'riley-owner',
      forgetToken: () => {},
    })) as ReviewJob
    r.finish(job)
    r.push(pull)
    await quiet(r)
    assert.equal(store.listJobs(['queued']).length, 1)
  })
})

describe('what a job of the owner’s own says of how it was asked for', () => {
  it('claims no request: nobody can ask the owner to review their own', async () => {
    const r = rig()
    await r.pass(0)
    r.open(1, true, { createdAt: r.clock.now() + 3 * 60_000 })
    r.open(2, false)
    await r.pass()
    await r.pass()
    assert.deepEqual(
      store
        .listJobs()
        .sort((a, b) => a.number - b.number)
        .map((j) => j.ownerRequested),
      [false, true],
    )
  })
})
