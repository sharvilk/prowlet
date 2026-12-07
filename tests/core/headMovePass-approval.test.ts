// The head-move pass where it writes: it dismisses PRowlet's own approval when the head moved, when the owner
// told it to stop and when the pull request closed unmerged, and it approves a review that was held back by
// the pull request's state alone once every gate holds over facts read fresh. A real in-memory state
// database, a scripted GitHub and a recording writer; the switch in code is overridden to on, as only a test can.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { markerFor } from '../../src/core/marker.js'
import { headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import type { PrState } from '../../src/core/prState.js'
import type { PostSettings } from '../../src/core/watch-scope.js'
import { WITHDRAW_MESSAGES } from '../../src/core/withdraw.js'
import type { NewJob, OutcomeKind, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { clearState } from '../approvalFixtures.js'
import { fakeWriter } from '../fakeWriter.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, pullJson, sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-06T20:00:00Z')
const OLD = sha(0xa1)
const NEW = sha(0xee)
const REPO = 'acme/api'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER })
  store.pinRepository(REPO, '5001', T0)
})
afterEach(() => store.close())

type Pull = Parameters<typeof pullJson>[0]
type PullAnswer = Pull | ((nth: number) => Pull)

const SETTINGS: PostSettings = {
  publish: 'post',
  approve: true,
  acceptStaleApproval: false,
  skipLabels: ['no-ai-review'],
  skipAuthors: [],
}

type Rig = ReturnType<typeof rig>

function rig(over: { switchOverride?: boolean | undefined; dry?: boolean } = {}) {
  const gh = new FakeGithub()
  const w = fakeWriter()
  const pulls = new Map<number, PullAnswer>()
  const reviews = new Map<number, unknown[] | 'fail'>()
  const reads = new Map<number, number>()
  const mutable = {
    state: clearState(OLD) as PrState | 'throws',
    settings: SETTINGS as PostSettings | null,
    writerBuilds: 0,
    stateReads: 0,
  }
  gh.on('/repos/acme/api/pulls/', (p) => {
    const n = Number(p.split('/')[5])
    if (p.includes('/reviews')) {
      const listed = reviews.get(n) ?? []
      return listed === 'fail' ? json(500, { message: 'boom' }) : json(200, listed)
    }
    const nth = reads.get(n) ?? 0
    reads.set(n, nth + 1)
    const want = pulls.get(n) ?? {}
    const opts = typeof want === 'function' ? want(nth) : want
    return json(200, pullJson({ number: n, head: OLD, users: [OWNER], ...opts }))
  })
  const memory = { unread: '', dry: '', wait: '' }
  const deps: HeadMovePassDeps = {
    http: gh,
    store,
    clock: fixedClock(T0),
    dry: over.dry ?? false,
    memory,
    approval: {
      writer: () => {
        mutable.writerBuilds++
        return w.writer
      },
      readState: () => {
        mutable.stateReads++
        return mutable.state === 'throws'
          ? Promise.reject(new Error('boom'))
          : Promise.resolve(mutable.state)
      },
      readSettings: () => Promise.resolve(mutable.settings),
    },
    ...(over.switchOverride === undefined ? {} : { approvalSwitchOverride: over.switchOverride }),
  }
  return { gh, w, pulls, reviews, deps, memory, mutable, reads }
}

/** PRowlet spoke on the pull request at `head`; a held Comment carries its hold. */
function speak(
  n: number,
  kind: OutcomeKind,
  head: string,
  over: { reviewId?: number; hold?: boolean } = {},
): number {
  const job: NewJob = {
    repo: REPO,
    number: n,
    headSha: head,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: 'a title',
    author: 'sam-author',
    via: 'user',
    state: 'queued',
    source: 'notification',
  }
  store.saveCheck(
    {
      repo: REPO,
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
  store.finish(claimed.id, 'done', T0 - 40_000, 0, false, undefined, {
    kind,
    reviewId: over.reviewId ?? 4242,
    postedHead: head,
    repositoryId: '5001',
    ...(over.hold === true ? { holdsApproval: true as const } : {}),
  })
  return claimed.id
}

const approvedReview = (id = 4242, head = OLD, state = 'APPROVED', login = OWNER) => ({
  id,
  state,
  user: { login },
  body: `Approved by PRowlet: no blocking findings.\n\n${markerFor(head)}`,
})

const notices = () => store.listRecent(50).filter((x) => x.kind === 'needs_you')

describe('withdrawing an approval', () => {
  it('dismisses it with a fixed message when the head moved, and queues the re-review, once', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    const report = await headMovePass(r.deps)
    assert.deepEqual(r.w.dismissed(), [
      {
        repo: REPO,
        number: 1,
        reviewId: 4242,
        message: WITHDRAW_MESSAGES.head_moved_approval_proven,
      },
    ])
    assert.deepEqual([report.withdrawn, report.queued, report.notified], [1, 1, 0])
    assert.ok(store.listEvents(20).some((e) => e.detail.includes('its approval was dismissed')))
    r.gh.clear()
    await headMovePass(r.deps)
    assert.equal(r.w.dismissed().length, 1, 'not dismissed again')
    assert.deepEqual(r.gh.paths('/repos/acme/api/pulls/1/reviews'), [], 'not asked about again')
    assert.deepEqual([r.w.approved(), r.w.commented(), r.w.created()], [[], [], []])
  })

  it('needs the approval proven: another author, a body without the head’s marker, or a state that is not APPROVED', async () => {
    const stale = [
      approvedReview(4242, OLD, 'APPROVED', 'mallory'),
      approvedReview(4242, sha(0xcc)),
      approvedReview(4242, OLD, 'COMMENTED'),
    ]
    for (const [i, review] of stale.entries()) {
      const r = rig()
      const n = 10 + i
      r.pulls.set(n, { head: NEW })
      r.reviews.set(n, [review])
      speak(n, 'approved', OLD)
      const report = await headMovePass(r.deps)
      assert.deepEqual(r.w.dismissed(), [], `case ${i}`)
      assert.equal(report.withdrawn, 0)
      assert.equal(report.notified, 1, 'the owner is told it cannot be confirmed')
    }
  })

  it('a failed dismissal is loud once and tried again at the next pass, which can succeed', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [approvedReview()])
    const id = speak(1, 'approved', OLD)
    let fail = true
    r.w.writer.dismissReview = (input) => {
      r.w.calls.push({ method: 'dismissReview', input })
      return Promise.resolve(
        fail
          ? { ok: false as const, kind: 'server' as const, message: 'x' }
          : { ok: true as const, reviewId: input.reviewId, state: 'DISMISSED' },
      )
    }
    const first = await headMovePass(r.deps)
    assert.equal(first.withdrawn, 0)
    const raised = notices().filter((n) => n.episode === `withdraw_failed:${id}`)
    assert.equal(raised.length, 1)
    assert.match(raised[0]?.summary ?? '', /could not take back its approval/)
    await headMovePass(r.deps)
    assert.equal(r.w.dismissed().length, 2, 'tried again')
    assert.equal(
      notices().filter((n) => n.episode === `withdraw_failed:${id}`).length,
      1,
      'loud once',
    )
    fail = false
    const third = await headMovePass(r.deps)
    assert.equal(third.withdrawn, 1)
    assert.equal(r.w.dismissed().length, 3)
    await headMovePass(r.deps)
    assert.equal(r.w.dismissed().length, 3, 'done')
  })

  it('an answer that does not say DISMISSED is a failure too', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    r.w.writer.dismissReview = () =>
      Promise.resolve({ ok: true as const, reviewId: 4242, state: 'APPROVED' })
    const report = await headMovePass(r.deps)
    assert.equal(report.withdrawn, 0)
    assert.equal(notices().length, 1)
  })

  it('reviews that cannot be read leave the pull request for the next pass: nothing dismissed, nothing said', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, 'fail')
    speak(1, 'approved', OLD)
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.unread, report.withdrawn, report.notified], [1, 0, 0])
    assert.deepEqual(r.w.dismissed(), [])
  })

  it('an approval that has not moved and nobody stopped is left alone, and nothing is read for it', async () => {
    const r = rig()
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.withdrawn, report.notified, r.w.dismissed()], [0, 0, []])
    assert.deepEqual(r.gh.paths('/repos/acme/api/pulls/1/reviews'), [])
  })
})

describe('told to stop', () => {
  const stops: [string, { pull?: Pull; settings?: PostSettings | null }][] = [
    ['the no-ai-approve label', { pull: { head: OLD, labels: ['No-AI-Approve'] } }],
    ['a skip label', { pull: { head: OLD, labels: ['no-ai-review'] } }],
    ['a skipped author', { settings: { ...SETTINGS, skipAuthors: ['sam-author'] } }],
    ['the repository no longer approving', { settings: { ...SETTINGS, approve: false } }],
    ['the repository no longer posting', { settings: { ...SETTINGS, publish: 'draft' } }],
  ]
  for (const [name, change] of stops) {
    it(`${name}: the approval is dismissed, the head not having moved`, async () => {
      const r = rig()
      if (change.pull !== undefined) r.pulls.set(1, change.pull)
      if (change.settings !== undefined) r.mutable.settings = change.settings
      r.reviews.set(1, [approvedReview()])
      speak(1, 'approved', OLD)
      const report = await headMovePass(r.deps)
      assert.deepEqual(r.w.dismissed(), [
        {
          repo: REPO,
          number: 1,
          reviewId: 4242,
          message: WITHDRAW_MESSAGES.stopped_approval_proven,
        },
      ])
      assert.equal(report.withdrawn, 1)
      assert.equal(report.queued, 0, 'the head did not move: no re-review')
    })
  }

  it('an unrelated label, an unreadable config.toml or the owner’s approvals switch stops nothing', async () => {
    const r = rig()
    r.pulls.set(1, { head: OLD, labels: ['bug'] })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    await headMovePass(r.deps)
    r.mutable.settings = null
    await headMovePass(r.deps)
    store.patchState({ approvalsOff: true })
    await headMovePass(r.deps)
    assert.deepEqual(r.w.dismissed(), [])
  })
})

describe('a pull request that closed', () => {
  it('closed without merging: the approval is dismissed, then the outcome is forgotten', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    const report = await headMovePass(r.deps)
    assert.deepEqual(r.w.dismissed(), [
      { repo: REPO, number: 1, reviewId: 4242, message: WITHDRAW_MESSAGES.closed_approval_proven },
    ])
    assert.deepEqual([report.withdrawn, store.listOutcomes(REPO, 1).length], [1, 0])
    r.gh.clear()
    await headMovePass(r.deps)
    assert.deepEqual(r.gh.paths(), [], 'a reopened pull request has no approval left to take back')
  })

  it('reopened later: the approval was taken back at the close, so there is nothing to dismiss or ask about', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    await headMovePass(r.deps)
    assert.equal(r.w.dismissed().length, 1)
    // the pull request is reopened at the same head, and its approval is already dismissed on GitHub
    r.pulls.set(1, { head: OLD })
    r.reviews.set(1, [approvedReview(4242, OLD, 'DISMISSED')])
    r.gh.clear()
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.pulls, report.withdrawn, report.notified], [0, 0, 0])
    assert.equal(r.w.dismissed().length, 1, 'no second dismissal')
    assert.deepEqual(
      r.gh.paths(),
      [],
      'nothing is read for a pull request PRowlet has no outcome on',
    )
  })

  it('merged: forgotten, no dismissal', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed', merged: true })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.forgotten, r.w.dismissed()], [1, []])
  })

  it('a dismissal that fails keeps the outcome, so the next pass tries again', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    r.w.writer.dismissReview = () =>
      Promise.resolve({ ok: false as const, kind: 'network' as const, message: 'x' })
    await headMovePass(r.deps)
    assert.equal(store.listOutcomes(REPO, 1).length, 1)
    assert.equal(notices().length, 1)
  })
})

describe('a dry pass', () => {
  it('counts what it would dismiss and approve, builds no writer and writes nothing', async () => {
    const r = rig({ dry: true, switchOverride: true })
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    speak(2, 'posted', OLD, { hold: true })
    r.pulls.set(2, { head: OLD })
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.wouldWithdraw, report.wouldApprove], [1, 1])
    assert.equal(r.mutable.writerBuilds, 0)
    assert.deepEqual(
      [r.w.calls.length, store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length],
      [0, 1],
    )
    assert.ok(
      store
        .listEvents(10)
        .some((e) => e.detail.includes('dismiss 1 approval and post 1 held approval')),
    )
  })
})

describe('re-deciding a review held back by the state alone', () => {
  let next = 20
  /** A held Comment on a fresh pull request (a number nobody used), at the head OLD. */
  const hold = (n = 2) => speak(n, 'posted', OLD, { hold: true })

  it('waits while checks are pending, approves on the same head once they pass, and never reviews again', async () => {
    const r = rig({ switchOverride: true })
    const job = hold()
    r.mutable.state = clearState(OLD, { checks: 'pending' })
    for (let i = 0; i < 3; i++) {
      const wait = await headMovePass(r.deps)
      assert.deepEqual([wait.approved, wait.queued], [0, 0])
    }
    assert.deepEqual(r.w.approved(), [])
    assert.equal(
      store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length,
      1,
      'never dropped while open and requested',
    )
    r.mutable.state = clearState(OLD)
    const done = await headMovePass(r.deps)
    assert.equal(done.approved, 1)
    assert.equal(r.w.approved().length, 1)
    const sent = r.w.approved()[0]
    assert.equal(sent?.commitId, OLD)
    assert.deepEqual(sent?.comments, [])
    assert.ok(sent?.body.startsWith('Approved by PRowlet: no blocking findings.'), sent?.body)
    assert.ok(sent?.body.trimEnd().endsWith(markerFor(OLD) ?? '?'))
    assert.deepEqual(
      store.listOutcomes(REPO, 2).map((o) => [o.kind, o.reviewId, o.jobId]),
      [['approved', 4242, job]],
    )
    assert.equal(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length, 0)
    assert.equal(store.logApproval(REPO, 2, OLD, T0), 'already', 'the record was written')
    assert.deepEqual(notices(), [])
    const approvedRow = store.listRecent(10).find((x) => x.kind === 'approved')
    assert.equal(approvedRow?.reviewId, '4242')
    assert.equal(store.listJobs().length, 1, 'no new job: no model pass')
    r.gh.clear()
    await headMovePass(r.deps)
    assert.equal(r.w.approved().length, 1, 'not approved again')
  })

  it('a conflict resolved on the same head approves; a conflict that stays does not', async () => {
    const r = rig({ switchOverride: true })
    hold()
    r.mutable.state = clearState(OLD, { conflicts: 'conflicting' })
    await headMovePass(r.deps)
    assert.deepEqual(r.w.approved(), [])
    r.mutable.state = clearState(OLD, { conflicts: 'clean' })
    await headMovePass(r.deps)
    assert.equal(r.w.approved().length, 1)
  })

  it('failing checks, a behind branch on a strict base and a merge gate all wait', async () => {
    for (const blocked of [
      clearState(OLD, { checks: 'failing' }),
      clearState(OLD, { behind: true, requiresUpToDate: 'yes' }),
      clearState(OLD, { checks: 'unknown', mergeGates: true }),
      clearState(OLD, { checks: 'unreadable' }),
    ]) {
      const r = rig({ switchOverride: true })
      r.mutable.state = blocked
      hold(next++)
      await headMovePass(r.deps)
      assert.deepEqual(r.w.approved(), [], JSON.stringify(blocked))
      assert.equal(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length > 0, true)
      // clear the hold so the next case starts clean
      for (const h of store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER))
        store.settleApprovalHold(h.jobId, T0)
    }
  })

  const gates: [string, (r: Rig) => void][] = [
    ['the owner turned approvals off', () => store.patchState({ approvalsOff: true })],
    [
      'the repository stopped approving',
      (r) => void (r.mutable.settings = { ...SETTINGS, approve: false }),
    ],
    [
      'the repository stopped posting',
      (r) => void (r.mutable.settings = { ...SETTINGS, publish: 'draft' }),
    ],
    ['config.toml cannot be read', (r) => void (r.mutable.settings = null)],
    [
      'a skipped author',
      (r) => void (r.mutable.settings = { ...SETTINGS, skipAuthors: ['sam-author'] }),
    ],
    [
      'the stale-approval rule is off and not accepted',
      (r) => void (r.mutable.state = clearState(OLD, { staleApprovalRule: 'off' })),
    ],
    ['the state cannot be read', (r) => void (r.mutable.state = 'throws')],
    ['the state is for another head', (r) => void (r.mutable.state = clearState(NEW))],
    ['PRowlet is paused', () => store.patchState({ paused: true })],
    ['the no-ai-approve label', (r) => r.pulls.set(2, { head: OLD, labels: ['no-ai-approve'] })],
    ['a skip label', (r) => r.pulls.set(2, { head: OLD, labels: ['no-ai-review'] })],
    [
      'the pull request is a draft',
      (r) => void (r.mutable.state = clearState(OLD, { draft: true })),
    ],
    ['the repository id is not the pinned one', (r) => r.pulls.set(2, { head: OLD, repoId: 9999 })],
  ]
  for (const [name, change] of gates) {
    it(`${name}: no approval, and the hold waits`, async () => {
      const r = rig({ switchOverride: true })
      hold()
      change(r)
      await headMovePass(r.deps)
      assert.deepEqual(r.w.approved(), [])
      assert.equal(
        store.logApproval(REPO, 2, OLD, T0),
        'logged',
        'no record of an approval that was not written',
      )
    })
  }

  it('an accepted stale-approval rule lets the approval through', async () => {
    const r = rig({ switchOverride: true })
    hold()
    r.mutable.state = clearState(OLD, { staleApprovalRule: 'off' })
    r.mutable.settings = { ...SETTINGS, acceptStaleApproval: true }
    await headMovePass(r.deps)
    assert.equal(r.w.approved().length, 1)
  })

  it('with the switch in code off (as it is), nothing is approved however good the state, and the hold waits', async () => {
    for (const switchOverride of [undefined, false]) {
      const r = rig({ switchOverride })
      hold(next++)
      await headMovePass(r.deps)
      await headMovePass(r.deps)
      assert.deepEqual(r.w.approved(), [])
      assert.equal(r.mutable.writerBuilds, 0)
      for (const h of store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER))
        store.settleApprovalHold(h.jobId, T0)
    }
  })

  it('the hold ends when the head moved, the pull request closed or merged, or the owner is no longer asked', async () => {
    const cases: [string, Pull][] = [
      ['moved', { head: NEW }],
      ['closed', { state: 'closed' }],
      ['merged', { state: 'closed', merged: true }],
      ['not asked', { head: OLD, users: ['someone-else'] }],
    ]
    for (const [name, pull] of cases) {
      const r = rig({ switchOverride: true })
      const n = next++
      r.pulls.set(n, pull)
      hold(n)
      await headMovePass(r.deps)
      assert.deepEqual(r.w.approved(), [], name)
      assert.equal(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length, 0, name)
    }
  })

  it('the record is written before the approval, and a head that has one is never approved again', async () => {
    const order: string[] = []
    const r = rig({ switchOverride: true })
    hold()
    const real = r.deps.store
    r.deps.store = {
      ...real,
      logApproval: (...args) => {
        order.push('logged')
        return real.logApproval(...args)
      },
    }
    r.w.approveWith(() => {
      order.push('posted')
      return { ok: true, reviewId: 7001 }
    })
    await headMovePass(r.deps)
    assert.deepEqual(order, ['logged', 'posted'])

    // a crash between the record and the post: the record exists, the review does not
    const crashed = rig({ switchOverride: true })
    store.forgetOutcomes(REPO, 2, T0)
    const crashedJob = speak(3, 'posted', OLD, { hold: true })
    crashed.pulls.set(3, { head: OLD })
    assert.equal(store.logApproval(REPO, 3, OLD, T0), 'logged')
    const report = await headMovePass(crashed.deps)
    assert.deepEqual(crashed.w.approved(), [])
    assert.equal(report.approved, 0)
    assert.match(notices().at(-1)?.summary ?? '', /may already have approved/)
    // one attempt per head: no second approval, and the hold stays as an unconfirmed approval later passes reconcile
    assert.deepEqual(
      store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).map((h) => [h.jobId, h.kind]),
      [[crashedJob, 'unconfirmed']],
    )
  })

  it('a crash after the post: the approval is found on GitHub and recorded, not posted again', async () => {
    const r = rig({ switchOverride: true })
    hold()
    assert.equal(store.logApproval(REPO, 2, OLD, T0), 'logged')
    r.reviews.set(2, [approvedReview(555)])
    const report = await headMovePass(r.deps)
    assert.deepEqual(r.w.approved(), [])
    assert.equal(report.approved, 1)
    assert.deepEqual(
      store.listOutcomes(REPO, 2).map((o) => [o.kind, o.reviewId]),
      [['approved', 555]],
    )
  })

  it('a post that fails for good is a notice and ends the hold; one that may have worked is looked for', async () => {
    const refused = rig({ switchOverride: true })
    hold()
    refused.w.approveWith(() => ({ ok: false, kind: 'forbidden', message: 'x' }))
    await headMovePass(refused.deps)
    assert.equal(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length, 0)
    assert.match(notices().at(-1)?.summary ?? '', /could not post its approval/)

    store.forgetOutcomes(REPO, 2, T0)
    const lost = rig({ switchOverride: true })
    speak(4, 'posted', OLD, { hold: true })
    lost.pulls.set(4, { head: OLD })
    lost.w.approveWith(() => {
      lost.reviews.set(4, [approvedReview(808)])
      return { ok: false, kind: 'network', message: 'x' }
    })
    const report = await headMovePass(lost.deps)
    assert.equal(report.approved, 1)
    assert.deepEqual(
      store.listOutcomes(REPO, 4).map((o) => [o.kind, o.reviewId]),
      [['approved', 808]],
    )
  })

  it('a hold is never re-decided by a pass that has no approval writer', async () => {
    const r = rig({ switchOverride: true })
    hold()
    const { approval: _approval, ...without } = r.deps
    void _approval
    const report = await headMovePass(without)
    assert.deepEqual([report.approved, r.w.calls.length], [0, 0])
    assert.equal(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length, 1)
  })

  it('an approval that was withdrawn on a moved head is not re-approved: its outcome is not a held one', async () => {
    const r = rig({ switchOverride: true })
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [approvedReview()])
    speak(1, 'approved', OLD)
    await headMovePass(r.deps)
    assert.equal(r.w.approved().length, 0)
  })
})
