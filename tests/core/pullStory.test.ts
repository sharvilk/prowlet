// What the pull request page says in words: the item left at an earlier commit, the review's outcome line, the findings
// from the worst down, and the header's state with what to do next.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ACCEPTED_RISK_SENTENCE } from '../../src/core/changeRequest.js'
import { keyOfKept } from '../../src/core/earlierFindings.js'
import {
  WITHDRAWN_LINES,
  budgetReason,
  engineReason,
  failureSentence,
} from '../../src/core/history.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type { PullDetail } from '../../src/core/pullDetail.js'
import { pullStory, reviewLine, seenOf } from '../../src/core/pullStory.js'
import type { PullStory } from '../../src/core/pullStory.js'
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
import { NEEDS_YOU_SUMMARIES, SCAN_UNREAD_SUMMARY } from '../../src/core/publication-policy.js'
import { pullView } from '../../src/core/views.js'
import type { PullView } from '../../src/core/views.js'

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
    assert.equal(
      story.review?.line.includes('2 blockers'),
      false,
      'a refuted blocker does not hold the approval',
    )
  })

  it('puts the backlog job in words with what it needs from the owner', () => {
    const story = pullStory(moved(), detailOf())
    assert.equal(story.state?.label, `The new commit ${B.slice(0, 7)} is waiting for you`)
    assert.equal(story.state?.next, 'PRowlet reviews it when you ask.')
    assert.equal(story.state?.review, true)
  })
})

describe('an earlier review with something after it', () => {
  it('says why the newest review failed or was dropped, and only then', () => {
    const ended = (over: Partial<QueuedJob>, detail: PullDetail | null = detailOf()) =>
      pullStory(moved(over), detail)
    const failed = ended({ state: 'failed', failure: 'it ran out of time', attempts: 2 })
    assert.match(failed.trouble ?? '', /^Why it failed: .*It was tried 2 times\.$/)
    assert.equal(failed.pending, null, 'a review is kept, so none is missing')
    assert.match(ended({ state: 'dropped' }).trouble ?? '', /^Why it was dropped: /)
    assert.equal(ended({ state: 'queued' }).trouble, null)
    // with no review kept the same words are the reason there is none
    const alone = ended({ state: 'failed', failure: 'it ran out of time' }, null)
    assert.match(alone.pending ?? '', /^Why it failed: /)
    assert.equal(alone.trouble, null)
  })

  it('says that an approval no longer stands, and why when the history has it', () => {
    const story = (
      withdrawn: boolean,
      detail: string | null,
      over: { ended?: 'merged' | 'closed'; forgotten?: boolean; at?: number } = {},
    ) => {
      const view = moved({ state: 'done' })
      const approved: PullView = {
        ...view,
        // the outcome is forgotten once the pull request is closed
        outcomes: over.forgotten
          ? []
          : [{ kind: 'approved', headSha: A, at: NOW - MIN, withdrawn }],
        activity:
          detail === null
            ? []
            : [
                {
                  id: 1,
                  at: over.at ?? NOW,
                  kind: 'other' as never,
                  repo: 'acme/api',
                  number: 412,
                  headSha: null,
                  detail,
                },
              ],
      }
      const seen = {
        since: over.ended === undefined ? null : { word: over.ended, asOf: null },
        head: null,
        onNewCommits: false,
        approvalOver: withdrawn,
      }
      return pullStory(approved, detailOf({ postedKind: 'approval' }), seen).takenBack
    }
    const line = WITHDRAWN_LINES.head_moved_approval_proven
    assert.equal(
      story(true, line),
      'PRowlet dismissed its approval: new commits arrived after it approved.',
    )
    assert.equal(story(true, null), 'It no longer stands on GitHub.')
    assert.equal(story(false, line), null)
    assert.equal(story(false, null, { ended: 'merged' }), null, 'one that stood at the merge')
    assert.equal(
      story(true, line, { ended: 'merged' }),
      'PRowlet dismissed its approval: new commits arrived after it approved.',
      'a merge does not bring back an approval that was dismissed before it',
    )
    assert.equal(
      story(true, WITHDRAWN_LINES.closed_approval_proven, { ended: 'closed', forgotten: true }),
      'PRowlet dismissed its approval: the pull request was closed without merging.',
    )
    assert.equal(
      story(true, line, { at: Date.parse(detailOf().reviewedAt) - MIN }),
      'It no longer stands on GitHub.',
      'the reason of an approval before this one is not this one’s',
    )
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
    const detail = detailOf({ postedKind: 'comment' })
    assert.deepEqual(
      detail.findings.map((f) => f.id),
      ['r1', 'x1', 'j1', 'm0', 'm1', 'n1'],
    )
    assert.deepEqual(detail.counts, { blocker: 1, major: 1, minor: 2, nit: 1 })
    // a private draft lists the refuted finding too, but a refuted finding is not a problem: it is in no count
    assert.deepEqual(detailOf({ postedKind: 'draft' }).counts, {
      blocker: 1,
      major: 1,
      minor: 2,
      nit: 1,
    })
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

describe('a request for changes in the story', () => {
  const posted = (summary: string): ReturnType<typeof pullView> =>
    pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ kind: 'posted', summary, counts: { blocker: 1 } })],
      jobs: [job()],
      outcomes: [
        {
          jobId: 1,
          kind: 'posted',
          repo: 'acme/api',
          number: 412,
          postedHead: A,
          reviewId: 5,
          outcomeAt: NOW,
        } as never,
      ],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })

  it('says PRowlet requested changes, and a Comment as a Comment', () => {
    assert.equal(
      pullStory(posted('Requested changes: 1 blocker.'), null).happened,
      `PRowlet requested changes on commit ${A.slice(0, 7)}.`,
    )
    assert.equal(
      pullStory(posted('Not approved because: a check is failing.'), null).happened,
      `PRowlet posted a Comment on commit ${A.slice(0, 7)}.`,
    )
  })

  it('says it from the review notice when the outcome row is gone', () => {
    const view = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ kind: 'posted', summary: 'Requested changes: 1 blocker.' })],
      jobs: [job()],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    assert.match(pullStory(view, null).happened, /and requested changes\./)
    assert.match(pullStory(view, null).pending ?? '', /Requested changes with no findings/)
  })

  it('does not show the words of a request as the reason an approval was held', () => {
    const request = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ kind: 'posted', summary: 'Requested changes: 1 blocker.' })],
      jobs: [job()],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    const held = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ kind: 'posted', summary: 'Not approved because: a conflict.' })],
      jobs: [job()],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    assert.equal(pullStory(request, detailOf({ postedKind: 'changes_requested' })).held, null)
    assert.equal(
      pullStory(held, detailOf({ postedKind: 'comment' })).held,
      'Not approved because: a conflict.',
    )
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

describe('which finding carries Dismiss when two findings share a title', () => {
  it('gives each the number the findings view gave it, by the ids the record stored, not by the order the page lists them', () => {
    const twin = (id: string, line: number, body: string): KeptFinding =>
      ({
        ...finding(id, 'major', 'same.ts', line, true),
        text: `same title\n${body}`,
      }) as KeptFinding
    const rec = record({ findings: [twin('s1', 20, 'one'), twin('s2', 5, 'two')] })
    const key = keyOfKept(rec.findings[0] as KeptFinding)
    const detail = pullDetail({
      record: rec,
      usage: [],
      holding: [
        { id: 'F1', key, storedIds: ['s1'] },
        { id: 'F2', key, storedIds: ['s2'] },
      ],
    })
    assert.ok(detail)
    assert.deepEqual(
      detail.findings.map((f) => [f.id, f.holdId]),
      [
        ['s2', 'F2'],
        ['s1', 'F1'],
      ],
    )
  })
})

describe('which finding carries Dismiss when the view names its stored ids', () => {
  const titled = (id: string, severity: string, body: string): KeptFinding =>
    ({ ...finding(id, severity, 'same.ts', 5, true), text: `same title\n${body}` }) as KeptFinding
  const heldBy = (holding: { id: string; storedIds: string[] }[]): (string | null)[][] => {
    const rec = record({ findings: [titled('s1', 'major', 'one'), titled('n1', 'nit', 'two')] })
    const key = keyOfKept(rec.findings[0] as KeptFinding)
    const detail = pullDetail({
      record: rec,
      usage: [],
      holding: holding.map((h) => ({ ...h, key })),
    })
    assert.ok(detail)
    return detail.findings.map((f) => [f.id, f.holdId])
  }

  it('never gives a finding the view leaves out the Dismiss of one that shares its title', () => {
    assert.deepEqual(
      heldBy([
        { id: 'F1', storedIds: ['s1'] },
        { id: 'F2', storedIds: ['other'] },
      ]),
      [
        ['s1', 'F1'],
        ['n1', null],
      ],
    )
  })

  it('gives both findings of one entry its number', () => {
    assert.deepEqual(heldBy([{ id: 'F1', storedIds: ['s1', 'n1'] }]), [
      ['s1', 'F1'],
      ['n1', 'F1'],
    ])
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
      'Why it failed: the review ran past its budget (review_budget_usd, shared by its passes): this pull request is too big for it. Raise the budget in config.toml, or review it yourself. It was tried 2 times.',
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

  it('does not explain a review dropped by the end of the pull request while one is kept', () => {
    const view = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [],
      jobs: [job({ id: 2, headSha: B, state: 'dropped', failure: 'not_open' })],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    const gone = pullStory(view, detailOf(), seenOf(view, facts(B, 'merged'), approved, true))
    assert.equal(gone.ended, 'merged')
    assert.equal(gone.trouble, null)
  })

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

describe('a review whose outcome row is gone', () => {
  const seenAs = (state: 'open' | 'merged' | 'closed', head = A): PullSince => ({
    seen: { head, lastReadAt: NOW - MIN, state, stateAt: NOW - MIN },
    jobs: [],
  })
  const view = (over: Partial<Parameters<typeof pullView>[0]> = {}) =>
    pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ kind: 'needs_you', summary: WHY, lastTouchedAt: NOW - 2 * MIN })],
      jobs: [job(), job({ id: 2, headSha: B, state: 'backlog', createdAt: NOW - 5 * MIN })],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
      ...over,
    })
  const storyOf = (facts: PullSince, jobs?: QueuedJob[]) => {
    const v = view(jobs === undefined ? {} : { jobs })
    return pullStory(v, detailOf({ postedKind: 'nothing' }), seenOf(v, facts, undefined, false))
  }

  it('says what the review did on which commit, and that the pull request was then merged', () => {
    const story = storyOf(seenAs('merged'))
    assert.equal(story.ended, 'merged')
    assert.match(
      story.happened,
      /^PRowlet reviewed commit aaaaaaa and left it for you to review\. The pull request was then merged\.$/,
    )
    assert.equal(story.happened.includes('has not reviewed'), false)
  })

  it('says closed when the pass read it closed, never "closed or merged"', () => {
    const story = storyOf(seenAs('closed'))
    assert.equal(story.ended, 'closed')
    assert.match(story.happened, /The pull request was then closed\.$/)
    assert.equal(/merged/.test(story.happened), false)
  })

  it('says only what the review did while the pull request is open', () => {
    const story = storyOf(seenAs('open'))
    assert.equal(story.ended, null)
    assert.equal(story.happened, 'PRowlet reviewed commit aaaaaaa and left it for you to review.')
  })

  it('gives the time of the read that saw it end', () => {
    assert.equal(storyOf(seenAs('merged')).endedAt, new Date(NOW - MIN).toISOString())
    assert.equal(storyOf(seenAs('open')).endedAt, null)
  })
})

describe('an approval whose review is no longer kept', () => {
  const approvedJob = job({ findings: 7, state: 'done' })
  const make = (state: 'open' | 'merged') => {
    const v = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ kind: 'approved', summary: null, counts: { minor: 7 } })],
      jobs: [approvedJob],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    const facts: PullSince = {
      seen: { head: A, lastReadAt: NOW - MIN, state, stateAt: NOW - MIN },
      jobs: [],
    }
    return pullStory(v, null, seenOf(v, facts, undefined, false))
  }

  it('says the approval had 7 findings, that the review is gone, and that it still stands when the pull request is open at the same commit', () => {
    const story = make('open')
    assert.equal(
      story.pending,
      'Approved with 7 findings; the review itself is no longer kept. The approval still stands: the pull request was last read open at the same commit.',
    )
    assert.equal(story.pending?.includes('kept no findings'), false)
  })

  it('does not say the approval stands once the pull request ended', () => {
    const story = make('merged')
    assert.equal(story.pending, 'Approved with 7 findings; the review itself is no longer kept.')
  })
})

describe('a backlog job says how it entered the backlog', () => {
  const label = (source: 'search' | 'notification'): string =>
    pullStory(
      pullView({
        repo: 'acme/api',
        number: 412,
        notifications: [],
        jobs: [job({ state: 'backlog', source })],
        outcomes: [],
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      }),
      null,
    ).state?.label ?? ''

  it('keeps the first-start words for a job the first-start search listed', () => {
    assert.equal(
      label('search'),
      'In the backlog: open at the first start, not reviewed unless asked',
    )
  })

  it('says a notification after the first start found a request that was already open', () => {
    const words = label('notification')
    assert.match(
      words,
      /^In the backlog: found after the first start, but the request was already open before it/,
    )
    assert.equal(words.includes('open at the first start'), false)
  })
})

// A review ran on commit A and the scan stopped it: what the card says, in order.
describe('the card of a review that left the pull request to its owner', () => {
  const BS = String.fromCharCode(92)
  const SCAN = {
    total: 3,
    signals: [
      { source: 'added-line', code: 'bom-inside', path: 'tests/a.test.ts', line: 38, cp: 0xfeff },
      { source: 'body', code: 'ignore-prior', line: 3 },
    ],
  }
  const many = [
    finding('j1', 'major', 'a.ts', 2),
    ...Array.from({ length: 11 }, (_, i) => finding(`m${i}`, 'minor', 'b.ts', i + 1)),
    finding('n1', 'nit', 'a.ts', 1),
  ]
  const needsYou = (
    over: { why?: string; jobs?: QueuedJob[]; head?: string } = {},
  ): ReturnType<typeof pullView> =>
    pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ summary: over.why ?? NEEDS_YOU_SUMMARIES.pretrust_hit })],
      jobs: over.jobs ?? [job()],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
  const cardOf = (
    view: ReturnType<typeof pullView>,
    over: Partial<NewReviewRecord> = {},
  ): PullStory['stop'] => {
    const detail = pullDetail({ record: record({ findings: many, ...over }), usage: [] })
    return pullStory(view, detail).stop
  }
  const said = (pieces: readonly unknown[]): string =>
    pieces.map((p) => (typeof p === 'string' ? p : (p as { code: string }).code)).join('')

  it('says what stopped it and where, what became of the findings, that it would not have been approved, and what to do', () => {
    const stop = cardOf(needsYou(), { coverage: { ...record().coverage, scan: SCAN } as never })
    assert.deepEqual(stop?.stopped.map(said), [
      'An invisible character (U+FEFF, byte order mark) is in tests/a.test.ts, line 38.',
      'A phrase aimed at an AI reviewer is in the description, line 3.',
      'The scan found 1 more place.',
    ])
    assert.equal(
      stop?.author,
      'This review was not posted, so the author has not seen it. It found 1 major, 11 minors, 1 nit.',
    )
    assert.equal(stop?.approval, 'The 1 major would have stopped an approval too.')
    assert.equal(
      said(stop?.todo ?? []),
      `Ask the author to write it as an escape (${BS}uFEFF), or review it yourself on GitHub.`,
    )
    assert.equal(stop?.copy, true)
  })

  it('for a phrase in the description and no findings: no approval row, nothing to copy', () => {
    const stop = cardOf(needsYou(), {
      findings: [],
      gate: 'PASS',
      reasons: [],
      coverage: {
        ...record().coverage,
        scan: { total: 1, signals: [{ source: 'body', code: 'force-approve' }] },
      } as never,
    })
    assert.deepEqual(stop?.stopped.map(said), [
      'A phrase aimed at an AI reviewer is in the description.',
    ])
    assert.equal(stop?.author, 'This review was not posted, and it found nothing to flag.')
    assert.equal(stop?.approval, null)
    assert.equal(stop?.copy, false)
  })

  it('for a reason that is not the scan (a fork), gives the author and approval rows and no places', () => {
    const stop = cardOf(needsYou({ why: NEEDS_YOU_SUMMARIES.fork }))
    assert.deepEqual(stop?.stopped, [])
    assert.equal(stop?.todo, null)
    assert.match(
      stop?.author ?? '',
      /^This review was not posted, .*It found 1 major, 11 minors, 1 nit\.$/,
    )
    assert.equal(stop?.approval, 'The 1 major would have stopped an approval too.')
  })

  it('shows the places for a text that was not scanned in full, and none when something else stopped it', () => {
    const over = { coverage: { ...record().coverage, scan: SCAN } as never }
    assert.equal(cardOf(needsYou({ why: SCAN_UNREAD_SUMMARY }), over)?.stopped.length, 3)
    const other = cardOf(needsYou({ why: NEEDS_YOU_SUMMARIES.gate_stop }), over)
    assert.deepEqual([other?.stopped, other?.todo], [[], null])
  })

  it('for a record made before the places were kept, has no places and keeps the same two facts', () => {
    const stop = cardOf(needsYou())
    assert.deepEqual(stop?.stopped, [])
    assert.equal(stop?.todo, null)
    assert.ok(stop?.author?.includes('1 major, 11 minors, 1 nit'))
  })

  it('says a private draft holds the findings when that is where they are', () => {
    const stop = cardOf(needsYou(), { postedKind: 'draft' })
    assert.equal(
      stop?.author,
      'This review is in your private draft, so the author has not seen it. It found 1 major, 11 minors, 1 nit.',
    )
  })

  it('says no approval row for minors alone, whatever the stored gate says', () => {
    const stop = cardOf(needsYou(), {
      findings: [finding('a', 'minor', 'a.ts', 1), finding('b', 'minor', 'a.ts', 2)],
      gate: 'REVISE',
    })
    assert.equal(stop?.approval, null)
    assert.match(stop?.author ?? '', /It found 2 minors\.$/)
  })

  it('counts a question of major rating as stopping an approval, and a refuted blocker as nothing', () => {
    const unsure = { ...finding('q', 'major', 'a.ts', 1, false), verdict: 'unsure' }
    const refuted = { ...finding('r', 'blocker', 'a.ts', 2, false), verdict: 'refuted' }
    const stop = cardOf(needsYou(), {
      findings: [unsure, refuted, finding('b', 'blocker', 'a.ts', 3)],
    })
    assert.equal(
      stop?.approval,
      'The 1 blocker would have stopped an approval too, and so would the 1 question, which is serious.',
    )
    assert.match(stop?.author ?? '', /It found 1 blocker, 1 question\.$/)
    const onlyRefuted = cardOf(needsYou(), { findings: [refuted] })
    assert.equal(onlyRefuted?.approval, null)
    assert.match(onlyRefuted?.author ?? '', /found nothing to flag/)
  })

  it('never calls a question a major or a blocker, in the card or in the outcome line', () => {
    const asked = (id: string, severity: 'blocker' | 'major' | 'minor', line: number) => ({
      ...finding(id, severity, 'a.ts', line, false),
      verdict: 'unsure',
    })
    const findings = [asked('a', 'blocker', 1), asked('b', 'major', 2), asked('c', 'minor', 3)]
    const stop = cardOf(needsYou(), { findings })
    assert.equal(
      stop?.approval,
      '2 of the 3 questions are serious and would have stopped an approval too.',
    )
    const detail = pullDetail({ record: record({ findings, postedKind: 'draft' }), usage: [] })
    assert.equal(
      pullStory(needsYou(), detail).review?.line,
      'Not approved: 1 serious question. Kept as a private draft with 3 findings',
    )
  })

  it('reads the same counts as the outcome line, so the two cannot disagree', () => {
    const refuted = { ...finding('r', 'blocker', 'a.ts', 2, false), verdict: 'refuted' }
    const rec = record({
      findings: [finding('b', 'blocker', 'a.ts', 3), refuted],
      postedKind: 'draft',
    })
    const detail = pullDetail({ record: rec, usage: [] })
    const story = pullStory(needsYou(), detail)
    assert.equal(
      story.review?.line,
      'Not approved: 1 blocker. Kept as a private draft with 1 finding',
    )
    assert.equal(story.stop?.approval, 'The 1 blocker would have stopped an approval too.')
    assert.match(story.stop?.author ?? '', /It found 1 blocker\.$/)
  })

  it('leaves a finding the owner dismissed since out of the counts and the approval row, and says so', () => {
    const gone = { ...finding('d', 'major', 'a.ts', 1), dismissed: true as const }
    const stop = cardOf(needsYou(), { findings: [gone, finding('m', 'minor', 'a.ts', 2)] })
    assert.equal(stop?.approval, null)
    assert.match(stop?.author ?? '', /It found 1 minor \(1 more dismissed since\)\.$/)
  })

  it('leaves a finding the owner dismissed after the review out of every count, the header strip and the text for the author too', () => {
    const rec = record({
      findings: [finding('d', 'blocker', 'a.ts', 1), finding('m', 'minor', 'a.ts', 2)],
      postedKind: 'nothing',
    })
    const holding = [
      { id: 'F1', key: keyOfKept(finding('d', 'blocker', 'a.ts', 1)), dismissed: true },
    ]
    const detail = pullDetail({ record: rec, usage: [], holding })
    assert.deepEqual(detail?.counts, { minor: 1 })
    assert.deepEqual(detail?.blocking, { blocker: 0, major: 0 })
    assert.equal(detail?.dismissed, 1)
    assert.ok(!detail?.forAuthor?.includes('d title'), detail?.forAuthor ?? '')
    const stop = pullStory(needsYou(), detail).stop
    assert.equal(stop?.approval, null)
    assert.match(stop?.author ?? '', /It found 1 minor \(1 more dismissed since\)\.$/)
    const live = pullDetail({
      record: rec,
      usage: [],
      holding: [{ ...holding[0]!, dismissed: false }],
    })
    assert.deepEqual(live?.counts, { blocker: 1, minor: 1 })
  })

  it('says the earlier review was posted, with its commit, when one was', () => {
    const view = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [note({ summary: NEEDS_YOU_SUMMARIES.pretrust_hit })],
      jobs: [job()],
      outcomes: [
        {
          jobId: 1,
          kind: 'needs_you',
          repo: 'acme/api',
          number: 412,
          postedHead: A,
          reviewId: null,
          outcomeAt: NOW - 10 * MIN,
        },
        {
          jobId: 0,
          kind: 'posted',
          repo: 'acme/api',
          number: 412,
          postedHead: B,
          reviewId: 7,
          outcomeAt: NOW - 90 * MIN,
        },
      ] as never,
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    assert.match(cardOf(view)?.author ?? '', /An earlier review, on commit bbbbbbb, was posted\.$/)
    assert.doesNotMatch(cardOf(needsYou())?.author ?? '', /earlier review/)
  })

  describe('what PRowlet posted before this review', () => {
    const outcome = (over: Record<string, unknown>) => ({
      jobId: 0,
      kind: 'posted',
      repo: 'acme/api',
      number: 412,
      postedHead: A,
      reviewId: 7,
      outcomeAt: NOW - 90 * MIN,
      approvalSettled: false,
      ...over,
    })
    const viewOf = (...outcomes: Record<string, unknown>[]) =>
      pullView({
        repo: 'acme/api',
        number: 412,
        notifications: [note({ summary: NEEDS_YOU_SUMMARIES.pretrust_hit })],
        jobs: [job()],
        outcomes: [
          outcome({ jobId: 1, kind: 'needs_you', reviewId: null, outcomeAt: NOW - 10 * MIN }),
          ...outcomes,
        ] as never,
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      })
    const detailWith = () => pullDetail({ record: record({ findings: many }), usage: [] })

    it('says nothing of a review posted on the same commit, which the store no longer tells apart', () => {
      const author = pullStory(viewOf(outcome({})), detailWith()).stop?.author ?? ''
      assert.match(author, /^This review was not posted, so the author has not seen it\./)
      assert.doesNotMatch(author, /earlier|this commit/)
    })

    it('names an earlier review only when it is older than the record', () => {
      const later = outcome({ postedHead: B, outcomeAt: NOW - 1 * MIN })
      assert.doesNotMatch(
        pullStory(viewOf(later), detailWith()).stop?.author ?? '',
        /earlier (review|approval)/,
      )
      const older = outcome({ postedHead: B })
      assert.match(
        pullStory(viewOf(older), detailWith()).stop?.author ?? '',
        /An earlier review, on commit bbbbbbb, was posted\.$/,
      )
    })

    it('takes the newest of the older ones, and says an approval was withdrawn', () => {
      const first = outcome({ postedHead: B, outcomeAt: NOW - 200 * MIN })
      const second = outcome({
        kind: 'approved',
        postedHead: 'c'.repeat(40),
        outcomeAt: NOW - 100 * MIN,
        approvalSettled: true,
      })
      const author = pullStory(viewOf(second, first), detailWith()).stop?.author ?? ''
      assert.match(author, /An earlier approval, on commit ccccccc, was withdrawn\.$/)
      assert.doesNotMatch(author, /bbbbbbb/)
    })
  })

  it('has no card when no review was kept, or the review is of another commit', () => {
    assert.equal(pullStory(needsYou(), null).stop, null)
    const other = pullDetail({ record: record({ headSha: B }), usage: [] })
    assert.equal(pullStory(needsYou(), other).stop, null)
  })

  describe('asking again on the same commit', () => {
    const SAME =
      'The new review reads the same commit, so expect the same stop, unless PRowlet was updated since.'
    const queued = (over: Partial<QueuedJob> = {}): QueuedJob[] => [
      job(),
      job({ id: 2, state: 'queued', createdAt: NOW - 5 * MIN, updatedAt: NOW - 5 * MIN, ...over }),
    ]
    const withScan = { coverage: { ...record().coverage, scan: SCAN } as never }

    it('says so while a review of the same commit is queued or running, and the scan stopped the last one', () => {
      for (const state of ['queued', 'reviewing'] as const) {
        assert.equal(cardOf(needsYou({ jobs: queued({ state }) }), withScan)?.again, SAME, state)
      }
    })

    it('also says so for a record that kept no places, when the notice says the scan stopped it', () => {
      assert.equal(cardOf(needsYou({ jobs: queued() }))?.again, SAME)
    })

    it('does not say so for another commit, for a stop that was not the scan, or when nothing is queued', () => {
      assert.equal(cardOf(needsYou({ jobs: queued({ headSha: B }) }), withScan)?.again, null)
      assert.equal(cardOf(needsYou({ jobs: [job()] }), withScan)?.again, null)
      assert.equal(cardOf(needsYou({ why: NEEDS_YOU_SUMMARIES.fork, jobs: queued() }))?.again, null)
    })
  })
})

describe('what a new review of the newest commit should expect', () => {
  const words = (jobs: QueuedJob[], notifications: StoredNotification[] = []): string | null =>
    pullStory(
      pullView({
        repo: 'acme/api',
        number: 412,
        notifications,
        jobs,
        outcomes: [],
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
        findings: null,
      }),
      null,
    ).sameStop
  const failed = (kind: Parameters<typeof engineReason>[0]): QueuedJob[] => [
    job({ state: 'failed', failure: engineReason(kind) }),
  ]

  it('says the same stop after a failure no retry can change', () => {
    for (const kind of ['too-big', 'prompt-too-large', 'unreadable-tree'] as const)
      assert.match(words(failed(kind)) ?? '', /expect the same stop, unless PRowlet/, kind)
    assert.match(words(failed('review-md-hit')) ?? '', /unless REVIEW\.md was fixed/)
  })

  it('says what would have to differ after the scan, a path outside the checkout or a budget stop', () => {
    assert.match(words(failed('sanitize-failed')) ?? '', /unless PRowlet was updated/)
    assert.match(words(failed('outside-read')) ?? '', /unless the review no longer tries/)
    for (const failure of [budgetReason(3), budgetReason(null)])
      assert.match(
        words([job({ state: 'failed', failure })]) ?? '',
        /unless review_budget_usd was raised/,
        failure,
      )
  })

  it('does not speak of a new review that nobody has asked for yet as given', () => {
    assert.match(words(failed('too-big')) ?? '', /^A new review would read the same commit/)
  })

  it('says it for a commit left to the owner as too big', () => {
    const why = NEEDS_YOU_SUMMARIES.too_big
    assert.match(words([job()], [note({ summary: why })]) ?? '', /expect the same stop/)
  })

  it('says nothing for a failure that may pass, a review on its way, or a finished review', () => {
    const limit = [job({ state: 'failed', failure: failureSentence(null) })]
    assert.equal(words(limit), null)
    assert.equal(words([job({ state: 'queued' })]), null)
    assert.equal(words([job()]), null)
  })
})

describe('a request for changes sent just before a death, not yet read back', () => {
  const NOT_POSTED = /not posted|not seen it|posted nothing/i
  const bare = pullView({
    repo: 'acme/api',
    number: 412,
    notifications: [],
    jobs: [job()],
    outcomes: [],
    events: [],
    state: INITIAL_WATCH_STATE,
    now: NOW,
  })

  it('neither the story nor the stop card says it was not posted', () => {
    assert.match(JSON.stringify(pullStory(moved(), detailOf())), NOT_POSTED)
    assert.match(pullStory(bare, detailOf()).happened, /left it for you/)
    const detail: PullDetail = { ...detailOf(), requestUnconfirmed: true }
    assert.doesNotMatch(JSON.stringify(pullStory(moved(), detail)), NOT_POSTED)
    assert.match(pullStory(bare, detail).happened, /may have requested changes/)
  })
})

describe('a review whose request the pull request’s own text withheld', () => {
  it('says so where the page says what happened, and only for that commit', () => {
    const told = (headSha: string) => {
      const view = pullView({
        repo: 'acme/api',
        number: 412,
        notifications: [note({ kind: 'posted', headSha, summary: ACCEPTED_RISK_SENTENCE })],
        jobs: [job({ state: 'done' })],
        outcomes: [],
        events: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      })
      return pullStory(view, detailOf({ postedKind: 'comment' }), null).happened
    }
    assert.ok(told(A).endsWith(ACCEPTED_RISK_SENTENCE))
    assert.ok(!told(B).includes(ACCEPTED_RISK_SENTENCE))
  })
})
