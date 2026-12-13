// What the pull request page says in words: the item left at an earlier commit, the review's outcome line, the findings
// from the worst down, and the header's state with what to do next.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { keyOfKept } from '../../src/core/earlierFindings.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type { PullDetail } from '../../src/core/pullDetail.js'
import { pullStory, reviewLine, seenOf } from '../../src/core/pullStory.js'
import { QUEUE_SECTIONS, stateWords } from '../../src/core/stateWords.js'
import type { StoredNotification } from '../../src/core/notifications.js'
import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import type { QueuedJob } from '../../src/core/watch-types.js'
import type {
  KeptFinding,
  NewReviewRecord,
  PullSince,
  StoredOutcome,
} from '../../src/core/watch-ports.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import { pullView } from '../../src/core/views.js'

const NOW = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const A = 'a'.repeat(40)
const B = 'b'.repeat(40)
const WHY = 'The pull request changed after the review read it, so it needs a fresh look.'

const note = (over: Partial<StoredNotification> = {}): StoredNotification => ({
  id: 1,
  kind: 'needs_you',
  jobId: 1,
  repo: 'acme/api',
  number: 412,
  headSha: A,
  title: 'Add retry',
  summary: WHY,
  counts: null,
  reviewId: null,
  condition: null,
  episode: null,
  dry: false,
  createdAt: NOW - 10 * MIN,
  notifiedAt: NOW - 10 * MIN,
  attempts: 0,
  retryAt: null,
  lastTouchedAt: null,
  reminded: false,
  reminderOf: null,
  touchRetryAt: null,
  ...over,
})

const job = (over: Partial<QueuedJob> = {}): QueuedJob => ({
  id: 1,
  repo: 'acme/api',
  number: 412,
  headSha: A,
  baseSha: 'c'.repeat(40),
  baseRef: 'main',
  title: 'Add retry',
  author: 'octocat',
  via: 'user',
  state: 'done',
  source: 'search',
  attempts: 0,
  failure: null,
  findings: null,
  dry: false,
  promoted: true,
  lastFailedAt: null,
  rereview: false,
  ownerRequested: true,
  requestSpent: false,
  asked: 0,
  createdAt: NOW - 20 * MIN,
  updatedAt: NOW - 10 * MIN,
  ...over,
})

const finding = (
  id: string,
  severity: string,
  file: string,
  line: number,
  kept = true,
): KeptFinding =>
  ({
    id,
    severity,
    category: 'correctness',
    file,
    line,
    endLine: null,
    text: `${id} title\nbody`,
    kept,
    lens: 'correctness',
    verdict: 'confirmed',
  }) as KeptFinding

const record = (over: Partial<NewReviewRecord> = {}): NewReviewRecord =>
  ({
    jobId: 1,
    repo: 'acme/api',
    number: 412,
    headSha: A,
    baseSha: 'c'.repeat(40),
    gate: 'REVISE',
    reasons: ['surviving_finding'],
    findingsText: '',
    findings: [
      finding('n1', 'nit', 'a.ts', 1),
      finding('m1', 'minor', 'z.ts', 9),
      finding('m0', 'minor', 'b.ts', 3),
      finding('x1', 'blocker', 'q.ts', 40),
      finding('j1', 'major', 'a.ts', 2),
      finding('r1', 'blocker', 'a.ts', 1, false),
    ],
    draftText: '',
    coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
    lenses: [],
    postedKind: 'nothing',
    reviewId: null,
    model: null,
    costUsd: null,
    costPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: NOW - 10 * MIN,
    ...over,
  }) as unknown as NewReviewRecord

const detailOf = (over: Partial<NewReviewRecord> = {}): PullDetail => {
  const detail = pullDetail({ record: record(over), usage: [] })
  assert.ok(detail)
  return detail
}

// The review of commit A ended REVISE with a blocker; the author pushed commit B meanwhile, so nothing was posted
// and the owner was told; B waits in the backlog.
const moved = (jobB: Partial<QueuedJob> = {}) =>
  pullView({
    repo: 'acme/api',
    number: 412,
    notifications: [note()],
    jobs: [
      job(),
      job({
        id: 2,
        headSha: B,
        state: 'backlog',
        createdAt: NOW - 5 * MIN,
        updatedAt: NOW - 5 * MIN,
        ...jobB,
      }),
    ],
    outcomes: [
      {
        jobId: 1,
        kind: 'needs_you',
        repo: 'acme/api',
        number: 412,
        postedHead: A,
        reviewId: null,
        outcomeAt: NOW - 10 * MIN,
      } as never,
    ],
    events: [],
    state: INITIAL_WATCH_STATE,
    now: NOW,
  })

describe('a head that moved during a review', () => {
  it('still lists the item left at the earlier commit, with its commit', () => {
    const view = moved()
    const waiting = view.notifications.filter((n) => n.waiting)
    assert.equal(waiting.length, 1)
    assert.equal(waiting[0]?.commit, A)
    assert.equal(waiting[0]?.why, WHY)
  })

  it('stops listing it once the new commit is queued or being reviewed', () => {
    for (const state of ['queued', 'reviewing'] as const) {
      const view = moved({ state })
      assert.equal(view.notifications.filter((n) => n.waiting).length, 0, state)
    }
  })

  it('says in one line what the review decided, which commit it read and that it is not the head now', () => {
    const view = moved()
    const story = pullStory(view, detailOf())
    assert.equal(story.head, B)
    assert.equal(story.review?.commit, A)
    assert.equal(story.review?.moved, true)
    assert.equal(
      story.review?.line,
      'Posted nothing: the author pushed a new commit while PRowlet was reviewing. Not approved: 1 blocker',
    )
  })

  it('puts the backlog job in words with what it needs from the owner', () => {
    const story = pullStory(moved(), detailOf())
    assert.equal(story.state?.label, `The new commit ${B.slice(0, 7)} is waiting for you`)
    assert.equal(story.state?.next, 'PRowlet reviews it when you ask.')
    assert.equal(story.state?.review, true)
  })
})

describe('a newer commit that was not the reason', () => {
  const other = 'The change touches files that need your own review.'
  const storyWith = (over: Partial<StoredNotification>) =>
    pullStory(
      pullView({
        repo: 'acme/api',
        number: 412,
        notifications: [note({ summary: other, ...over })],
        jobs: [job(), job({ id: 2, headSha: B, state: 'backlog' })],
        outcomes: [],
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      }),
      detailOf(),
    )

  it('keeps the stored reason once it is no longer waiting, and says apart that the pull request moved on', () => {
    const story = storyWith({ lastTouchedAt: NOW })
    assert.equal(story.review?.moved, true)
    assert.equal(
      story.review?.line,
      'Posted nothing: the change touches files that need your own review. Not approved: 1 blocker',
    )
  })

  it('points to "Why it needs you" while the same reason is waiting there', () => {
    assert.equal(storyWith({}).review?.line, 'Posted nothing. Not approved: 1 blocker')
  })
})

describe('the findings', () => {
  it('come worst first, then by file and line, with the counts of those that stood', () => {
    const detail = detailOf()
    assert.deepEqual(
      detail.findings.map((f) => f.id),
      ['r1', 'x1', 'j1', 'm0', 'm1', 'n1'],
    )
    assert.deepEqual(detail.counts, { blocker: 1, major: 1, minor: 2, nit: 1 })
  })
})

describe('the outcome line', () => {
  const one = (
    over: Partial<NewReviewRecord>,
    movedNow = false,
    why: string | null = null,
  ): string => reviewLine(detailOf(over), movedNow, why)
  const clean = { findings: [], gate: 'PASS' as const, reasons: [] }
  it('says approved', () => assert.equal(one({ ...clean, postedKind: 'approval' }), 'Approved'))
  it('counts the findings of a Comment', () =>
    assert.equal(
      one({
        postedKind: 'comment',
        findings: [
          finding('a', 'minor', 'a.ts', 1),
          finding('b', 'nit', 'a.ts', 2),
          finding('c', 'nit', 'a.ts', 3),
        ],
      }),
      'Posted a Comment with 3 findings',
    ))
  it('says a clean Comment found nothing blocking', () =>
    assert.equal(
      one({ ...clean, postedKind: 'comment' }),
      'Posted a Comment: no blocking findings',
    ))
  it('names a blocker beside a private draft', () =>
    assert.equal(
      one({ postedKind: 'draft' }),
      'Not approved: 1 blocker. Kept as a private draft with 5 findings',
    ))
  it('gives PRowlet’s own reason when it posted nothing and the head did not move', () =>
    assert.equal(
      one(
        { findings: [], gate: 'PASS', postedKind: 'nothing' },
        false,
        'The change was too big to review in full, so it needs your own review.',
      ),
      'Posted nothing: the change was too big to review in full, so it needs your own review',
    ))
})

describe('the header state', () => {
  const words = (state: QueuedJob['state'], extra = {}) =>
    stateWords({ state, commit: 'bbbbbbb', hasEarlier: true, ...extra })
  it('says queued with its place, and what holds it', () => {
    assert.equal(words('queued', { place: 2 })?.label, 'Queued for review · place 2')
    assert.match(words('queued', { place: 1, held: 'paused' })?.label ?? '', /reviews are paused/)
    assert.match(words('queued', { held: 'paused' })?.next ?? '', /Resume/)
    assert.match(words('queued', { held: 'usage_limit' })?.label ?? '', /usage limit/)
  })
  it('says reviewing, failed and the backlog without an earlier review', () => {
    assert.equal(words('reviewing')?.label, 'Reviewing now')
    assert.match(words('failed', { failure: 'the review ran out of time' })?.label ?? '', /failed/)
    assert.equal(words('failed')?.review, true)
    assert.match(
      words('backlog', { hasEarlier: false })?.label ?? '',
      /^In the backlog: open at the first start/,
    )
  })
  it('shares the backlog words with `prowlet queue`', () => {
    const note = QUEUE_SECTIONS.find((s) => s.state === 'backlog')?.note ?? ''
    assert.ok(note.startsWith('open at the first start, not reviewed unless asked'))
    assert.ok(
      (words('backlog', { hasEarlier: false })?.label ?? '').includes(
        'open at the first start, not reviewed unless asked',
      ),
    )
  })
})

describe('when nothing waits', () => {
  it('says what happened last and what comes next', () => {
    const view = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [],
      jobs: [job()],
      outcomes: [
        {
          jobId: 1,
          kind: 'approved',
          repo: 'acme/api',
          number: 412,
          postedHead: A,
          reviewId: null,
          outcomeAt: NOW,
        } as never,
      ],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    const story = pullStory(view, null)
    assert.equal(story.happened, `PRowlet approved commit ${A.slice(0, 7)}.`)
    assert.match(story.next, /unless the author pushes a new commit/)
  })
})

describe('which finding carries Dismiss', () => {
  it('gives the finding that holds the approval its holding id, once, and the others none', () => {
    const rec = record()
    const key = keyOfKept(rec.findings.find((f) => f.id === 'x1') as KeptFinding)
    const detail = pullDetail({ record: rec, usage: [], holding: [{ id: 'F1', key }] })
    assert.ok(detail)
    assert.deepEqual(
      detail.findings.filter((f) => f.holdId !== null).map((f) => [f.id, f.holdId]),
      [['x1', 'F1']],
    )
  })
})

describe('which finding carries Dismiss when a refuted one shares its fingerprint', () => {
  it('gives the id to the kept finding, never to the refuted one that sorts first', () => {
    const same = (id: string, severity: string, kept: boolean): KeptFinding =>
      ({ ...finding(id, severity, 'same.ts', 5, kept), text: 'same title\nbody' }) as KeptFinding
    const rec = record({ findings: [same('r2', 'blocker', false), same('k2', 'minor', true)] })
    const key = keyOfKept(rec.findings.find((f) => f.id === 'k2') as KeptFinding)
    const detail = pullDetail({ record: rec, usage: [], holding: [{ id: 'F9', key }] })
    assert.ok(detail)
    assert.deepEqual(
      detail.findings.map((f) => [f.id, f.holdId]),
      [
        ['r2', null],
        ['k2', 'F9'],
      ],
    )
  })
})

describe('a dropped job and a dry needs-you notice', () => {
  it('gives the reason a job was dropped', () => {
    const story = pullStory(
      pullView({
        repo: 'acme/api',
        number: 412,
        notifications: [],
        jobs: [job({ state: 'dropped', failure: 'pull_request_closed' })],
        outcomes: [],
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      }),
      null,
    )
    assert.match(story.pending ?? '', /^Why it was dropped: /)
  })

  it('takes the reason of the line from a real needs-you notice, never a dry one', () => {
    const view = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [
        note({ id: 2, dry: true, summary: 'A dry run would have stopped here.', createdAt: NOW }),
        note({ id: 1, dry: false }),
      ],
      jobs: [job()],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    const story = pullStory(view, detailOf({ postedKind: 'nothing' } as never))
    assert.doesNotMatch(story.review?.line ?? '', /dry run would/)
    assert.match(story.review?.line ?? '', /^Posted nothing/)
  })
})

describe('a failed review', () => {
  const failed = (jobOver: Partial<QueuedJob>, notes: StoredNotification[]) =>
    pullStory(
      pullView({
        repo: 'acme/api',
        number: 412,
        notifications: notes,
        jobs: [job({ state: 'failed', attempts: 2, ...jobOver })],
        outcomes: [],
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      }),
      null,
    )

  it('has one reason: the sentence of its failed notice, the one the Failed list shows', () => {
    const story = failed({ failure: null }, [
      note({ kind: 'failed', summary: 'Claude exited with an error (is it signed in?)' }),
    ])
    assert.equal(
      story.pending,
      'Why it failed: Claude exited with an error (is it signed in?). It was tried 2 times.',
    )
  })

  it('falls back to the sentence stored on the job when it has no failed notice', () => {
    const story = failed({ failure: 'engine:budget' }, [])
    assert.equal(
      story.pending,
      'Why it failed: the review reached its spending cap. It was tried 2 times.',
    )
  })
})

describe('a commit left to the owner with no review kept', () => {
  const left = (summary: string) =>
    pullStory(
      pullView({
        repo: 'acme/api',
        number: 412,
        notifications: [note({ summary })],
        jobs: [job()],
        outcomes: [],
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      }),
      null,
    )

  it('says no review ran when PRowlet stopped before reading the commit', () => {
    for (const reason of ['fork', 'sensitive_files', 'too_big'] as const) {
      const story = left(NEEDS_YOU_SUMMARIES[reason])
      assert.equal(story.notRun, true, reason)
      assert.match(story.pending ?? '', /^No review ran for this commit/, reason)
    }
  })

  it('says the review ran when it ended in a verdict PRowlet could not act on', () => {
    for (const reason of ['unknown_gate', 'gate_stop', 'inconsistent_verdict'] as const) {
      const story = left(NEEDS_YOU_SUMMARIES[reason])
      assert.equal(story.notRun, false, reason)
      assert.match(story.pending ?? '', /^The review ran, but PRowlet kept nothing from it/, reason)
    }
  })
})

// What the head-move pass saw after PRowlet spoke: a merge, a close or a push that brought no job. The page reads it
// the way the Approved and Commented lists do, so the two never disagree about the same pull request.
describe('what the head-move pass saw after the review', () => {
  const C = 'c'.repeat(40)
  const approved = {
    jobId: 1,
    kind: 'approved',
    repo: 'acme/api',
    number: 412,
    postedHead: A,
    reviewId: null,
    outcomeAt: NOW,
    approvalSettled: false,
  } as unknown as StoredOutcome
  const approvedView = () =>
    pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [],
      jobs: [job()],
      outcomes: [approved],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
  const facts = (head: string, state: 'open' | 'closed' | 'merged', at = NOW + MIN): PullSince => ({
    seen: { head, lastReadAt: at, state, stateAt: at },
    jobs: [],
  })
  const storyWith = (f: PullSince, onNewCommits = true, detail: PullDetail | null = null) => {
    const view = approvedView()
    return pullStory(view, detail, seenOf(view, f, approved, onNewCommits))
  }

  it('says merged, and offers no Review', () => {
    const story = storyWith(facts(A, 'merged'))
    assert.equal(story.ended, 'merged')
    assert.equal(story.canReview, false)
    assert.match(story.next, /is merged, so nothing more happens/)
    assert.doesNotMatch(story.next, /unless the author pushes/)
  })

  it('says closed, and offers no Review', () => {
    const story = storyWith(facts(A, 'closed'))
    assert.equal(story.ended, 'closed')
    assert.equal(story.canReview, false)
    assert.match(story.next, /is closed, so nothing more happens/)
  })

  it('takes the head from the pass when it moved with no job queued, and says a follow-up is coming', () => {
    const detail = detailOf({ postedKind: 'approval' } as never)
    const story = storyWith(facts(C, 'open'), true, detail)
    assert.equal(story.head, C)
    assert.equal(story.review?.moved, true)
    assert.equal(story.ended, null)
    assert.equal(story.canReview, true)
    assert.match(story.next, /follow-up once the quiet period passes/)
    assert.doesNotMatch(story.next, /Nothing more happens/)
  })

  it('says nothing follows on its own when follow-up reviews are off', () => {
    const story = storyWith(facts(C, 'open'), false)
    assert.equal(story.head, C)
    assert.match(story.next, /does not review it on its own: ask for a review/)
  })

  it('keeps the old words when the head is the one reviewed', () => {
    const story = storyWith(facts(A, 'open'))
    assert.equal(story.head, A)
    assert.match(story.next, /Nothing more happens unless the author pushes/)
    assert.equal(story.canReview, true)
  })

  it('ignores a read made before the review', () => {
    const story = storyWith(facts(C, 'merged', NOW - MIN))
    assert.equal(story.head, A)
    assert.equal(story.ended, null)
  })

  it('offers no Review while one is queued or running', () => {
    const view = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [],
      jobs: [job({ state: 'reviewing' })],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    assert.equal(pullStory(view, null).canReview, false)
  })
})
