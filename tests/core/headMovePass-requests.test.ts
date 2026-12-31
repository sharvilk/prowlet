// The head-move pass for a request for changes of PRowlet's own: it takes the request back when the pull request closes,
// when PRowlet is told to stop, and when the newest stored review shows the problems gone or dismissed; it never
// writes while paused, never touches a review it cannot prove is its own (the owner's own request, made by hand, is
// the same account), reconciles a request that may have landed, and queues one re-review of a pushed commit. A real
// in-memory state database, a scripted GitHub and a recording writer. Nothing here can make a request: every row is
// put in through the store's own method.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { SCAN_HELD_SENTENCE } from '../../src/core/reviewText.js'
import {
  REQUEST_GIVE_UP_MS,
  REQUEST_NOTICES,
  REQUEST_UNREADABLE_GIVE_UP_MS,
} from '../../src/core/changeRequests.js'
import { DEFAULT_REQUEST_LEVELS } from '../../src/core/changeRequest.js'
import { fingerprintOf } from '../../src/core/earlierFindings.js'
import { othersRequestChanges } from '../../src/core/prStateReviews.js'
import { headMovePass } from '../../src/core/headMovePass.js'
import type { HeadMovePassDeps } from '../../src/core/headMovePass.js'
import { NO_LIMITS } from '../../src/core/limits.js'
import { markerFor } from '../../src/core/marker.js'
import type { PrState } from '../../src/core/prState.js'
import { createReserve } from '../../src/core/reserve.js'
import { needsYouNotification } from '../../src/core/notifications.js'
import type { PostSettings } from '../../src/core/watch-scope.js'
import type {
  KeptFinding,
  NewJob,
  NewReviewRecord,
  WatchStore,
} from '../../src/core/watch-ports.js'
import { REQUEST_WITHDRAW_MESSAGES } from '../../src/core/withdraw.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { clearState } from '../approvalFixtures.js'
import { fakeWriter } from '../fakeWriter.js'
import { fixedClock } from '../fakes.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, pullJson, sha } from '../fixtures/github.js'
import { WRITTEN_UP_TO_BETA_25 } from '../../src/core/reviewLines.js'

const T0 = Date.parse('2026-12-16T20:00:00Z')
const OLD = sha(0xa1)
const NEW = sha(0xee)
const REPO = 'acme/api'
const REVIEW = 100

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER })
  store.pinRepository(REPO, '5001', T0)
})
afterEach(() => store.close())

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
  requestChanges: true,
  requestLevels: DEFAULT_REQUEST_LEVELS,
  skipLabels: ['no-ai-review'],
  skipAuthors: [],
}

type Pull = Parameters<typeof pullJson>[0]

function rig(
  over: { dry?: boolean; quietMinutes?: number; onNewCommits?: boolean; noteIds?: string[] } = {},
) {
  const gh = new FakeGithub()
  const w = fakeWriter()
  const clock = fixedClock(T0)
  const pulls = new Map<number, Pull>()
  const reviews = new Map<number, unknown[] | 'fail'>()
  const mutable = {
    state: clearState(OLD) as PrState,
    settings: SETTINGS as PostSettings | null,
    writerBuilds: 0,
  }
  gh.on('/repos/acme/api/pulls/', (p) => {
    const n = Number(p.split('/')[5])
    if (p.includes('/reviews')) {
      const listed = reviews.get(n) ?? []
      return listed === 'fail' ? json(500, { message: 'boom' }) : json(200, listed)
    }
    return json(200, pullJson({ number: n, head: OLD, users: [OWNER], ...pulls.get(n) }))
  })
  const deps: HeadMovePassDeps = {
    http: gh,
    store,
    clock,
    dry: over.dry ?? false,
    account: OWNER,
    limits: NO_LIMITS,
    ...(over.quietMinutes === undefined ? {} : { quietMinutes: over.quietMinutes }),
    ...(over.onNewCommits === undefined ? {} : { onNewCommits: over.onNewCommits }),
    approval: {
      writer: () => {
        mutable.writerBuilds++
        return w.writer
      },
      readState: () => Promise.resolve(mutable.state),
      readSettings: () => Promise.resolve(mutable.settings),
      readNoteIds: () => Promise.resolve(new Set<string>(over.noteIds ?? [])),
      sleep: () => Promise.resolve(),
    },
  }
  return { gh, w, clock, pulls, reviews, deps, mutable }
}

type Rig = ReturnType<typeof rig>

/** The owner turns requests off for the repository: the plainest reason a standing one is taken back. */
const stopRequesting = (r: Rig): void => {
  r.mutable.settings = { ...SETTINGS, requestChanges: false }
}

const kept = (id: string, over: Partial<KeptFinding> = {}): KeptFinding => ({
  id,
  severity: 'blocker',
  category: 'correctness',
  file: 'src/a.ts',
  line: 3,
  endLine: null,
  text: `Title ${id}\nThe body of ${id}.`,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  mustFix: { must: true, why: '' },
  ...over,
})

const keyOf = (f: KeptFinding): string => fingerprintOf(f.file, f.category, `Title ${f.id}`)

const FOLLOWUP = [{ lens: 'followup', ran: true, findings: null, why: null }]

/** The coverage of a review whose own follow-up answered the given findings fixed (`handedOver` for one handed to the owner). */
const answeredFixed = (keys: string[], handedOver = false): NewReviewRecord['coverage'] => ({
  verdictsKept: true,
  baseRef: 'main',
  ...(handedOver ? { handedOver: true as const } : {}),
  answeredFixed: keys,
  readInFull: [],
  diffOnly: [],
  deleted: [],
  binary: [],
})

const recordOf = (
  jobId: number,
  n: number,
  head: string,
  findings: KeptFinding[],
  over: Partial<NewReviewRecord> = {},
): NewReviewRecord => ({
  jobId,
  repo: REPO,
  number: n,
  headSha: head,
  baseSha: sha(0xb1),
  gate: findings.length === 0 ? 'PASS' : 'REVISE',
  reasons: [],
  findingsText: '',
  findings,
  draftText: null,
  coverage: {
    verdictsKept: true,
    baseRef: 'main',
    readInFull: [],
    diffOnly: [],
    deleted: [],
    binary: [],
  },
  lenses: [],
  postedKind: 'comment',
  reviewId: REVIEW,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: T0 - 30_000,
  ...over,
})

/** A finished job on pull request `n` at `head` that left a Comment-kind outcome (the request's job always has one). */
function finished(
  n: number,
  head: string,
  at = T0 - 40_000,
  kind: 'posted' | 'needs_you' = 'posted',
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
  store.finish(claimed.id, 'done', at, 0, false, undefined, {
    kind,
    reviewId: kind === 'posted' ? REVIEW : null,
    postedHead: head,
    repositoryId: '5001',
  })
  return claimed.id
}

const requestBody = (head: string): string =>
  `${WRITTEN_UP_TO_BETA_25.requestPrefix}${OWNER} found 1 problem it double-checked and requests changes.\n\n- a thing\n\n${markerFor(head) ?? ''}`

const requestReview = (head = OLD, state = 'CHANGES_REQUESTED', id = REVIEW, login = OWNER) => ({
  id,
  state,
  user: { login },
  body: requestBody(head),
})

const byHand = (id: number, state: string) => ({
  id,
  state,
  user: { login: OWNER },
  body: 'my own opinion, by hand',
})

/** A request of PRowlet's own on pull request `n`, with the record of the review that wrote it. */
function request(
  n: number,
  over: {
    head?: string
    findings?: KeptFinding[]
    record?: boolean
    writing?: boolean
    keys?: string[]
  } = {},
): number {
  const head = over.head ?? OLD
  const jobId = finished(n, head)
  const requesting = over.findings ?? [kept('F1')]
  assert.equal(
    store.logChangeRequest({
      jobId,
      repo: REPO,
      number: n,
      headSha: head,
      repositoryId: '5001',
      now: T0,
      findingKeys: over.keys ?? requesting.map(keyOf),
    }),
    'logged',
  )
  if (over.writing !== true) store.recordChangeRequest(jobId, REVIEW, T0)
  if (over.record !== false) {
    store.saveReviewRecord(recordOf(jobId, n, head, requesting))
  }
  return jobId
}

const rowOf = (n: number) => store.liveChangeRequest(REPO, n)
const notices = () => store.listRecent(50).filter((x) => x.kind === 'needs_you')
const reads = (r: Rig, n: number) => r.gh.paths(`/repos/acme/api/pulls/${n}/reviews`).length
const dismissals = (r: Rig) => r.w.dismissed()

const dismissalOf = (f: KeptFinding, over: { severity?: KeptFinding['severity'] } = {}) => ({
  repo: REPO,
  fingerprint: fingerprintOf(f.file, f.category, `Title ${f.id}`),
  title: `Title ${f.id}`,
  reason: 'fine',
  severity: (over.severity ?? f.severity) as 'blocker',
  security: false,
  headSha: OLD,
  now: T0,
})

describe('a pull request that closed or merged', () => {
  /** The pull request closed without merging, seen by a pass at T0 and stamped by the retention sweep. */
  const closed = async (r: Rig): Promise<void> => {
    r.pulls.set(1, { state: 'closed' })
    await headMovePass(r.deps)
    store.sweepRetention(T0, 7)
  }
  const DAY = 24 * 60 * 60_000

  it('closed without merging: nothing is dismissed, and a reopening at the same commit finds the request standing', async () => {
    const r = rig()
    r.deps.keepReviewDays = 7
    r.reviews.set(1, [requestReview()])
    request(1)
    await closed(r)
    r.clock.set(T0 + 6 * DAY)
    await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), r.mutable.writerBuilds], [[], 0])
    assert.equal(rowOf(1)?.state, 'standing')
    r.pulls.set(1, { state: 'open' })
    r.clock.set(T0 + 7 * DAY)
    const report = await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), report.queued, report.cleared], [[], 0, 0])
    assert.equal(rowOf(1)?.state, 'standing')
  })

  it('stayed closed for the retention time: the row is settled and the review is left on GitHub', async () => {
    const r = rig()
    r.deps.keepReviewDays = 7
    r.reviews.set(1, [requestReview()])
    request(1)
    await closed(r)
    r.clock.set(T0 + 7 * DAY)
    await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), r.mutable.writerBuilds], [[], 0])
    assert.equal(rowOf(1), null)
    assert.ok(store.listEvents(20).some((e) => e.detail.includes('stayed closed')))
    assert.deepEqual(
      notices().map((n) => n.summary),
      [REQUEST_NOTICES.stayed_closed],
    )
  })

  it('with a retention of 0 days the row is kept for as long as it is closed', async () => {
    const r = rig()
    r.deps.keepReviewDays = 0
    r.reviews.set(1, [requestReview()])
    request(1)
    await closed(r)
    r.clock.set(T0 + 400 * DAY)
    await headMovePass(r.deps)
    assert.deepEqual(dismissals(r), [])
    assert.equal(rowOf(1)?.state, 'standing')
  })

  it('closed, then dismissed by hand on GitHub: the row is settled and nothing is written', async () => {
    const r = rig()
    r.reviews.set(1, [requestReview()])
    request(1)
    await closed(r)
    r.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    r.clock.set(T0 + DAY)
    await headMovePass(r.deps)
    assert.deepEqual(dismissals(r), [])
    assert.equal(rowOf(1), null)
  })

  it('closed with the findings dismissed by the owner: taken back on the owner’s word', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [requestReview()])
    request(1)
    store.dismissFinding({ ...dismissalOf(kept('F1')), number: 1 })
    await headMovePass(r.deps)
    assert.deepEqual(
      dismissals(r).map((d) => d.message),
      [REQUEST_WITHDRAW_MESSAGES.request_owner_dismissed],
    )
  })

  it('merged: the row is settled and nothing is written, nor are the reviews read', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed', merged: true })
    r.reviews.set(1, [requestReview()])
    request(1)
    await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), r.mutable.writerBuilds, reads(r, 1)], [[], 0, 0])
    assert.equal(rowOf(1), null)
  })
})

describe('a request whose pull request has no outcome left to watch', () => {
  it('is still taken back: a forgotten outcome never hides a live row', async () => {
    const r = rig()
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    request(1)
    store.forgetOutcomes(REPO, 1, T0)
    assert.deepEqual(store.listOutcomePulls(10), [], 'nothing else would look at this pull request')
    const report = await headMovePass(r.deps)
    assert.equal(report.cleared, 1)
    assert.equal(dismissals(r).length, 1)
  })
})

describe('told to stop', () => {
  const settingsCases: [string, Partial<PostSettings>][] = [
    ['request_changes turned off', { requestChanges: false }],
    ['publishing no longer posts', { publish: 'draft' }],
    ['the author put on the skip list', { skipAuthors: ['sam-author'] }],
  ]
  for (const [name, over] of settingsCases) {
    it(`clears when ${name}`, async () => {
      const r = rig()
      r.mutable.settings = { ...SETTINGS, ...over }
      r.reviews.set(1, [requestReview()])
      request(1)
      const report = await headMovePass(r.deps)
      assert.deepEqual(
        dismissals(r).map((d) => d.message),
        [REQUEST_WITHDRAW_MESSAGES.request_stopped],
      )
      assert.equal(report.cleared, 1)
    })
  }

  it('clears for a skip label on the pull request, and not for the label that only keeps an approval away', async () => {
    const skip = rig()
    skip.pulls.set(1, { labels: ['no-ai-review'] })
    skip.reviews.set(1, [requestReview()])
    request(1)
    await headMovePass(skip.deps)
    assert.equal(dismissals(skip).length, 1)
    store.close()
    store = await openWatchStore(':memory:')
    store.patchState({ login: OWNER })
    store.pinRepository(REPO, '5001', T0)
    const keep = rig()
    keep.pulls.set(2, { labels: ['no-ai-approve'] })
    keep.reviews.set(2, [requestReview()])
    request(2)
    await headMovePass(keep.deps)
    assert.deepEqual(dismissals(keep), [])
    assert.notEqual(rowOf(2), null)
  })

  it('an unreadable configuration leaves the request standing, with nothing read or written', async () => {
    const r = rig()
    r.mutable.settings = null
    r.reviews.set(1, [requestReview()])
    request(1, { findings: [] })
    const report = await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), reads(r, 1), report.cleared], [[], 0, 0])
    assert.notEqual(rowOf(1), null)
  })
})

describe('what the newest stored review shows', () => {
  it('the request’s own review with nothing requesting any more (the owner dismissed the findings): cleared as owner_dismissed', async () => {
    const r = rig()
    const f = kept('F1')
    request(1, { findings: [f] })
    store.dismissFinding({ ...dismissalOf(f), number: 1 })
    r.reviews.set(1, [requestReview()])
    await headMovePass(r.deps)
    assert.deepEqual(
      dismissals(r).map((d) => d.message),
      [REQUEST_WITHDRAW_MESSAGES.request_owner_dismissed],
    )
  })

  it('a dismissal that covers one of two requesting findings keeps the request; covering both clears it; undoing one brings it back', async () => {
    const r = rig()
    const a = kept('F1')
    const b = kept('F2', { file: 'src/b.ts' })
    request(1, { findings: [a, b] })
    r.reviews.set(1, [requestReview()])
    store.dismissFinding({ ...dismissalOf(a), number: 1 })
    await headMovePass(r.deps)
    assert.deepEqual(dismissals(r), [], 'F2 still asks for changes')
    store.dismissFinding({ ...dismissalOf(b), number: 1 })
    store.revokeDismissal(REPO, 1, dismissalOf(a).fingerprint, T0)
    await headMovePass(r.deps)
    assert.deepEqual(dismissals(r), [], 'F1 asks again')
    store.dismissFinding({ ...dismissalOf(a), number: 1 })
    await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 1, 'both dismissed')
  })

  it('a later review of the commit the pull request is at, with nothing requesting, clears it as fixed', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview(OLD)])
    request(1, { head: OLD })
    const later = finished(1, NEW, T0 - 20_000)
    store.saveReviewRecord(
      recordOf(later, 1, NEW, [], {
        createdAt: T0 - 10_000,
        lenses: FOLLOWUP,
        coverage: answeredFixed([keyOf(kept('F1'))]),
      }),
    )
    const report = await headMovePass(r.deps)
    assert.deepEqual(
      dismissals(r).map((d) => [d.reviewId, d.message]),
      [[REVIEW, REQUEST_WITHDRAW_MESSAGES.request_fixed]],
    )
    assert.equal(report.cleared, 1)
  })

  it('one problem fixed and one set aside: cleared, and not as if both were gone from the commit', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview(OLD)])
    const f1 = kept('F1')
    const f2 = kept('F2', { file: 'src/b.ts' })
    request(1, { head: OLD, findings: [f1, f2] })
    const later = finished(1, NEW, T0 - 20_000)
    store.saveReviewRecord(
      recordOf(later, 1, NEW, [f2], {
        createdAt: T0 - 10_000,
        lenses: FOLLOWUP,
        coverage: answeredFixed([keyOf(f1)]),
      }),
    )
    store.dismissFinding({ ...dismissalOf(f2), number: 1 })
    await headMovePass(r.deps)
    assert.deepEqual(
      dismissals(r).map((d) => d.message),
      [REQUEST_WITHDRAW_MESSAGES.request_can_follow],
    )
  })

  it('a finding that merely stops appearing in a later checked review keeps the request: nothing answered it fixed', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview(OLD)])
    request(1, { head: OLD })
    const later = finished(1, NEW, T0 - 20_000)
    store.saveReviewRecord(
      recordOf(later, 1, NEW, [], { createdAt: T0 - 10_000, lenses: FOLLOWUP }),
    )
    const report = await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), report.cleared], [[], 0])
    assert.notEqual(rowOf(1), null)
  })

  it('text aimed at the model cannot lift the request one review later: the steered answer is not carried', async () => {
    const r = rig()
    const mid = sha(0xd4)
    r.pulls.set(1, { head: mid })
    r.reviews.set(1, [requestReview(OLD)])
    const f1 = kept('F1')
    const g1 = kept('G1', { file: 'src/g.ts' })
    request(1, { head: OLD, findings: [f1, g1] })
    // review 2 was steered to answer F1 fixed and was handed to the owner: it is no evidence by itself
    const second = finished(1, mid, T0 - 25_000, 'needs_you')
    store.saveReviewRecord(
      recordOf(second, 1, mid, [g1], {
        createdAt: T0 - 20_000,
        lenses: FOLLOWUP,
        postedKind: 'nothing',
        coverage: answeredFixed([keyOf(f1)], true),
      }),
    )
    await headMovePass({ ...r.deps, quietMinutes: 0 })
    assert.deepEqual(dismissals(r), [])
    // review 3 on a new head takes its earlier findings from review 2, so it never asks about F1 and lists only G1
    r.pulls.set(1, { head: NEW })
    const third = finished(1, NEW, T0 - 15_000)
    store.saveReviewRecord(
      recordOf(third, 1, NEW, [g1], { createdAt: T0 - 10_000, lenses: FOLLOWUP }),
    )
    await headMovePass({ ...r.deps, quietMinutes: 0 })
    assert.deepEqual(dismissals(r), [], 'F1 vanishing from a record is not an answer')
    assert.notEqual(rowOf(1), null)
  })

  const keeps: [string, () => void][] = [
    [
      'there is no review record at all',
      () => {
        request(1, { record: false })
      },
    ],
    [
      'the review stopped',
      () => {
        const id = request(1, { record: false })
        store.saveReviewRecord(recordOf(id, 1, OLD, [], { gate: 'STOP' }))
      },
    ],
    [
      'something in the record still asks for changes',
      () => {
        request(1)
      },
    ],
    [
      'the only record is an older job’s',
      () => {
        const older = finished(1, sha(0xc3), T0 - 90_000)
        store.saveReviewRecord(recordOf(older, 1, sha(0xc3), [], { createdAt: T0 - 90_000 }))
        const id = finished(1, OLD, T0 - 40_000)
        store.logChangeRequest({
          jobId: id,
          repo: REPO,
          number: 1,
          headSha: OLD,
          repositoryId: '5001',
          now: T0,
        })
        store.recordChangeRequest(id, REVIEW, T0)
      },
    ],
  ]
  for (const [name, setup] of keeps) {
    it(`keeps it when ${name}: a missing or unreadable record is no evidence`, async () => {
      const r = rig()
      r.reviews.set(1, [requestReview()])
      setup()
      const report = await headMovePass(r.deps)
      assert.deepEqual([dismissals(r), report.cleared], [[], 0])
      assert.notEqual(rowOf(1), null)
    })
  }

  it('a later review of another commit than the pull request’s head is no evidence: a push alone clears nothing', async () => {
    const r = rig()
    const mid = sha(0xd4)
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview(OLD)])
    request(1, { head: OLD })
    const later = finished(1, mid, T0 - 20_000)
    store.saveReviewRecord(
      recordOf(later, 1, mid, [], { createdAt: T0 - 10_000, lenses: FOLLOWUP }),
    )
    await headMovePass({ ...r.deps, quietMinutes: 0 })
    assert.deepEqual(dismissals(r), [])
    assert.notEqual(rowOf(1), null)
  })

  const laterWith = (findings: KeptFinding[], lenses: NewReviewRecord['lenses']) => {
    const id = request(1, { head: OLD })
    const later = finished(1, NEW, T0 - 20_000)
    store.saveReviewRecord(recordOf(later, 1, NEW, findings, { createdAt: T0 - 10_000, lenses }))
    return id
  }

  for (const verdict of ['confirmed', 'unverified', 'unsure', 'refuted']) {
    it(`a later review that still lists the finding (${verdict}) keeps the request: only a cited fix or the owner’s word takes it back`, async () => {
      const r = rig()
      r.pulls.set(1, { head: NEW })
      r.reviews.set(1, [requestReview(OLD)])
      laterWith([kept('F1', { verdict })], FOLLOWUP)
      const report = await headMovePass({ ...r.deps, quietMinutes: 0 })
      assert.deepEqual([dismissals(r), report.cleared], [[], 0])
      assert.notEqual(rowOf(1), null)
    })
  }

  it('a later review whose follow-up check did not run, or that has no follow-up lens, keeps the request even with the finding gone', async () => {
    for (const lenses of [
      [{ lens: 'followup', ran: false, findings: null, why: 'did not finish' }],
      [],
    ]) {
      store.close()
      store = await openWatchStore(':memory:')
      store.patchState({ login: OWNER })
      store.pinRepository(REPO, '5001', T0)
      const r = rig()
      r.pulls.set(1, { head: NEW })
      r.reviews.set(1, [requestReview(OLD)])
      laterWith([], lenses)
      await headMovePass({ ...r.deps, quietMinutes: 0 })
      assert.deepEqual(dismissals(r), [], JSON.stringify(lenses))
      assert.notEqual(rowOf(1), null)
    }
  })

  it('a later review handed to the owner (a safety-scan hit) is no evidence, even with the finding gone and the follow-up run', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview(OLD)])
    request(1, { head: OLD })
    const later = finished(1, NEW, T0 - 20_000, 'needs_you')
    store.saveReviewRecord(
      recordOf(later, 1, NEW, [], {
        createdAt: T0 - 10_000,
        lenses: FOLLOWUP,
        postedKind: 'nothing',
        coverage: {
          verdictsKept: true,
          handedOver: true,
          readInFull: [],
          diffOnly: [],
          deleted: [],
          binary: [],
        },
      }),
    )
    const report = await headMovePass({ ...r.deps, quietMinutes: 0 })
    assert.deepEqual([dismissals(r), report.cleared], [[], 0])
    assert.notEqual(rowOf(1), null)
  })

  it('a finding the newest record marks set aside counts only while the owner’s dismissal is live or the note still exists', async () => {
    const a = kept('F1')
    const aside = (over: Partial<KeptFinding>) => [{ ...a, ...over }]
    const cases: [string, KeptFinding[], string[], boolean, (() => void)?][] = [
      ['a dismissed mark with no live dismissal', aside({ dismissed: true }), [], false],
      [
        'a dismissed mark whose dismissal was undone',
        aside({ dismissed: true }),
        [],
        false,
        () => {
          store.dismissFinding({ ...dismissalOf(a), number: 1 })
          store.revokeDismissal(REPO, 1, dismissalOf(a).fingerprint, T0)
        },
      ],
      [
        'a dismissed mark with its dismissal still live',
        aside({ dismissed: true }),
        [],
        true,
        () => store.dismissFinding({ ...dismissalOf(a), number: 1 }),
      ],
      ['a note that is gone', aside({ noteAside: 'm-00000009' }), [], false],
      ['a note the owner still has', aside({ noteAside: 'm-00000009' }), ['m-00000009'], true],
    ]
    for (const [name, findings, noteIds, clears, setup] of cases) {
      store.close()
      store = await openWatchStore(':memory:')
      store.patchState({ login: OWNER })
      store.pinRepository(REPO, '5001', T0)
      const r = rig({ noteIds })
      r.reviews.set(1, [requestReview()])
      const id = request(1, { findings: [a], record: false })
      store.saveReviewRecord(recordOf(id, 1, OLD, findings))
      setup?.()
      await headMovePass(r.deps)
      assert.equal(dismissals(r).length, clears ? 1 : 0, name)
    }
  })

  it('a request that rests on no findings is never taken back as fixed', async () => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview(OLD)])
    request(1, { head: OLD, keys: [] })
    const later = finished(1, NEW, T0 - 20_000)
    store.saveReviewRecord(
      recordOf(later, 1, NEW, [], { createdAt: T0 - 10_000, lenses: FOLLOWUP }),
    )
    await headMovePass({ ...r.deps, quietMinutes: 0 })
    assert.deepEqual(dismissals(r), [])
  })

  for (const [name, listed, clears] of [
    ['one fixed and one still listed keeps the request', ['b'], false],
    ['both fixed takes it back', [], true],
  ] as const) {
    it(`with two findings, ${name}`, async () => {
      const a = kept('F1')
      const b = kept('F2', { file: 'src/b.ts' })
      const r = rig()
      r.pulls.set(1, { head: NEW })
      r.reviews.set(1, [requestReview(OLD)])
      request(1, { head: OLD, findings: [a, b] })
      const later = finished(1, NEW, T0 - 20_000)
      store.saveReviewRecord(
        recordOf(later, 1, NEW, listed.length === 0 ? [] : [b], {
          createdAt: T0 - 10_000,
          lenses: FOLLOWUP,
          coverage: answeredFixed(listed.length === 0 ? [keyOf(a), keyOf(b)] : [keyOf(a)]),
        }),
      )
      await headMovePass({ ...r.deps, quietMinutes: 0 })
      assert.equal(dismissals(r).length, clears ? 1 : 0)
    })
  }
})

describe('what holds a request between reviews', () => {
  /** A later review of NEW, not handed over, that answered the request's finding fixed. */
  const laterFixed = (n: number, over: Partial<NewReviewRecord['coverage']> = {}, at = 20_000) => {
    const later = finished(n, NEW, T0 - at)
    store.saveReviewRecord(
      recordOf(later, n, NEW, [], {
        createdAt: T0 - at / 2,
        lenses: FOLLOWUP,
        coverage: { ...answeredFixed([keyOf(kept('F1'))]), ...over },
      }),
    )
  }
  const moved = (): Rig => {
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview(OLD)])
    request(1, { head: OLD })
    return r
  }

  it('a safety-scan match a stored review of this commit kept, though a later one is clean', async () => {
    const r = moved()
    laterFixed(1, { scan: { signals: [{ source: 'title', code: 'bidi-control' }], total: 1 } })
    store.requestReview(REPO, 1, T0 - 15_000, { head: NEW, answer: 'gone' })
    const again = store.claimNext(T0 - 14_000)
    assert.ok(again)
    store.finish(again.id, 'done', T0 - 13_000)
    const report = await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), report.cleared], [[], 0])
    assert.notEqual(rowOf(1), null)
  })

  it('the scan sentence on a review of this commit on GitHub', async () => {
    const r = moved()
    laterFixed(1)
    r.reviews.set(1, [
      requestReview(OLD),
      {
        ...requestReview(NEW, 'COMMENTED', REVIEW + 1),
        body: `${SCAN_HELD_SENTENCE}\n\n${markerFor(NEW)}`,
      },
    ])
    const report = await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), report.cleared], [[], 0])
    assert.notEqual(rowOf(1), null)
  })

  it('not an unfinished deeper reading of the request’s own review: the owner’s dismissal lifts it', async () => {
    const r = rig()
    const f = kept('F1')
    const jobId = request(1, { findings: [f], record: false })
    store.saveReviewRecord(
      recordOf(jobId, 1, OLD, [f], {
        lenses: [{ lens: 'deep-trace', ran: false, findings: null, why: 'did not finish' }],
      }),
    )
    store.dismissFinding({ ...dismissalOf(f), number: 1 })
    r.reviews.set(1, [requestReview()])
    await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 1)
  })

  it('a closed pull request is not written to when requests are turned off', async () => {
    const r = rig()
    stopRequesting(r)
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [requestReview()])
    request(1)
    await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), r.mutable.writerBuilds], [[], 0])
    assert.notEqual(rowOf(1), null)
  })
})

describe('a request that is gone from GitHub', () => {
  const events = () => store.listEvents(50).map((e) => e.detail)

  it('dismissed there by hand: the row is settled with no write, the owner’s mark is kept, and the history says so', async () => {
    const r = rig()
    r.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    request(1)
    const report = await headMovePass(r.deps)
    assert.equal(rowOf(1), null)
    assert.deepEqual([dismissals(r), report.cleared], [[], 0])
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), true)
    assert.ok(events().some((e) => e.includes('found its request for changes dismissed')))
    assert.deepEqual(store.listStandingChangeRequests(), [])
  })

  it('replaced by a review of the owner’s own after it: settled too, and it is not a dismissal', async () => {
    const r = rig()
    r.reviews.set(1, [requestReview(), byHand(200, 'APPROVED')])
    request(1)
    await headMovePass(r.deps)
    assert.equal(rowOf(1), null)
    assert.deepEqual(dismissals(r), [])
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), false)
    assert.ok(events().some((e) => e.includes('found a review of yours')))
  })

  it('dismissed after PRowlet marked its own dismissal: settled, and not the owner’s', async () => {
    const r = rig()
    r.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    const id = request(1)
    store.markOwnDismissal(id)
    await headMovePass(r.deps)
    assert.equal(rowOf(1), null)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), false)
  })

  const stays: [string, (r: Rig) => void][] = [
    ['the reviews cannot be read', (r) => void r.reviews.set(1, 'fail')],
    ['the review is no longer listed', (r) => void r.reviews.set(1, [])],
    [
      'another account wrote it',
      (r) => void r.reviews.set(1, [requestReview(OLD, 'DISMISSED', REVIEW, 'mallory')]),
    ],
    ['its marker names another commit', (r) => void r.reviews.set(1, [requestReview(NEW)])],
    [
      'its state is one nobody expects',
      (r) => void r.reviews.set(1, [requestReview(OLD, 'APPROVED')]),
    ],
  ]
  for (const [name, setup] of stays) {
    it(`leaves the row as it is when ${name}`, async () => {
      const r = rig()
      setup(r)
      request(1)
      await headMovePass(r.deps)
      assert.equal(rowOf(1)?.state, 'standing')
      assert.equal(store.hasOwnerDismissedRequest(REPO, 1), false)
      assert.ok(!events().some((e) => e.includes('no longer stands')))
    })
  }

  it('reads no reviews, and settles nothing, while paused, in a dry pass, or when the settings cannot be read', async () => {
    store.patchState({ paused: true, pausedAt: T0 })
    const paused = rig()
    paused.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    request(1)
    await headMovePass(paused.deps)
    assert.equal(reads(paused, 1), 0)
    assert.equal(rowOf(1)?.state, 'standing')
    store.patchState({ paused: false })
    const dry = rig({ dry: true })
    dry.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    await headMovePass(dry.deps)
    assert.equal(reads(dry, 1), 0)
    assert.equal(rowOf(1)?.state, 'standing')
    const unread = rig()
    unread.mutable.settings = null
    unread.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    await headMovePass(unread.deps)
    assert.equal(reads(unread, 1), 0)
    assert.equal(rowOf(1)?.state, 'standing')
  })

  it('a pull request of another repository id is not read for it', async () => {
    const r = rig()
    r.gh.on('/repos/acme/api/pulls/1$', json(200, pullJson({ number: 1, head: OLD, repoId: 9999 })))
    r.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    request(1)
    await headMovePass(r.deps)
    assert.equal(reads(r, 1), 0)
    assert.equal(rowOf(1)?.state, 'standing')
  })

  it('a row still being written whose marked request was dismissed is settled as dismissed by a person, with the block, never as lost', async () => {
    const r = rig()
    r.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    request(1, { writing: true })
    await headMovePass(r.deps)
    assert.equal(rowOf(1), null)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), true)
    assert.deepEqual(notices(), [], 'nothing says it could not be found')
  })
})

describe('paused', () => {
  it('writes nothing and reads no reviews for a request that stands, and clears after the resume', async () => {
    const r = rig()
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    request(1)
    store.patchState({ paused: true })
    const report = await headMovePass(r.deps)
    assert.deepEqual(
      [dismissals(r), r.mutable.writerBuilds, reads(r, 1), report.cleared],
      [[], 0, 0, 0],
    )
    assert.notEqual(rowOf(1), null)
    store.patchState({ paused: false })
    await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 1)
  })

  it('still reconciles a row that is being written (a read only)', async () => {
    const r = rig()
    r.reviews.set(1, [requestReview()])
    request(1, { writing: true })
    store.patchState({ paused: true })
    await headMovePass(r.deps)
    assert.equal(rowOf(1)?.state, 'standing')
    assert.deepEqual([dismissals(r), r.mutable.writerBuilds], [[], 0])
  })

  it('a stop the unreadable switch says (the state cannot be read) is the same as paused', async () => {
    const r = rig()
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    request(1)
    const real = store.getState.bind(store)
    let calls = 0
    store.getState = () => {
      if (++calls > 1) throw new Error('unreadable')
      return real()
    }
    await headMovePass(r.deps)
    store.getState = real
    assert.deepEqual(dismissals(r), [])
  })
})

describe('never a review that is not proved its own', () => {
  it('the owner’s own request by hand after PRowlet’s is theirs: no write, the row is settled', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [requestReview(), byHand(105, 'CHANGES_REQUESTED')])
    request(1)
    await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), r.mutable.writerBuilds], [[], 0])
    assert.equal(rowOf(1), null)
  })

  it('the owner’s own approval by hand after it is theirs too', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [requestReview(), byHand(105, 'APPROVED')])
    request(1)
    await headMovePass(r.deps)
    assert.deepEqual(dismissals(r), [])
    assert.equal(rowOf(1), null)
  })

  it('a review by hand with no row at all is never dismissed', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [byHand(105, 'CHANGES_REQUESTED')])
    finished(1, OLD)
    await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), reads(r, 1)], [[], 0])
  })

  const unprovable: [string, unknown[]][] = [
    ['the marker names another commit', [requestReview(sha(0xcc))]],
    ['another account wrote it', [requestReview(OLD, 'CHANGES_REQUESTED', REVIEW, 'mallory')]],
    ['it is a Comment', [requestReview(OLD, 'COMMENTED')]],
    ['it is not in the list', []],
  ]
  for (const [name, reviews] of unprovable) {
    it(`${name}: the request stays, the owner is told once, and nothing is written`, async () => {
      const r = rig()
      stopRequesting(r)
      r.reviews.set(1, reviews)
      const id = request(1)
      r.clock.set(T0 + 90 * 60_000)
      await headMovePass(r.deps)
      await headMovePass(r.deps)
      assert.deepEqual([dismissals(r), r.mutable.writerBuilds], [[], 0])
      assert.notEqual(rowOf(1), null)
      const told = notices().filter((n) => n.episode === `request_unsure:${id}`)
      assert.equal(told.length, 1)
      assert.match(told[0]?.summary ?? '', /cannot confirm its earlier request for changes/)
      assert.equal(
        reads(r, 1),
        2,
        'after the first hour an unproven request is looked at every 30 minutes, not every pass',
      )
    })
  }

  it('a pull request that moved to another repository id is never touched and the owner is told', async () => {
    const r = rig()
    r.gh.on(
      '/repos/acme/api/pulls/1$',
      json(200, pullJson({ number: 1, head: OLD, state: 'closed', repoId: 9999 })),
    )
    r.reviews.set(1, [requestReview()])
    const id = request(1)
    await headMovePass(r.deps)
    assert.deepEqual([dismissals(r), reads(r, 1)], [[], 0])
    assert.equal(notices().filter((n) => n.episode === `request_unprovable:${id}`).length, 1)
  })
})

describe('a dismissal that fails', () => {
  const failWith = (
    r: Rig,
    kind: 'forbidden' | 'server' | 'rate_limited',
    until = Number.POSITIVE_INFINITY,
  ) => {
    let n = 0
    r.w.writer.dismissReview = (input) => {
      r.w.calls.push({ method: 'dismissReview', input })
      return Promise.resolve(
        n++ < until
          ? { ok: false as const, kind, message: 'no' }
          : { ok: true as const, reviewId: input.reviewId, state: 'DISMISSED' },
      )
    }
  }

  it('a refusal marks the row stuck, tells the owner once, is tried again with a growing wait, and the block lifts when it clears', async () => {
    const r = rig()
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    const id = request(1)
    failWith(r, 'forbidden', 2)
    const first = await headMovePass(r.deps)
    assert.equal(first.cleared, 0)
    assert.notEqual(rowOf(1)?.refusedAt, null)
    assert.equal(store.hasStuckChangeRequest(REPO), true)
    const told = notices().filter((n) => n.episode === `request_refused:${id}`)
    assert.equal(told.length, 1)
    assert.match(told[0]?.summary ?? '', /GitHub refused the dismissal/)
    await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 1, 'not tried again at the very next pass')
    r.clock.set(T0 + 11 * 60_000)
    await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 2, 'tried again after the first wait')
    assert.equal(
      notices().filter((n) => n.episode === `request_refused:${id}`).length,
      1,
      'loud once',
    )
    assert.equal(
      store.listEvents(50).filter((e) => e.detail.includes('could not take back')).length,
      1,
      'one history line for the refusal, not one per pass',
    )
    // the wait grows with the age of the refusal: it was 10 minutes, now 11, so the next try is about 11 minutes on
    r.clock.set(T0 + 15 * 60_000)
    await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 2, 'the second wait is longer than the first')
    r.clock.set(T0 + 30 * 60_000)
    const third = await headMovePass(r.deps)
    assert.equal(third.cleared, 1)
    assert.equal(store.hasStuckChangeRequest(REPO), false)
    assert.equal(rowOf(1), null)
  })

  it('after the first day a refused dismissal is tried once a day, no oftener', async () => {
    const r = rig()
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    request(1)
    failWith(r, 'forbidden', 99)
    let at = T0
    const DAY = 24 * 60 * 60_000
    for (let i = 0; i < 40; i++) {
      r.clock.set(at)
      await headMovePass(r.deps)
      at += 5 * 60_000
    }
    const early = dismissals(r).length
    assert.ok(early < 40 && early >= 4, `a growing wait: ${early} tries in 200 minutes`)
    r.clock.set(T0 + 2 * DAY)
    await headMovePass(r.deps)
    const day2 = dismissals(r).length
    for (const hours of [1, 6, 12, 20]) {
      r.clock.set(T0 + 2 * DAY + hours * 60 * 60_000)
      await headMovePass(r.deps)
    }
    assert.equal(dismissals(r).length, day2, 'nothing within a day of the last try')
    r.clock.set(T0 + 3 * DAY + 60_000)
    await headMovePass(r.deps)
    assert.equal(dismissals(r).length, day2 + 1, 'then one a day')
  })

  it('a server fault is not a refusal: no stuck mark, no notice, tried again', async () => {
    const r = rig()
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    request(1)
    failWith(r, 'server', 1)
    await headMovePass(r.deps)
    assert.deepEqual(
      [rowOf(1)?.refusedAt, notices().length, store.hasStuckChangeRequest(REPO)],
      [null, 0, false],
    )
    assert.equal((await headMovePass(r.deps)).cleared, 1)
  })

  it('a rate limit ends the pass: the next pull request is not looked at', async () => {
    const r = rig()
    for (const n of [1, 2]) {
      stopRequesting(r)
      r.reviews.set(n, [requestReview()])
      request(n)
    }
    failWith(r, 'rate_limited')
    const report = await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 1, 'one dismissal tried, then the pass stopped')
    assert.equal(report.unread, 2, 'the pull request it stopped at and the one after it')
    assert.deepEqual([notices().length, store.hasStuckChangeRequest(REPO)], [0, false])
  })

  it('the dismissal of someone else clears it: the pass reads DISMISSED, settles, and writes nothing', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [requestReview(OLD, 'DISMISSED')])
    request(1)
    await headMovePass(r.deps)
    assert.deepEqual(dismissals(r), [])
    assert.equal(rowOf(1), null)
  })
})

describe('a request that may have landed', () => {
  it('a writing row whose marked review is found stands from then on', async () => {
    const r = rig()
    r.reviews.set(1, [requestReview()])
    request(1, { writing: true })
    await headMovePass(r.deps)
    assert.deepEqual([rowOf(1)?.state, rowOf(1)?.reviewId], ['standing', REVIEW])
  })

  it('one not found yet waits while the head holds and the day is young; reads that fail wait too', async () => {
    const r = rig()
    request(1, { writing: true })
    await headMovePass(r.deps)
    assert.equal(rowOf(1)?.state, 'writing')
    r.reviews.set(1, 'fail')
    await headMovePass(r.deps)
    assert.equal(rowOf(1)?.state, 'writing')
    assert.equal(notices().length, 0)
  })

  it('is given up as lost, with a notice, once the head moved, the pull request closed, or a day passed', async () => {
    const cases: [string, (r: Rig) => void][] = [
      ['the head moved', (r) => r.pulls.set(1, { head: NEW })],
      ['the pull request closed', (r) => r.pulls.set(1, { state: 'closed' })],
      ['a day passed', (r) => r.clock.set(T0 + REQUEST_GIVE_UP_MS)],
    ]
    for (const [name, change] of cases) {
      store.close()
      store = await openWatchStore(':memory:')
      store.patchState({ login: OWNER })
      store.pinRepository(REPO, '5001', T0)
      const r = rig()
      change(r)
      const id = request(1, { writing: true })
      await headMovePass(r.deps)
      assert.equal(rowOf(1), null, name)
      assert.equal(notices().filter((n) => n.episode === `request_lost:${id}`).length, 1, name)
      assert.deepEqual(dismissals(r), [], name)
    }
  })

  it('a reviews list that was cut cannot show the request is missing: the row is not given up, and a request found in the whole list is recorded', async () => {
    const crowd = Array.from({ length: 100 }, (_, i) => byHand(5000 + i, 'COMMENTED'))
    const r = rig()
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, crowd)
    const id = request(1, { writing: true })
    await headMovePass(r.deps)
    assert.equal(rowOf(1)?.state, 'writing', 'still being looked for')
    assert.equal(notices().filter((n) => n.episode === `request_lost:${id}`).length, 0)
    const whole = rig()
    whole.pulls.set(1, { head: NEW })
    whole.reviews.set(1, [...crowd.slice(0, 50), requestReview()])
    await headMovePass(whole.deps)
    assert.equal(rowOf(1)?.state, 'standing')
  })

  it('a pull request whose reviews cannot be read whole is given up after 72 hours, with the owner told to check it', async () => {
    const crowd = Array.from({ length: 100 }, (_, i) => byHand(5000 + i, 'COMMENTED'))
    for (const listed of [crowd, 'fail' as const]) {
      store.close()
      store = await openWatchStore(':memory:')
      store.patchState({ login: OWNER })
      store.pinRepository(REPO, '5001', T0)
      const r = rig()
      r.reviews.set(1, listed)
      const id = request(1, { writing: true })
      r.clock.set(T0 + REQUEST_UNREADABLE_GIVE_UP_MS - 1)
      await headMovePass(r.deps)
      assert.equal(rowOf(1)?.state, 'writing', 'not yet')
      r.clock.set(T0 + REQUEST_UNREADABLE_GIVE_UP_MS)
      await headMovePass(r.deps)
      assert.equal(rowOf(1), null, 'given up')
      assert.equal(notices().filter((n) => n.episode === `request_unreadable:${id}`).length, 1)
      assert.ok(notices().some((n) => JSON.stringify(n).includes(REQUEST_NOTICES.unreadable)))
    }
  })

  it('two marked requests on the head cannot be told apart: not given up as lost after a day, only as unreadable after 72 hours', async () => {
    const r = rig()
    r.reviews.set(1, [
      requestReview(OLD, 'CHANGES_REQUESTED', 100),
      requestReview(OLD, 'CHANGES_REQUESTED', 101),
    ])
    const id = request(1, { writing: true })
    r.clock.set(T0 + 25 * 60 * 60_000)
    await headMovePass(r.deps)
    assert.equal(rowOf(1)?.state, 'writing', 'a day on, it is still looked for')
    assert.deepEqual(notices(), [], 'nothing says the request could not be found')
    r.clock.set(T0 + REQUEST_UNREADABLE_GIVE_UP_MS)
    await headMovePass(r.deps)
    assert.equal(rowOf(1), null)
    assert.equal(notices().filter((n) => n.episode === `request_unreadable:${id}`).length, 1)
    assert.equal(notices().filter((n) => n.episode === `request_lost:${id}`).length, 0)
  })

  it('a second request on the same head, after the first was replaced by the owner’s own review, is found and recorded, not given up as lost', async () => {
    const r = rig()
    const id = request(1)
    // the first request was settled when the owner reviewed by hand; it is still listed as a request on this head
    assert.equal(store.settleChangeRequest(id, 'superseded', T0 + 1), true)
    r.reviews.set(1, [
      requestReview(OLD, 'CHANGES_REQUESTED', 100),
      requestReview(OLD, 'CHANGES_REQUESTED', 101),
    ])
    assert.equal(
      store.logChangeRequest({
        jobId: id,
        repo: REPO,
        number: 1,
        headSha: OLD,
        repositoryId: '5001',
        now: T0,
        findingKeys: [keyOf(kept('F1'))],
      }),
      'logged',
    )
    assert.equal(rowOf(1)?.state, 'writing')
    await headMovePass(r.deps)
    assert.equal(rowOf(1)?.state, 'standing')
    assert.equal(rowOf(1)?.reviewId, 101)
    assert.equal(notices().filter((n) => n.episode?.startsWith('request_lost') === true).length, 0)
  })

  it('the notice for a lost one says that a request that landed late is the owner’s to dismiss', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    request(1, { writing: true })
    await headMovePass(r.deps)
    const [notice] = notices()
    assert.ok(JSON.stringify(notice).includes(REQUEST_NOTICES.lost), JSON.stringify(notice))
    assert.match(REQUEST_NOTICES.lost, /dismiss it yourself/)
  })

  it('a request settled as superseded keeps its review id: it is still never mistaken for the owner’s own by hand', async () => {
    const r = rig()
    r.pulls.set(1, { state: 'closed' })
    r.reviews.set(1, [requestReview(), byHand(REVIEW + 5, 'APPROVED')])
    request(1)
    await headMovePass(r.deps)
    assert.deepEqual(dismissals(r), [], 'the owner’s later opinion is never touched')
    assert.equal(rowOf(1), null, 'the row is settled')
    const ids = store.changeRequestIds(REPO, 1)
    assert.deepEqual(ids, [REVIEW])
    assert.equal(
      othersRequestChanges([{ login: OWNER, reviewId: REVIEW }], {
        author: 'someone',
        viewer: OWNER,
        ownIds: ids,
      }),
      false,
    )
    assert.equal(
      othersRequestChanges([{ login: OWNER, reviewId: REVIEW + 9 }], {
        author: 'someone',
        viewer: OWNER,
        ownIds: ids,
      }),
      true,
      'a request by hand that is not in the ledger holds',
    )
  })
})

describe('a request given up as never made that stands on GitHub after all', () => {
  /** A row settled as "no request found", with its review not yet known to the ledger. */
  function givenUp(n = 1, at = T0): number {
    const id = request(n, { writing: true })
    assert.equal(store.settleChangeRequest(id, 'not_found', at), true)
    return id
  }

  it('is adopted by the next pass: it stands again with its id, the owner is told it did land, and nothing is written', async () => {
    const r = rig()
    const id = givenUp()
    r.reviews.set(1, [requestReview(OLD, 'CHANGES_REQUESTED', 321)])
    await headMovePass(r.deps)
    assert.deepEqual([rowOf(1)?.state, rowOf(1)?.reviewId, rowOf(1)?.jobId], ['standing', 321, id])
    const told = store.listRecent(50).filter((n) => n.episode === `request_adopted:${id}`)
    assert.equal(told.length, 1, 'the owner is told once')
    assert.equal(told[0]?.summary, REQUEST_NOTICES.adopted)
    assert.equal(told[0]?.kind, 'needs_you', 'raised for the owner to see')
    const since = T0 - 60_000
    assert.deepEqual(
      store.listNotificationsOfKindSince('posted', since, 50),
      [],
      'no Review posted notice, no Commented row',
    )
    assert.equal(store.countNotificationsSince(since).posted, 0, 'the Commented count is unchanged')
    // sent, left untouched and long past four hours: still no reminder is picked for it
    store.markSent(told[0]?.id ?? -1, T0)
    const later = T0 + 24 * 60 * 60_000
    assert.deepEqual(store.listWaiting(later), [], 'no reminder follows')
    // control: an ordinary notice that needs the owner is picked
    const other = request(2, { writing: true })
    const row = needsYouNotification(
      { jobId: other, repo: REPO, number: 2, headSha: OLD, title: `${REPO}#2` },
      'x',
      T0,
      false,
    )
    const rawId = store.raiseNotification({ ...row, episode: 'other:1' })
    store.markSent(rawId ?? -1, T0)
    assert.equal(store.listWaiting(later).length, 1, 'an ordinary needs-you item is reminded')
    assert.equal(
      REQUEST_NOTICES.adopted,
      "PRowlet's request for changes did land on GitHub after all; it is now tracked and will be taken back like any other.",
    )
    assert.deepEqual(dismissals(r), [])
  })

  it('is not adopted when no request is there, when it is not the latest opinion, or when the head is another', async () => {
    const cases: [string, unknown[]][] = [
      ['no request', []],
      [
        'the owner reviewed by hand after it',
        [requestReview(OLD, 'CHANGES_REQUESTED', 321), byHand(400, 'APPROVED')],
      ],
      ['dismissed', [requestReview(OLD, 'DISMISSED', 321)]],
      ['another head', [requestReview(NEW, 'CHANGES_REQUESTED', 321)]],
      ['a review by hand', [byHand(321, 'CHANGES_REQUESTED')]],
      ['someone else’s', [requestReview(OLD, 'CHANGES_REQUESTED', 321, 'someone-else')]],
    ]
    for (const [name, listed] of cases) {
      store.close()
      store = await openWatchStore(':memory:')
      store.patchState({ login: OWNER })
      store.pinRepository(REPO, '5001', T0)
      const r = rig()
      givenUp()
      r.reviews.set(1, listed)
      await headMovePass(r.deps)
      assert.equal(rowOf(1), null, name)
      assert.equal(
        store.listRecent(50).filter((n) => n.episode?.startsWith('request_adopted') === true)
          .length,
        0,
        name,
      )
    }
  })

  it('looks only at rows given up in the last 24 hours, and a cut or unreadable list adopts nothing', async () => {
    const old = rig()
    givenUp(1, T0 - REQUEST_GIVE_UP_MS - 1)
    old.reviews.set(1, [requestReview(OLD, 'CHANGES_REQUESTED', 321)])
    await headMovePass(old.deps)
    assert.equal(rowOf(1), null, 'a day old')
    assert.equal(reads(old, 1), 0, 'and not even read')
    store.close()
    store = await openWatchStore(':memory:')
    store.patchState({ login: OWNER })
    store.pinRepository(REPO, '5001', T0)
    const cut = rig()
    givenUp()
    const crowd = Array.from({ length: 100 }, (_, i) => byHand(5000 + i, 'COMMENTED'))
    cut.reviews.set(
      1,
      [...crowd.slice(0, 50), requestReview(OLD, 'CHANGES_REQUESTED', 321)].concat(crowd.slice(50)),
    )
    await headMovePass(cut.deps)
    assert.equal(rowOf(1), null, 'a cut list')
    cut.reviews.set(1, 'fail')
    await headMovePass(cut.deps)
    assert.equal(rowOf(1), null, 'an unreadable list')
  })

  it('writes nothing in a dry pass, while another request stands, and for a pull request that has a live row', async () => {
    const dry = rig({ dry: true })
    givenUp()
    dry.reviews.set(1, [requestReview(OLD, 'CHANGES_REQUESTED', 321)])
    await headMovePass(dry.deps)
    assert.equal(rowOf(1), null)
    store.close()
    store = await openWatchStore(':memory:')
    store.patchState({ login: OWNER })
    store.pinRepository(REPO, '5001', T0)
    const live = rig()
    givenUp()
    const standing = request(1, { head: NEW })
    live.reviews.set(1, [requestReview(OLD, 'CHANGES_REQUESTED', 321)])
    await headMovePass(live.deps)
    assert.equal(rowOf(1)?.jobId, standing, 'the live row is not replaced')
  })
})

describe('a pushed commit while a request stands', () => {
  const queued = () => store.listJobs().filter((j) => j.headSha === NEW)

  it('queues one re-review of the new head, whatever on_new_commits says, flagged as a follow-up that the request spent', async () => {
    const r = rig({ quietMinutes: 0, onNewCommits: false })
    r.pulls.set(1, { head: NEW, users: [] })
    r.reviews.set(1, [requestReview()])
    request(1)
    const first = await headMovePass(r.deps)
    assert.equal(first.queued, 1)
    const [job] = queued()
    assert.deepEqual([job?.rereview, job?.ownerRequested, job?.requestSpent], [true, true, true])
    await headMovePass(r.deps)
    await headMovePass(r.deps)
    assert.equal(queued().length, 1, 'never twice for a head')
    assert.deepEqual(dismissals(r), [], 'a push alone clears nothing')
    assert.notEqual(rowOf(1), null)
  })

  it('follows its own request even where the owner was taken off by hand: only a later review takes it back', async () => {
    const r = rig({ quietMinutes: 0, onNewCommits: false })
    r.pulls.set(1, { head: NEW, users: [] })
    r.reviews.set(1, [requestReview()])
    r.gh.on(
      '/repos/acme/api/issues/',
      json(200, [{ event: 'review_request_removed', requested_reviewer: { login: OWNER } }]),
    )
    request(1)
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it('waits out the quiet period first', async () => {
    const r = rig({ quietMinutes: 10 })
    r.pulls.set(1, { head: NEW, users: [] })
    r.reviews.set(1, [requestReview()])
    request(1)
    assert.equal((await headMovePass(r.deps)).queued, 0)
    r.clock.set(T0 + 11 * 60_000)
    assert.equal((await headMovePass(r.deps)).queued, 1)
  })

  it('never for a draft, and never for a closed or a merged pull request', async () => {
    const draft = rig({ quietMinutes: 0 })
    draft.pulls.set(1, { head: NEW, draft: true, users: [] })
    draft.reviews.set(1, [requestReview()])
    request(1)
    assert.equal((await headMovePass(draft.deps)).queued, 0)
    draft.pulls.set(1, { head: NEW, draft: false, users: [] })
    assert.equal((await headMovePass(draft.deps)).queued, 1, 'once it is ready')
    store.close()
    store = await openWatchStore(':memory:')
    store.patchState({ login: OWNER })
    store.pinRepository(REPO, '5001', T0)
    for (const [at, state] of [
      { state: 'closed' as const },
      { state: 'closed' as const, merged: true },
    ].entries()) {
      const n = 2 + at
      const r = rig({ quietMinutes: 0 })
      r.pulls.set(n, { head: NEW, users: [], ...state })
      r.reviews.set(n, [requestReview()])
      request(n)
      assert.equal((await headMovePass(r.deps)).queued, 0)
      assert.equal(store.listJobs().filter((j) => j.number === n && j.headSha === NEW).length, 0)
    }
  })

  it('a moved head whose request the owner’s dismissal already took away is cleared first, and its new head is still queued', async () => {
    const r = rig({ quietMinutes: 0 })
    const f = kept('F1')
    r.pulls.set(1, { head: NEW, users: [] })
    r.reviews.set(1, [requestReview()])
    request(1, { findings: [f] })
    store.dismissFinding({ ...dismissalOf(f), number: 1 })
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.cleared, report.queued], [1, 1])
    assert.equal(dismissals(r)[0]?.message, REQUEST_WITHDRAW_MESSAGES.request_owner_dismissed)
  })

  it('the owner by hand since: PRowlet’s follow-up does not stand in for a request they have replaced', async () => {
    const r = rig({ quietMinutes: 0 })
    r.pulls.set(1, { head: NEW, users: [] })
    r.reviews.set(1, [requestReview(), byHand(105, 'APPROVED')])
    request(1)
    assert.equal((await headMovePass(r.deps)).queued, 0)
    assert.equal(queued().length, 0)
  })
})

describe('the request reserve', () => {
  it('a standing request is read through the guarded-free port while the reserve holds, so it is never left for the hourly reset', async () => {
    const r = rig()
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    request(1)
    const RESET_S = T0 / 1000 + 600
    const reserve = createReserve({ clock: r.deps.clock, limit: () => 500 })
    r.gh.on(
      '/rate',
      json(200, {}, { 'x-ratelimit-remaining': '9', 'x-ratelimit-reset': String(RESET_S) }),
    )
    const observed = reserve.observe(r.gh)
    await observed.get('/rate')
    r.deps.http = reserve.guard(observed)
    r.deps.reserve = { heldUntil: reserve.heldUntil, approvedHttp: observed }
    r.gh.clear()
    const report = await headMovePass(r.deps)
    assert.equal(dismissals(r).length, 1)
    assert.equal(report.cleared, 1)
  })
})

describe('a dry pass', () => {
  it('counts what it would take back, builds no writer and writes nothing', async () => {
    const r = rig({ dry: true })
    stopRequesting(r)
    r.reviews.set(1, [requestReview()])
    request(1)
    request(2, { writing: true })
    r.reviews.set(2, [requestReview()])
    const report = await headMovePass(r.deps)
    assert.deepEqual(
      [report.wouldClear, report.cleared, r.mutable.writerBuilds, r.w.calls.length],
      [1, 0, 0, 0],
    )
    assert.equal(rowOf(1)?.state, 'standing')
    assert.equal(rowOf(2)?.state, 'writing', 'a dry pass does not record a found request either')
    assert.ok(
      store.listEvents(10).some((e) => e.detail.includes('take back 1 request for changes')),
    )
  })
})

describe('an approval held while a request stands', () => {
  it('waits while the request stands and is given once the request is gone', async () => {
    const r = rig()
    // a clean Comment held back by the request, with the record of the review that made it
    ;(() => {
      const job: NewJob = {
        repo: REPO,
        number: 2,
        headSha: OLD,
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
          number: 2,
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
        kind: 'posted',
        reviewId: 3131,
        postedHead: OLD,
        repositoryId: '5001',
        holdsApproval: true,
      })
      store.saveReviewRecord(recordOf(claimed.id, 2, OLD, []))
    })()
    // a live request of PRowlet's own stands on the same pull request, written by an earlier job
    const writer = finished(2, sha(0xc3), T0 - 90_000)
    store.logChangeRequest({
      jobId: writer,
      repo: REPO,
      number: 2,
      headSha: sha(0xc3),
      repositoryId: '5001',
      now: T0,
    })
    store.recordChangeRequest(writer, REVIEW, T0)
    r.reviews.set(2, [requestReview(sha(0xc3))])
    // (a request on another head would be re-reviewed: keep this one out of the pass by deferring it)
    store.deferChangeRequest(writer, T0 + 3_600_000)
    await headMovePass(r.deps)
    assert.deepEqual(r.w.approved(), [], 'the request holds the approval')
    assert.equal(store.listApprovalHolds(10, Number.MAX_SAFE_INTEGER).length, 1)
    store.settleChangeRequest(writer, 'fixed', T0)
    await headMovePass(r.deps)
    assert.equal(r.w.approved().length, 1, 'given once it is gone')
  })
})

describe('what a pass costs', () => {
  it('with no live row, nothing more is read from GitHub than for the same pull requests before: an empty ledger costs no read', async () => {
    const r = rig()
    r.pulls.set(1, { head: OLD })
    const id = finished(1, OLD, T0 - 40_000, 'needs_you')
    store.saveReviewRecord(recordOf(id, 1, OLD, []))
    await headMovePass(r.deps)
    const baseline = r.gh.paths()
    r.gh.clear()
    // the same pass over an empty ledger again, and then over a store that has had rows that were settled
    const done = finished(3, OLD)
    store.logChangeRequest({
      jobId: done,
      repo: REPO,
      number: 3,
      headSha: OLD,
      repositoryId: '5001',
      now: T0,
    })
    store.settleChangeRequest(done, 'closed', T0)
    await headMovePass(r.deps)
    assert.deepEqual(
      r.gh.paths().filter((p) => p.includes('/pulls/1')),
      baseline.filter((p) => p.includes('/pulls/1')),
    )
    assert.deepEqual(
      r.gh.paths().filter((p) => p.includes('/pulls/3')),
      [],
      'a settled row is not read',
    )
  })

  it('one live row adds one pull read and one reviews read per pass while it is kept, and no more when it is taken back', async () => {
    const kept1 = rig()
    kept1.reviews.set(1, [requestReview()])
    request(1)
    await headMovePass(kept1.deps)
    assert.deepEqual(
      kept1.gh.paths().length,
      2,
      'kept: the pull request is read, and the reviews once to see that the request is still there',
    )
    assert.equal(reads(kept1, 1), 1)
    store.close()
    store = await openWatchStore(':memory:')
    store.patchState({ login: OWNER })
    store.pinRepository(REPO, '5001', T0)
    const gone = rig()
    stopRequesting(gone)
    gone.reviews.set(1, [requestReview()])
    request(1)
    await headMovePass(gone.deps)
    assert.equal(
      gone.gh.paths().length,
      4,
      'taken back: the pull request, the look that it is still there, the proof, and the head again before the dismissal',
    )
    assert.equal(reads(gone, 1), 2)
  })
})

describe('a later review with the old problem fixed and a new one at its level', () => {
  const F1 = kept('F1')
  const F9 = kept('F9', { file: 'src/c.ts', line: 7 })
  const later = (findings: KeptFinding[], over: Partial<NewReviewRecord> = {}) => {
    request(1)
    const next = finished(1, NEW, T0 - 20_000)
    store.saveReviewRecord(
      recordOf(next, 1, NEW, findings, {
        coverage: answeredFixed([keyOf(F1)]),
        lenses: FOLLOWUP,
        ...over,
      }),
    )
  }
  const pass = async (r: Rig) => {
    r.pulls.set(1, { head: NEW })
    r.reviews.set(1, [requestReview()])
    for (const at of [0, 1, 25]) {
      r.clock.set(T0 + at * 60 * 60_000)
      await headMovePass(r.deps)
    }
  }

  it('keeps the request standing over several passes', async () => {
    const r = rig({ quietMinutes: 0 })
    later([F9])
    await pass(r)
    assert.deepEqual(dismissals(r), [])
    assert.equal(rowOf(1)?.state, 'standing')
  })

  it('also when the deeper reading did not finish', async () => {
    const r = rig({ quietMinutes: 0 })
    later([], {
      lenses: [...FOLLOWUP, { lens: 'deep-trace', ran: false, findings: null, why: 'x' }],
    })
    await pass(r)
    assert.deepEqual(dismissals(r), [])
  })

  it('is taken back once nothing new at the level is there', async () => {
    const r = rig({ quietMinutes: 0 })
    later([kept('F9', { severity: 'minor' })])
    await pass(r)
    assert.deepEqual(
      dismissals(r).map((d) => d.message),
      [REQUEST_WITHDRAW_MESSAGES.request_fixed],
    )
  })

  it('is taken back once the owner dismissed the new one too', async () => {
    const r = rig({ quietMinutes: 0 })
    later([F9])
    store.dismissFinding({ ...dismissalOf(F9), number: 1 })
    await pass(r)
    assert.equal(dismissals(r).length, 1)
  })
})

describe('a request after the pull request was given another base branch', () => {
  /** A later review of the new head with nothing requesting, made against `read`. */
  const later = (read: string | undefined): void => {
    request(1, { head: OLD })
    const jobId = finished(1, NEW, T0 - 20_000)
    const coverage = answeredFixed([keyOf(kept('F1'))])
    delete coverage.baseRef
    store.saveReviewRecord(
      recordOf(jobId, 1, NEW, [], {
        createdAt: T0 - 10_000,
        lenses: FOLLOWUP,
        coverage: { ...coverage, ...(read === undefined ? {} : { baseRef: read }) },
      }),
    )
  }

  for (const [name, read, now] of [
    ['the review read the branch it had before', 'main', 'release'],
    ['the record does not say which branch it read', undefined, 'main'],
  ] as const) {
    it(`is not taken back when ${name}, with a new commit too`, async () => {
      const r = rig({ quietMinutes: 0 })
      r.pulls.set(1, { head: NEW, baseRef: now })
      r.reviews.set(1, [requestReview(OLD)])
      later(read)
      await headMovePass(r.deps)
      assert.deepEqual(dismissals(r), [])
      assert.equal(rowOf(1)?.state, 'standing')
    })
  }

  for (const [name, branch] of [
    ['the review read the new branch', 'release'],
    ['the branch was changed and changed back', 'main'],
  ] as const) {
    it(`is taken back when ${name}`, async () => {
      const r = rig({ quietMinutes: 0 })
      r.pulls.set(1, { head: NEW, baseRef: branch })
      r.reviews.set(1, [requestReview(OLD)])
      later(branch)
      await headMovePass(r.deps)
      assert.equal(dismissals(r).length, 1)
    })
  }

  it('queues the one review of a new commit that came with the new branch', async () => {
    const r = rig({ quietMinutes: 0 })
    r.pulls.set(1, { head: NEW, baseRef: 'release', users: [] })
    r.reviews.set(1, [requestReview(OLD)])
    request(1)
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, dismissals(r)], [1, []])
  })

  it('reads the same commit again, once, when only the branch changed', async () => {
    const r = rig({ quietMinutes: 0 })
    r.pulls.set(1, { baseRef: 'release', users: [] })
    r.reviews.set(1, [requestReview(OLD)])
    request(1)
    const before = store.listJobs().find((j) => j.number === 1)
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, dismissals(r)], [1, []])
    const job = store.listJobs().find((j) => j.number === 1)
    assert.deepEqual([job?.id, job?.state, job?.baseRef], [before?.id, 'queued', 'release'])
    assert.equal(rowOf(1)?.state, 'standing')
    assert.ok(
      store
        .listEvents(50)
        .some((e) =>
          /the base branch changed while PRowlet's request for changes stands$/.test(e.detail),
        ),
    )
    assert.equal((await headMovePass(r.deps)).queued, 0, 'once for each change')
  })

  it('reads the commit that fixed it again when the branch changed while that review ran', async () => {
    const r = rig({ quietMinutes: 0 })
    r.pulls.set(1, { head: NEW, baseRef: 'release', users: [] })
    r.reviews.set(1, [requestReview(OLD)])
    later('main')
    const report = await headMovePass(r.deps)
    assert.deepEqual([report.queued, dismissals(r)], [1, []])
    assert.equal(store.listJobs().find((j) => j.headSha === NEW)?.state, 'queued')
  })

  for (const [name, setup] of [
    ['a draft', { pull: { draft: true } }],
    ['a paused PRowlet', { paused: true }],
    ['a commit that was read against this base', { pull: { baseRef: 'main' } }],
  ] as const) {
    it(`queues nothing for ${name}`, async () => {
      const r = rig({ quietMinutes: 0 })
      r.pulls.set(1, { baseRef: 'release', users: [], ...('pull' in setup ? setup.pull : {}) })
      r.reviews.set(1, [requestReview(OLD)])
      request(1)
      if ('paused' in setup) store.patchState({ paused: true, pausedAt: T0 })
      assert.equal((await headMovePass(r.deps)).queued, 0)
      assert.equal(rowOf(1)?.state, 'standing')
    })
  }
})

describe('a live request whose pull request cannot be read', () => {
  const PULL = '/repos/acme/api/pulls/1$'
  const reads = (r: Rig): number => r.gh.calls.filter((c) => c.path === PULL.slice(0, -1)).length

  it('is read again after a wait that doubles up to an hour, and as ever once it reads', async () => {
    const r = rig()
    request(1)
    r.deps.memory = { unread: '', dry: '', wait: '' }
    r.gh.on(PULL, json(404, { message: 'Not Found' }))
    for (const minutes of [5, 10, 20, 40, 60, 60]) {
      const before = reads(r)
      await headMovePass(r.deps)
      assert.equal(reads(r), before + 1, `due after the wait before ${minutes} minutes`)
      r.clock.set(r.clock.now() + minutes * 60_000 - 1)
      await headMovePass(r.deps)
      assert.equal(reads(r), before + 1, `not before ${minutes} minutes`)
      r.clock.set(r.clock.now() + 1)
    }
    r.gh.on(PULL, json(200, pullJson({ number: 1, head: OLD, users: [OWNER] })))
    await headMovePass(r.deps)
    assert.equal(r.deps.memory.requestUnread?.size, 0)
  })

  it('forgets the waits of requests that are over, and a dry pass defers nothing', async () => {
    const r = rig()
    request(1)
    request(2)
    const memory: NonNullable<Rig['deps']['memory']> = { unread: '', dry: '', wait: '' }
    r.deps.memory = memory
    r.gh.on(PULL, json(404, { message: 'Not Found' }))
    r.gh.on('/repos/acme/api/pulls/2$', json(404, { message: 'Not Found' }))
    await headMovePass({ ...r.deps, dry: true })
    await headMovePass({ ...r.deps, dry: true })
    assert.equal(reads(r), 2, 'due again at once')
    const waits = (): number[] => [...(memory.requestUnread?.keys() ?? [])]
    assert.deepEqual(waits(), [])
    await headMovePass(r.deps)
    assert.equal(waits().length, 2)
    const over = rowOf(2)
    assert.ok(over)
    store.settleChangeRequest(over.jobId, 'merged', r.clock.now())
    r.clock.set(r.clock.now() + 5 * 60_000)
    await headMovePass(r.deps)
    assert.deepEqual(waits(), [rowOf(1)?.jobId])
  })

  it('is not deferred when every read would fail, and one that reads is read at every pass', async () => {
    const r = rig()
    request(1)
    r.gh.on(PULL, json(401, { message: 'Bad credentials' }))
    await headMovePass(r.deps)
    await headMovePass(r.deps)
    assert.equal(reads(r), 2)
    r.gh.on(PULL, json(200, pullJson({ number: 1, head: OLD, users: [OWNER] })))
    await headMovePass(r.deps)
    await headMovePass(r.deps)
    assert.ok(reads(r) >= 4)
  })
})
