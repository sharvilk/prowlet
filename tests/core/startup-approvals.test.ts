// The start-up step for a review a crash left `reviewing` with an approval record: the approval may be on GitHub, so the
// job must end as an approval the head-move pass watches (and withdraws when the head moves), never go back in the queue
// with nothing looking for it. Real store in memory; the head-move pass is the real one.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { markerFor } from '../../src/core/marker.js'
import { approvalWatchedAtHead } from '../../src/core/approvalHolds.js'
import {
  APPROVAL_UNRECORDED_AT_START_SUMMARY,
  releaseInterruptedReviews,
} from '../../src/core/command-turn.js'
import type { State } from '../../src/core/command-common.js'
import { headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { APPROVAL_RESTART_SUMMARY } from '../../src/core/publishStep.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import type { PostSettings } from '../../src/core/watch-scope.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { clearState } from '../approvalFixtures.js'
import { fakeWriter } from '../fakeWriter.js'
import { FakeGithub, json } from '../fake-github.js'
import { fixedClock } from '../fakes.js'
import { OWNER, pullJson, sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-06T20:00:00Z')
const OLD = sha(0xa1)
const NEW = sha(0xee)
const REPO = 'acme/api'
const NUMBER = 7
const REVIEW_ID = 4007
const SETTINGS: PostSettings = {
  publish: 'post',
  approve: true,
  acceptStaleApproval: false,
  holdForOthers: true,
  approveRequiresFullRead: true,
  loweredHoldsApproval: false,
  refutedHoldsApproval: 'lens',
  skipLabels: [],
  skipAuthors: [],
}

const newStore = (): Promise<WatchStore> => openWatchStore(':memory:')

function queue(store: WatchStore, head: string): number {
  const job: NewJob = {
    repo: REPO,
    number: NUMBER,
    headSha: head,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: 'a pull request',
    author: 'sam-author',
    via: 'user',
    state: 'queued',
    source: 'notification',
  }
  store.saveCheck(
    {
      repo: REPO,
      number: NUMBER,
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
  return store.listJobs(['queued']).find((j) => j.headSha === head)!.id
}

/** A job claimed and left `reviewing` at `head` with its approval record written, as a crash between record and outcome leaves it. */
function crashedApproving(store: WatchStore, head = OLD): number {
  const id = queue(store, head)
  const claimed = store.claimNext(T0 - 50_000)
  assert.equal(claimed?.id, id)
  store.logApproval(REPO, NUMBER, head, T0 - 40_000)
  return id
}

/**
 * The pull request has an outcome of `kind` at OLD, the owner asks again, and that re-review is killed after its
 * approval record: the same job row is `reviewing` and still carries the earlier outcome.
 */
function askedAgainAndCrashed(store: WatchStore, kind: 'needs_you' | 'posted'): number {
  const id = queue(store, OLD)
  assert.equal(store.claimNext(T0 - 70_000)?.id, id)
  store.finish(id, 'done', T0 - 65_000, 0, false, undefined, {
    kind,
    reviewId: kind === 'needs_you' ? null : 3001,
    postedHead: OLD,
    repositoryId: '5001',
  })
  assert.equal(
    store.requestReview(REPO, NUMBER, T0 - 60_000, { head: OLD, answer: 'gone' }),
    'again',
  )
  assert.equal(store.claimNext(T0 - 50_000)?.id, id)
  store.logApproval(REPO, NUMBER, OLD, T0 - 40_000)
  return id
}

function start(store: WatchStore): void {
  const state = {
    config: { schedule: { timeZone: 'UTC' } },
    store,
    context: { ports: { clock: fixedClock(T0) } },
  } as unknown as Pick<State, 'store' | 'context'> & {
    config: { schedule: Pick<State['config']['schedule'], 'timeZone'> }
  }
  releaseInterruptedReviews(state)
}

const approvedReview = {
  id: REVIEW_ID,
  state: 'APPROVED',
  user: { login: OWNER },
  body: `Approved by PRowlet: no blocking findings.\n\n${markerFor(OLD)}`,
}

/** The real head-move pass over the store, with the pull request's head moved to NEW and the approval on GitHub. */
async function movedHead(store: WatchStore) {
  const gh = new FakeGithub()
  const w = fakeWriter()
  gh.on(`/repos/acme/api/pulls/${NUMBER}`, (p) => {
    if (p.includes('/reviews')) return json(200, [approvedReview])
    return json(200, pullJson({ number: NUMBER, head: NEW, users: [OWNER] }))
  })
  const deps: HeadMovePassDeps = {
    http: gh,
    store,
    clock: fixedClock(T0),
    dry: false,
    account: OWNER,
    limits: NO_LIMITS,
    memory: { unread: '', dry: '', wait: '' },
    approval: {
      writer: () => w.writer,
      readState: () => Promise.resolve(clearState(OLD)),
      readSettings: () => Promise.resolve(SETTINGS),
      sleep: () => Promise.resolve(),
    },
  }
  store.patchState({ login: OWNER })
  const report = await headMovePass(deps)
  return { report, w }
}

const summaries = (store: WatchStore): string[] => store.listRecent(50).map((n) => n.summary ?? '')

async function assertWithdrawn(store: WatchStore): Promise<void> {
  const { report, w } = await movedHead(store)
  assert.equal(report.withdrawn, 1)
  assert.deepEqual(
    w.dismissed().map((d) => [d.number, d.reviewId]),
    [[NUMBER, REVIEW_ID]],
  )
}

describe('a review a crash left with an approval record at start-up', () => {
  it('no pin, but the pull request has an outcome that carries the id: watched, and withdrawn when the head moves', async () => {
    const store = await newStore()
    const earlier = queue(store, sha(0xa0))
    assert.equal(store.claimNext(T0 - 70_000)?.id, earlier)
    store.finish(earlier, 'done', T0 - 65_000, 0, false, undefined, {
      kind: 'needs_you',
      reviewId: null,
      postedHead: sha(0xa0),
      repositoryId: '5001',
    })
    const id = crashedApproving(store)
    assert.equal(store.getPin(REPO), null)
    start(store)
    assert.equal(store.listJobs().find((j) => j.id === id)?.state, 'done')
    assert.deepEqual(
      store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.kind, h.headSha, h.repositoryId]),
      [['unconfirmed', OLD, '5001']],
    )
    assert.ok(summaries(store).includes(APPROVAL_RESTART_SUMMARY))
    await assertWithdrawn(store)
    store.close()
  })

  it('no pin and no id anywhere: left out of the queue, one needs-you notice and one event, no hold', async () => {
    const store = await newStore()
    const id = crashedApproving(store)
    start(store)
    const job = store.listJobs().find((j) => j.id === id)
    assert.equal(job?.state, 'failed')
    assert.deepEqual(summaries(store), [APPROVAL_UNRECORDED_AT_START_SUMMARY])
    assert.deepEqual(
      store.listEvents(50).map((e) => e.kind),
      ['review_failed'],
    )
    assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
    store.close()
  })

  it('a needs-you outcome at the same head does not count as watched: finished as unconfirmed, withdrawn when the head moves', async () => {
    const store = await newStore()
    store.pinRepository(REPO, '5001', T0 - 100_000)
    const id = askedAgainAndCrashed(store, 'needs_you')
    start(store)
    assert.equal(store.listJobs().find((j) => j.id === id)?.state, 'done')
    assert.deepEqual(
      store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.jobId, h.kind]),
      [[id, 'unconfirmed']],
    )
    assert.equal(approvalWatchedAtHead(store, REPO, NUMBER, OLD), true)
    await assertWithdrawn(store)
    store.close()
  })

  it('a Comment (posted) outcome at the same head does not count either', async () => {
    const store = await newStore()
    store.pinRepository(REPO, '5001', T0 - 100_000)
    const id = askedAgainAndCrashed(store, 'posted')
    start(store)
    assert.deepEqual(
      store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.jobId, h.kind]),
      [[id, 'unconfirmed']],
    )
    store.close()
  })

  it('a finish that throws: the job is not requeued, the owner gets one notice and the log one event, and the start goes on', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const failing = new Proxy(real, {
      get(target, prop) {
        if (prop === 'finish') {
          return (jobId: number, state: string, ...rest: unknown[]) => {
            if (state === 'done') throw new Error('disk full')
            return (target.finish as (...a: unknown[]) => unknown)(jobId, state, ...rest)
          }
        }
        const value = Reflect.get(target, prop) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    start(failing)
    assert.equal(
      real.listJobs().find((j) => j.id === id)?.state,
      'failed',
      'not put back in the queue',
    )
    assert.deepEqual(real.listJobs(['queued']), [])
    assert.deepEqual(summaries(real), [APPROVAL_UNRECORDED_AT_START_SUMMARY])
    assert.deepEqual(
      real.listEvents(50).map((e) => e.kind),
      ['review_failed'],
    )
    real.close()
  })

  it('even when no job can be finished at all, the start still goes on', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    crashedApproving(real)
    const broken = new Proxy(real, {
      get(target, prop) {
        if (prop === 'finish') {
          return () => {
            throw new Error('disk full')
          }
        }
        const value = Reflect.get(target, prop) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    assert.doesNotThrow(() => start(broken))
    real.close()
  })

  it('an approval already watched at that head is not doubled: no hold, no notice, no event of its own', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = queue(real, OLD)
    real.claimNext(T0 - 70_000)
    real.finish(id, 'done', T0 - 65_000, 0, false, undefined, {
      kind: 'approved',
      reviewId: REVIEW_ID,
      postedHead: OLD,
      repositoryId: '5001',
    })
    real.logApproval(REPO, NUMBER, OLD, T0 - 65_000)
    assert.equal(approvalWatchedAtHead(real, REPO, NUMBER, OLD), true)
    const job = real.listJobs().find((j) => j.id === id)!
    const sees = new Proxy(real, {
      get(target, prop) {
        if (prop === 'listJobs') {
          return (states?: string[]) =>
            states?.[0] === 'reviewing' ? [{ ...job, state: 'reviewing' }] : []
        }
        const value = Reflect.get(target, prop) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const notices = summaries(real)
    start(sees)
    assert.deepEqual(real.listOpenApprovalHolds(REPO, NUMBER), [])
    assert.deepEqual(summaries(real), notices)
    assert.deepEqual(real.listEvents(50), [])
    real.close()
  })

  it('a hold that may be live at that head counts as watched; a settled approval does not', async () => {
    const store = await newStore()
    store.pinRepository(REPO, '5001', T0 - 100_000)
    const id = askedAgainAndCrashed(store, 'needs_you')
    assert.equal(
      approvalWatchedAtHead(store, REPO, NUMBER, OLD),
      false,
      'a needs-you outcome is not watched',
    )
    start(store)
    assert.equal(approvalWatchedAtHead(store, REPO, NUMBER, OLD), true, 'the unconfirmed hold is')
    assert.equal(approvalWatchedAtHead(store, REPO, NUMBER, NEW), false, 'another head is not')
    store.settleApprovalHold(id, T0)
    assert.equal(approvalWatchedAtHead(store, REPO, NUMBER, OLD), false, 'a settled hold is not')
    store.close()
  })
})
