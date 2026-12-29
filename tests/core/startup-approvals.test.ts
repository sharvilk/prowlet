// The start-up step for a review a crash left `reviewing` with an approval record: the approval may be on GitHub, so the
// job must end as an approval the head-move pass watches (and withdraws when the head moves), never go back in the queue
// with nothing looking for it. Real store in memory; the head-move pass is the real one.

import { DEFAULT_REQUEST_LEVELS } from '../../src/core/changeRequest.js'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { markerFor } from '../../src/core/marker.js'
import { approvalWatchedAtHead } from '../../src/core/approvalHolds.js'
import { releaseInterruptedReviews, unrecordedSummary } from '../../src/core/command-turn.js'
import {
  APPROVAL_UNRECORDED_REASON,
  APPROVAL_UNTOLD_REASON,
  failureSentence,
  shortSha,
} from '../../src/core/history.js'
import type { State } from '../../src/core/command-common.js'
import type { UnrecordedApproval } from '../../src/core/ports.js'
import { needsYouNotification } from '../../src/core/notifications.js'
import { headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { APPROVAL_RESTART_SUMMARY } from '../../src/core/publishStep.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import type { PostSettings } from '../../src/core/watch-scope.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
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
  noteAsideHoldsApproval: true,
  refutedHoldsApproval: 'lens',
  approvalMode: 'balanced',
  requestChanges: false,
  requestLevels: DEFAULT_REQUEST_LEVELS,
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
 * The pull request has an outcome of `kind` at OLD (a Comment is one whose approval was held back, so it has a `held`
 * hold), the owner asks again (which settles that hold and reuses the same job row), and the re-review is killed after
 * its approval record: the job is `reviewing`, still carrying the earlier outcome and the settled hold.
 */
function askedAgainAndCrashed(store: WatchStore, kind: 'needs_you' | 'posted'): number {
  const id = queue(store, OLD)
  assert.equal(store.claimNext(T0 - 70_000)?.id, id)
  store.finish(id, 'done', T0 - 65_000, 0, false, undefined, {
    kind,
    reviewId: kind === 'needs_you' ? null : 3001,
    postedHead: OLD,
    repositoryId: '5001',
    ...(kind === 'posted' ? { holdsApproval: true as const } : {}),
  })
  assert.deepEqual(
    store.listOpenApprovalHolds(REPO, NUMBER).map((h) => h.kind),
    kind === 'posted' ? ['held'] : [],
  )
  assert.equal(
    store.requestReview(REPO, NUMBER, T0 - 60_000, { head: OLD, answer: 'gone' }),
    'again',
  )
  assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [], 'the ask settled the old hold')
  assert.equal(store.claimNext(T0 - 50_000)?.id, id)
  store.logApproval(REPO, NUMBER, OLD, T0 - 40_000)
  return id
}

function start(store: WatchStore): UnrecordedApproval[] {
  const state = {
    config: { schedule: { timeZone: 'UTC' } },
    store,
    context: { ports: { clock: fixedClock(T0) } },
  } as unknown as Pick<State, 'store' | 'context'> & {
    config: { schedule: Pick<State['config']['schedule'], 'timeZone'> }
  }
  return releaseInterruptedReviews(state)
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
      readNoteIds: () => Promise.resolve(new Set<string>()),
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

/** A store whose named methods are replaced; every other method is the real one. */
type Original = (...a: unknown[]) => unknown

function wrapped(
  real: WatchStore,
  over: Record<string, (original: Original, ...a: unknown[]) => unknown>,
): WatchStore {
  return new Proxy(real, {
    get(target, prop) {
      if (typeof prop === 'string' && prop in over) {
        const replace = over[prop]!
        const original = (Reflect.get(target, prop) as Original).bind(target)
        return (...a: unknown[]) => replace(original, ...a)
      }
      const value = Reflect.get(target, prop) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const boom = (): never => {
  throw new Error('disk full')
}

/** An outcome of the pull request at another head, so the pull request carries a repository id. */
function outcomeAt(store: WatchStore, head: string, repositoryId: string, at: number): void {
  const id = queue(store, head)
  assert.equal(store.claimNext(at)?.id, id)
  store.finish(id, 'done', at + 1, 0, false, undefined, {
    kind: 'needs_you',
    reviewId: null,
    postedHead: head,
    repositoryId,
  })
}

const eventDetails = (store: WatchStore): string[] => store.listEvents(50).map((e) => e.detail)

function assertTold(store: WatchStore, id: number): void {
  assert.equal(store.listJobs().find((j) => j.id === id)?.state, 'failed')
  const notices = store.listRecent(50)
  assert.equal(notices.length, 1)
  const summary = notices[0]?.summary ?? ''
  assert.equal(summary, unrecordedSummary(OLD))
  assert.ok(summary.includes(shortSha(OLD)), summary)
  assert.ok(summary.includes('dismiss PRowlet'), summary)
  assert.equal(notices[0]?.repo, REPO)
  assert.equal(notices[0]?.number, NUMBER)
  assert.equal(notices[0]?.kind, 'needs_you')
  assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
  assert.deepEqual(store.listJobs(['queued', 'reviewing']), [])
}

describe('a review a crash left with an approval record at start-up', () => {
  it('no pin, and the outcomes of the pull request agree on the id: watched, and withdrawn when the head moves', async () => {
    const store = await newStore()
    outcomeAt(store, sha(0xa0), '5001', T0 - 90_000)
    outcomeAt(store, sha(0xa2), '5001', T0 - 80_000)
    const id = crashedApproving(store)
    assert.equal(store.getPin(REPO), null)
    assert.deepEqual(start(store), [])
    assert.equal(store.listJobs().find((j) => j.id === id)?.state, 'done')
    assert.deepEqual(
      store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.kind, h.headSha, h.repositoryId]),
      [['unconfirmed', OLD, '5001']],
    )
    assert.ok(summaries(store).includes(APPROVAL_RESTART_SUMMARY))
    await assertWithdrawn(store)
    store.close()
  })

  it('no pin, and the outcomes carry different ids: not guessed; the owner is told and the job is not queued', async () => {
    const store = await newStore()
    outcomeAt(store, sha(0xa0), '4001', T0 - 90_000)
    outcomeAt(store, sha(0xa2), '5001', T0 - 80_000)
    const id = crashedApproving(store)
    const unrecorded = start(store)
    assert.deepEqual(unrecorded, [
      { jobId: id, pull: `${REPO}#${NUMBER}`, head: shortSha(OLD), closed: true, notified: true },
    ])
    assert.equal(store.listJobs().find((j) => j.id === id)?.state, 'failed')
    assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
    assert.ok(summaries(store).includes(unrecordedSummary(OLD)))
    store.close()
  })

  it('no pin and no id anywhere: failed with its own reason, one notice naming the pull request and commit, one true event', async () => {
    const store = await newStore()
    const id = crashedApproving(store)
    start(store)
    assertTold(store, id)
    assert.equal(
      failureSentence(store.listJobs().find((j) => j.id === id)?.failure ?? null),
      failureSentence(APPROVAL_UNRECORDED_REASON),
    )
    assert.ok(failureSentence(APPROVAL_UNRECORDED_REASON).includes('cannot watch that approval'))
    assert.deepEqual(
      store.listEvents(50).map((e) => [e.kind, e.detail.endsWith('the owner was told')]),
      [['review_failed', true]],
    )
    store.close()
  })

  it('a needs-you outcome at the same head does not count as watched: unconfirmed, withdrawn when the head moves', async () => {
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

  it('a held Comment at the same head (its hold settled by the ask) does not count either: the job gets a live unconfirmed hold and is withdrawn when the head moves', async () => {
    const store = await newStore()
    store.pinRepository(REPO, '5001', T0 - 100_000)
    const id = askedAgainAndCrashed(store, 'posted')
    start(store)
    assert.deepEqual(
      store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.jobId, h.kind]),
      [[id, 'unconfirmed']],
      'the settled hold of the earlier Comment does not stand in for the new one',
    )
    assert.equal(approvalWatchedAtHead(store, REPO, NUMBER, OLD), true)
    await assertWithdrawn(store)
    store.close()
  })

  it('a finish that fails once is tried again in the same start and ends watched', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    let calls = 0
    const flaky = wrapped(real, {
      finish(original, ...a) {
        calls++
        if (calls === 1) boom()
        return original(...a)
      },
    })
    assert.deepEqual(start(flaky), [])
    assert.equal(calls, 2)
    assert.equal(real.listJobs().find((j) => j.id === id)?.state, 'done')
    assert.deepEqual(
      real.listOpenApprovalHolds(REPO, NUMBER).map((h) => h.kind),
      ['unconfirmed'],
    )
    real.close()
  })

  it('a finish that keeps failing: closed with the notice, not queued, one true event', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const failing = wrapped(real, {
      finish(original, jobId, state, ...rest) {
        if (state === 'done') boom()
        return original(jobId, state, ...rest)
      },
    })
    start(failing)
    assertTold(real, id)
    assert.deepEqual(
      real.listEvents(50).map((e) => e.detail.endsWith('the owner was told')),
      [true],
    )
    real.close()
  })

  it('when only a notice-less finish works: closed without the notice, and the event says so', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const failing = wrapped(real, {
      finish(original, jobId, state, now, findings, dry, notification, ...rest) {
        if (notification !== undefined) boom()
        return original(jobId, state, now, findings, dry, notification, ...rest)
      },
    })
    const unrecorded = start(failing)
    assert.deepEqual(unrecorded, [
      { jobId: id, pull: `${REPO}#${NUMBER}`, head: shortSha(OLD), closed: true, notified: false },
    ])
    assert.equal(real.listJobs().find((j) => j.id === id)?.state, 'failed')
    assert.deepEqual(real.listRecent(50), [], 'no notice could be written')
    assert.deepEqual(
      real
        .listEvents(50)
        .map((e) => e.detail.includes('the notice to the owner could not be written')),
      [true],
    )
    real.close()
  })

  it('when nothing can be written the job is left claimed, never queued, the event says so, and the start goes on', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const broken = wrapped(real, { finish: boom })
    const unrecorded = start(broken)
    assert.deepEqual(unrecorded, [
      { jobId: id, pull: `${REPO}#${NUMBER}`, head: shortSha(OLD), closed: false, notified: false },
    ])
    assert.equal(
      real.listJobs().find((j) => j.id === id)?.state,
      'reviewing',
      'not put back in the queue',
    )
    assert.deepEqual(real.listJobs(['queued']), [])
    assert.deepEqual(
      real.listEvents(50).map((e) => e.detail.includes('stays claimed')),
      [true],
    )
    // the next start, with a working store, finishes it as a watched approval
    assert.deepEqual(start(real), [])
    assert.equal(real.listJobs().find((j) => j.id === id)?.state, 'done')
    real.close()
  })

  it('even the event log failing does not stop the start', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    crashedApproving(real)
    const broken = wrapped(real, { finish: boom, addEvent: boom })
    assert.doesNotThrow(() => start(broken))
    real.close()
  })

  it('a read that fails after the record is known takes the could-not-record path', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const unreadable = wrapped(real, { listOutcomes: boom })
    start(unreadable)
    assertTold(real, id)
    real.close()
  })

  it('a job with no approval record is put back in the queue exactly as before', async () => {
    const store = await newStore()
    store.pinRepository(REPO, '5001', T0 - 100_000)
    const id = queue(store, OLD)
    assert.equal(store.claimNext(T0 - 50_000)?.id, id)
    assert.deepEqual(start(store), [])
    assert.equal(store.listJobs().find((j) => j.id === id)?.state, 'queued')
    assert.deepEqual(store.listRecent(50), [])
    assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
    assert.deepEqual(eventDetails(store), ['1 interrupted review put back in the queue'])
    store.close()
  })

  it('an approval already watched at that head is not doubled: the job goes back, with no second hold or notice', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-startup-'))
    const path = join(folder, 'state.db')
    const store = await openWatchStore(path)
    try {
      store.pinRepository(REPO, '5001', T0 - 100_000)
      const id = queue(store, OLD)
      store.claimNext(T0 - 70_000)
      store.logApproval(REPO, NUMBER, OLD, T0 - 66_000)
      store.finish(id, 'done', T0 - 65_000, 0, false, undefined, {
        kind: 'approved',
        reviewId: REVIEW_ID,
        postedHead: OLD,
        repositoryId: '5001',
      })
      // the same job found `reviewing` again with an approved, unsettled outcome for its head
      const sqlite = await loadSqlite()
      const db = new sqlite.DatabaseSync(path)
      try {
        db.exec(`UPDATE jobs SET state = 'reviewing'`)
      } finally {
        db.close()
      }
      assert.equal(approvalWatchedAtHead(store, REPO, NUMBER, OLD), true)
      const before = summaries(store)
      assert.deepEqual(start(store), [])
      assert.equal(store.listJobs().find((j) => j.id === id)?.state, 'queued')
      assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
      assert.deepEqual(summaries(store), before)
      assert.deepEqual(eventDetails(store), ['1 interrupted review put back in the queue'])
    } finally {
      store.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('a hold that may be live at that head counts as watched; a settled one and another head do not', async () => {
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

  it('a read error that is not the store’s own validation error takes the told path, not the queue', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const locked = wrapped(real, {
      approvalLogged: () => {
        throw new Error('database is locked')
      },
    })
    start(locked)
    assertTold(real, id)
    real.close()
  })

  it('the store’s own validation error proves there is no record: the job goes back', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const invalid = wrapped(real, {
      approvalLogged: () => {
        throw Object.assign(new Error('the head must be 40 lower-case hex characters'), {
          name: 'StoreError',
        })
      },
    })
    start(invalid)
    assert.equal(real.listJobs().find((j) => j.id === id)?.state, 'queued')
    assert.deepEqual(real.listRecent(50), [])
    assert.deepEqual(eventDetails(real), ['1 interrupted review put back in the queue'])
    real.close()
  })

  it('a job closed without its notice gets the notice at the next start, once', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const noNotice = wrapped(real, {
      finish(original, jobId, state, now, findings, dry, notification, ...rest) {
        if (notification !== undefined) boom()
        return original(jobId, state, now, findings, dry, notification, ...rest)
      },
    })
    start(noNotice)
    assert.deepEqual(real.listRecent(50), [])
    const second = start(real)
    assert.deepEqual(second, [
      { jobId: id, pull: `${REPO}#${NUMBER}`, head: shortSha(OLD), closed: true, notified: true },
    ])
    assert.deepEqual(summaries(real), [unrecordedSummary(OLD)])
    assert.deepEqual(start(real), [], 'not written again')
    assert.equal(real.listRecent(50).length, 1)
    real.close()
  })

  it('a job left claimed keeps its count on the day, and is not put back', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const stuck = crashedApproving(real)
    const day = new Date(T0 - 50_000).toISOString().slice(0, 10)
    real.addReviews(day, 1)
    start(wrapped(real, { finish: boom }))
    assert.equal(real.listJobs().find((j) => j.id === stuck)?.state, 'reviewing')
    assert.equal(real.reviewsOn(day), 1, 'the review ran, so it stays counted')
    real.close()
  })

  it('a job put back gives its count back', async () => {
    const real = await newStore()
    const id = queue(real, OLD)
    assert.equal(real.claimNext(T0 - 50_000)?.id, id)
    const day = new Date(T0 - 50_000).toISOString().slice(0, 10)
    real.addReviews(day, 1)
    start(real)
    assert.equal(real.reviewsOn(day), 0)
    real.close()
  })

  it('a notice that was written and later pruned is not written again: told is recorded on the job', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    start(wrapped(real, { getPin: () => null }))
    assert.equal(real.listJobs().find((j) => j.id === id)?.failure, APPROVAL_UNRECORDED_REASON)
    const [notice] = real.listRecent(50)
    assert.ok(notice)
    real.markSent(notice.id, T0)
    // seen handled, so the inbox no longer lists it and the cap may prune it
    real.markTouched(notice.id, T0 + 1)
    real.setRetention({ historyRowsKept: null, notificationsKept: 1 })
    for (const n of [1, 2]) {
      const other = real.raiseNotification({
        ...needsYouNotification(
          { jobId: 900 + n, repo: 'acme/other', number: n, headSha: sha(0xc0 + n), title: 'other' },
          'other notice',
          T0 + n,
          false,
        ),
      })
      assert.ok(other !== null)
      real.markSent(other, T0 + n)
    }
    assert.equal(
      real.listRecent(50).some((n) => n.id === notice.id),
      false,
      'the first notice was pruned',
    )
    const before = real.listRecent(50).length
    assert.deepEqual(start(real), [])
    assert.equal(real.listRecent(50).length, before, 'nothing is raised again')
    real.close()
  })

  it('an older needs-you notice of the same job does not count as the unwatched-approval notice', async () => {
    const real = await newStore()
    real.pinRepository(REPO, '5001', T0 - 100_000)
    const id = crashedApproving(real)
    const job = real.listJobs().find((j) => j.id === id)!
    real.raiseNotification(
      needsYouNotification(
        { jobId: id, repo: job.repo, number: NUMBER, headSha: OLD, title: job.title },
        'an older notice of this job',
        T0 - 80_000,
        false,
      ),
    )
    const noNotice = wrapped(real, {
      getPin: () => null,
      finish(original, jobId, state, now, findings, dry, notification, ...rest) {
        if (notification !== undefined) boom()
        return original(jobId, state, now, findings, dry, notification, ...rest)
      },
    })
    start(noNotice)
    assert.equal(real.listJobs().find((j) => j.id === id)?.failure, APPROVAL_UNTOLD_REASON)
    assert.equal(real.listRecent(50).length, 1)
    assert.equal(start(real).length, 1)
    assert.deepEqual(
      real.listRecent(50).map((n) => n.summary),
      ['an older notice of this job', unrecordedSummary(OLD)],
    )
    assert.equal(real.listJobs().find((j) => j.id === id)?.failure, APPROVAL_UNRECORDED_REASON)
    assert.equal(
      failureSentence(APPROVAL_UNTOLD_REASON),
      failureSentence(APPROVAL_UNRECORDED_REASON),
    )
    real.close()
  })
})

describe('a review that is running every time the service dies', () => {
  it('is put back twice and given up at the third start, with a notice', async () => {
    const store = await newStore()
    queue(store, OLD)
    for (const tries of [1, 2]) {
      const job = store.claimNext(T0 - 50_000)
      assert.ok(job, `try ${tries}`)
      store.passStarted(job.id)
      start(store)
      assert.equal(store.listJobs(['queued']).length, 1)
    }
    store.passStarted(store.claimNext(T0 - 50_000)?.id ?? 0)
    start(store)
    assert.deepEqual(store.listJobs(['queued', 'reviewing']), [])
    assert.equal(store.listJobs(['failed']).length, 1)
    const told = store.listRecent(10).filter((n) => n.kind === 'needs_you')
    assert.equal(told.length, 1)
    assert.match(told[0]?.summary ?? '', /stopped three times while it was reviewing this/)
    assert.equal(store.claimNext(T0), undefined)
    store.close()
  })
})
