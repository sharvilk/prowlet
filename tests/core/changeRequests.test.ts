// A request for changes of PRowlet's own, once it exists: how it is proved to be PRowlet's (and never the owner's own,
// which is the same account), what the stored findings say about it, one pass step per row of the decision table, and the
// call that takes it back. Every table is run in both directions: the case that must clear, and each look-alike that must not.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  REQUEST_GIVE_UP_MS,
  clearRequest,
  decideRequestStep,
  findOwnRequestReview,
  givesUp,
  isOwnRequestBody,
  proveOwnRequest,
  requestingFromRecord,
  standingList,
  standingSentence,
} from '../../src/core/changeRequests.js'
import type { RequestStepFacts } from '../../src/core/changeRequests.js'
import { DEFAULT_REQUEST_LEVELS } from '../../src/core/changeRequest.js'
import { fingerprintOf } from '../../src/core/earlierFindings.js'
import type { HeadMoveReview } from '../../src/core/headMoves.js'
import { markerFor } from '../../src/core/marker.js'
import { AGAIN_LINE, REQUEST_HEADLINE_PREFIX } from '../../src/core/reviewLines.js'
import type {
  KeptFinding,
  StoredChangeRequest,
  StoredDismissal,
  StoredReviewRecord,
} from '../../src/core/watch-ports.js'
import { REQUEST_WITHDRAW_MESSAGES } from '../../src/core/withdraw.js'
import { fakeWriter } from '../fakeWriter.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, sha } from '../fixtures/github.js'

const HEAD = sha(0xa1)
const OTHER = sha(0xb2)
const T0 = Date.parse('2026-12-16T20:00:00Z')

const requestBody = (
  head = HEAD,
  first = `${REQUEST_HEADLINE_PREFIX}${OWNER} found 1 problem it double-checked and requests changes.`,
): string =>
  `${first}\n\n**What needs a fix**\n\n- a thing\n\nPosted by PRowlet\n\n${markerFor(head) ?? ''}`

const review = (id: number, state: string, over: Partial<HeadMoveReview> = {}): HeadMoveReview => ({
  id,
  authorLogin: OWNER,
  state,
  body: requestBody(),
  ...over,
})

const row = (over: Partial<StoredChangeRequest> = {}): StoredChangeRequest => ({
  jobId: 7,
  repo: 'acme/api',
  number: 3,
  headSha: HEAD,
  repositoryId: '5001',
  state: 'standing',
  reviewId: 100,
  loggedAt: T0,
  standingAt: T0,
  settledAt: null,
  settledWhy: null,
  refusedAt: null,
  nextCheckAt: T0,
  ...over,
})

describe('the body of PRowlet’s own request', () => {
  it('is recognised by its headline, with or without the line for a review asked for again', () => {
    assert.equal(isOwnRequestBody(requestBody()), true)
    assert.equal(isOwnRequestBody(`${AGAIN_LINE}\n\n${requestBody()}`), true)
    assert.equal(isOwnRequestBody(`\n\n  ${requestBody()}`), true)
    assert.equal(isOwnRequestBody(`${AGAIN_LINE}\r\n\r\n${requestBody()}`), true)
  })

  it('is not recognised without it: another body, a body that only mentions it, another line first', () => {
    assert.equal(isOwnRequestBody('Looks wrong to me.'), false)
    assert.equal(isOwnRequestBody(`note\n${requestBody()}`), false)
    assert.equal(isOwnRequestBody(`${AGAIN_LINE}\nstray\n${requestBody()}`), false)
    assert.equal(isOwnRequestBody('Approved by PRowlet: no blocking findings.'), false)
    assert.equal(isOwnRequestBody(''), false)
  })
})

describe('proving a request is PRowlet’s own', () => {
  it('a row whose review is the viewer’s, still a request, marked with the row’s head and still their latest opinion is clearable', () => {
    assert.deepEqual(proveOwnRequest(row(), [review(100, 'CHANGES_REQUESTED')], OWNER), {
      kind: 'clearable',
      reviewId: 100,
    })
    assert.deepEqual(
      proveOwnRequest(
        row(),
        [review(100, 'CHANGES_REQUESTED', { authorLogin: 'RILEY-OWNER' })],
        OWNER,
      ),
      { kind: 'clearable', reviewId: 100 },
      'logins compare without regard to case',
    )
  })

  it('a by-hand opinion of the owner’s from before PRowlet’s request does not stop it being clearable', () => {
    assert.equal(
      proveOwnRequest(
        row(),
        [review(90, 'CHANGES_REQUESTED', { body: 'by hand' }), review(100, 'CHANGES_REQUESTED')],
        OWNER,
      ).kind,
      'clearable',
    )
  })

  const unsure = (
    why: string,
    reviews: HeadMoveReview[],
    over: Partial<StoredChangeRequest> = {},
  ): void => {
    it(`stays unproven when ${why}`, () => {
      assert.equal(proveOwnRequest(row(over), reviews, OWNER).kind, 'unsure')
    })
  }
  unsure(
    'the row has no review id (it is still being written)',
    [review(100, 'CHANGES_REQUESTED')],
    {
      reviewId: null,
    },
  )
  unsure('no review has that id', [review(101, 'CHANGES_REQUESTED')])
  unsure('two reviews have that id', [
    review(100, 'CHANGES_REQUESTED'),
    review(100, 'CHANGES_REQUESTED'),
  ])
  unsure('another account wrote it', [review(100, 'CHANGES_REQUESTED', { authorLogin: 'mallory' })])
  unsure('the author is unknown', [review(100, 'CHANGES_REQUESTED', { authorLogin: null })])
  unsure('it is only a Comment', [review(100, 'COMMENTED')])
  unsure('it is an approval', [review(100, 'APPROVED')])
  unsure('it is still pending', [review(100, 'PENDING')])
  unsure('its marker names another commit', [
    review(100, 'CHANGES_REQUESTED', { body: requestBody(OTHER) }),
  ])
  unsure('it has no marker', [review(100, 'CHANGES_REQUESTED', { body: 'x' })])
  unsure('its body has the marker but not the headline (the owner pasted it)', [
    review(100, 'CHANGES_REQUESTED', { body: `by hand\n\n${markerFor(HEAD) ?? ''}` }),
  ])
  unsure('its body is missing', [review(100, 'CHANGES_REQUESTED', { body: null })])

  it('settles with no write when the review was already dismissed', () => {
    assert.deepEqual(proveOwnRequest(row(), [review(100, 'DISMISSED')], OWNER), {
      kind: 'settle',
      why: 'already_dismissed',
    })
  })

  it('settles with no write when a later review of the owner’s own, by hand, is their latest opinion', () => {
    for (const state of ['APPROVED', 'CHANGES_REQUESTED']) {
      assert.deepEqual(
        proveOwnRequest(
          row(),
          [review(100, 'CHANGES_REQUESTED'), review(105, state, { body: 'by hand' })],
          OWNER,
        ),
        { kind: 'settle', why: 'superseded' },
        state,
      )
    }
    assert.equal(
      proveOwnRequest(
        row(),
        [review(100, 'CHANGES_REQUESTED'), review(105, 'COMMENTED', { body: 'by hand' })],
        OWNER,
      ).kind,
      'clearable',
      'a plain comment is no opinion',
    )
  })

  it('never takes a review another reviewer made for PRowlet’s, whatever its id', () => {
    assert.equal(
      proveOwnRequest(row(), [review(100, 'CHANGES_REQUESTED', { authorLogin: 'quinn' })], OWNER)
        .kind,
      'unsure',
    )
  })
})

describe('finding the request a writing row left on GitHub', () => {
  it('finds the viewer’s marked request for the head, and only that', () => {
    assert.equal(findOwnRequestReview([review(100, 'CHANGES_REQUESTED')], OWNER, HEAD), 100)
    assert.equal(findOwnRequestReview([review(100, 'COMMENTED')], OWNER, HEAD), null)
    assert.equal(findOwnRequestReview([review(100, 'CHANGES_REQUESTED')], OWNER, OTHER), null)
    assert.equal(
      findOwnRequestReview(
        [review(100, 'CHANGES_REQUESTED', { authorLogin: 'quinn' })],
        OWNER,
        HEAD,
      ),
      null,
    )
    assert.equal(
      findOwnRequestReview(
        [review(100, 'CHANGES_REQUESTED', { body: `by hand\n${markerFor(HEAD) ?? ''}` })],
        OWNER,
        HEAD,
      ),
      null,
    )
    assert.equal(
      findOwnRequestReview(
        [review(100, 'CHANGES_REQUESTED'), review(101, 'CHANGES_REQUESTED')],
        OWNER,
        HEAD,
      ),
      null,
      'two are no proof of which one is the row’s',
    )
  })
})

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
  ...over,
})

const record = (
  findings: KeptFinding[],
  over: Partial<StoredReviewRecord> = {},
): Parameters<typeof requestingFromRecord>[0] => ({
  findings,
  gate: 'REVISE',
  coverage: { verdictsKept: true, readInFull: [], diffOnly: [], deleted: [], binary: [] },
  ...over,
})

const dismissal = (f: KeptFinding, over: Partial<StoredDismissal> = {}): StoredDismissal => ({
  fingerprint: fingerprintOf(f.file, f.category, `Title ${f.id}`),
  title: `Title ${f.id}`,
  reason: 'fine',
  severity: f.severity as StoredDismissal['severity'],
  security: false,
  headSha: HEAD,
  dismissedAt: T0,
  revokedAt: null,
  ...over,
})

describe('what a stored review says still asks for changes', () => {
  const levels = DEFAULT_REQUEST_LEVELS

  it('lists the confirmed findings at or above their level, and nothing else', () => {
    const ids = requestingFromRecord(
      record([
        kept('F1'),
        kept('F2', { severity: 'major' }),
        kept('F3', { severity: 'major', category: 'security', lens: 'security' }),
        kept('F4', { verdict: 'unverified' }),
        kept('F5', { verdict: 'unsure' }),
        kept('F6', { verdict: 'refuted', kept: false }),
        kept('F7', { severity: 'nit' }),
        kept('F8', { severity: 'minor' }),
      ]),
      [],
      levels,
    )
    assert.deepEqual(ids, ['F1', 'F3'])
  })

  it('does not count a stored confirmed in a record that did not keep its verdicts', () => {
    const old = record([kept('F1')], {
      coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
    })
    assert.deepEqual(requestingFromRecord(old, [], levels), [])
  })

  it('leaves out a finding the owner dismissed, a note set aside, or a live dismissal covers now', () => {
    const covered = kept('F3')
    assert.deepEqual(
      requestingFromRecord(
        record([
          kept('F1', { dismissed: true }),
          kept('F2', { noteAside: 'm-00000001' }),
          covered,
          kept('F4'),
        ]),
        [dismissal(covered)],
        levels,
      ),
      ['F4'],
    )
  })

  it('keeps a finding in force when its dismissal no longer reaches it (rated higher, or a security finding now) or was undone', () => {
    const raised = kept('F1', { severity: 'blocker' })
    const undone = kept('F2')
    assert.deepEqual(
      requestingFromRecord(
        record([raised, undone]),
        [dismissal(raised, { severity: 'major' }), dismissal(undone, { revokedAt: T0 + 1 })],
        levels,
      ),
      ['F1', 'F2'],
    )
  })

  it('follows the levels: never, and a higher level', () => {
    const list = record([kept('F1', { severity: 'major' }), kept('F2', { severity: 'blocker' })])
    assert.deepEqual(requestingFromRecord(list, [], { ...levels, other: 'major' }), ['F1', 'F2'])
    assert.deepEqual(requestingFromRecord(list, [], { ...levels, other: 'blocker' }), ['F2'])
    assert.deepEqual(requestingFromRecord(list, [], { ...levels, other: 'never' }), [])
  })

  it('says nothing for a record that cannot say: unreadable findings, or a review that stopped', () => {
    assert.equal(requestingFromRecord(record([], { findingsUnreadable: true }), [], levels), null)
    assert.equal(requestingFromRecord(record([kept('F1')], { gate: 'STOP' }), [], levels), null)
    assert.deepEqual(
      requestingFromRecord(record([]), [], levels),
      [],
      'a readable review that found nothing',
    )
  })
})

const facts = (
  over: Omit<Partial<RequestStepFacts>, 'row'> & { row?: Partial<RequestStepFacts['row']> } = {},
): RequestStepFacts => ({
  row: { state: 'standing', headSha: HEAD, repositoryId: '5001', ...over.row },
  paused: false,
  pull: { state: 'open', headSha: HEAD, draft: false, repositoryId: '5001' },
  settings: { stop: false },
  evidence: 'none',
  headSettled: true,
  ...Object.fromEntries(Object.entries(over).filter(([key]) => key !== 'row')),
})

describe('one pass step per row of the table', () => {
  const step = (over: Parameters<typeof facts>[0] = {}) => decideRequestStep(facts(over))

  it('a row still being written is reconciled, whatever else is true', () => {
    for (const paused of [false, true]) {
      assert.deepEqual(
        step({
          row: { state: 'writing' },
          paused,
          pull: { state: 'closed', headSha: OTHER, draft: true, repositoryId: '1' },
        }),
        {
          kind: 'reconcile',
        },
      )
    }
  })

  it('a paused PRowlet waits and writes nothing, even for a closed pull request', () => {
    assert.deepEqual(step({ paused: true }), { kind: 'wait', reason: 'paused' })
    assert.deepEqual(
      step({
        paused: true,
        pull: { state: 'closed', headSha: HEAD, draft: false, repositoryId: '5001' },
      }),
      {
        kind: 'wait',
        reason: 'paused',
      },
    )
    assert.deepEqual(step({ paused: true, evidence: { requesting: false, own: false } }), {
      kind: 'wait',
      reason: 'paused',
    })
  })

  it('a pull request in another repository than the row’s is never touched', () => {
    assert.deepEqual(
      step({ pull: { state: 'open', headSha: HEAD, draft: false, repositoryId: '9' } }),
      { kind: 'unprovable' },
    )
    assert.deepEqual(
      step({ pull: { state: 'closed', headSha: HEAD, draft: false, repositoryId: '9' } }),
      { kind: 'unprovable' },
    )
  })

  it('merged settles without a write; closed clears', () => {
    assert.deepEqual(
      step({ pull: { state: 'merged', headSha: HEAD, draft: false, repositoryId: '5001' } }),
      { kind: 'settle', why: 'merged' },
    )
    assert.deepEqual(
      step({ pull: { state: 'closed', headSha: HEAD, draft: false, repositoryId: '5001' } }),
      {
        kind: 'clear',
        why: 'closed',
        reReviewAfter: false,
      },
    )
  })

  it('told to stop clears; unreadable settings wait', () => {
    assert.deepEqual(step({ settings: { stop: true } }), {
      kind: 'clear',
      why: 'stopped',
      reReviewAfter: false,
    })
    assert.deepEqual(
      step({ settings: 'unreadable', evidence: { requesting: false, own: false } }),
      {
        kind: 'wait',
        reason: 'settings_unreadable',
      },
    )
  })

  it('a review that shows nothing requesting clears: the request’s own review means the owner dismissed, a later one means it was fixed', () => {
    assert.deepEqual(step({ evidence: { requesting: false, own: true } }), {
      kind: 'clear',
      why: 'owner_dismissed',
      reReviewAfter: false,
    })
    assert.deepEqual(step({ evidence: { requesting: false, own: false } }), {
      kind: 'clear',
      why: 'fixed',
      reReviewAfter: false,
    })
  })

  it('keeps when something still requests, or when nothing shows anything', () => {
    assert.deepEqual(step({ evidence: { requesting: true, own: false } }), { kind: 'keep' })
    assert.deepEqual(step({ evidence: 'none' }), { kind: 'keep' })
  })

  it('a moved head is re-reviewed once, after the quiet wait, and never while a draft', () => {
    const moved = { state: 'open' as const, headSha: OTHER, draft: false, repositoryId: '5001' }
    assert.deepEqual(step({ pull: moved }), { kind: 're_review' })
    assert.deepEqual(step({ pull: moved, headSettled: false }), { kind: 'wait', reason: 'quiet' })
    assert.deepEqual(step({ pull: { ...moved, draft: true } }), { kind: 'wait', reason: 'draft' })
    assert.deepEqual(step({ pull: moved, evidence: { requesting: true, own: true } }), {
      kind: 're_review',
    })
  })

  it('a moved head with nothing requesting clears first and still queues the new head’s re-review', () => {
    const moved = { state: 'open' as const, headSha: OTHER, draft: false, repositoryId: '5001' }
    assert.deepEqual(step({ pull: moved, evidence: { requesting: false, own: true } }), {
      kind: 'clear',
      why: 'owner_dismissed',
      reReviewAfter: true,
    })
    assert.deepEqual(
      step({ pull: { ...moved, draft: true }, evidence: { requesting: false, own: true } }),
      {
        kind: 'clear',
        why: 'owner_dismissed',
        reReviewAfter: false,
      },
    )
    assert.deepEqual(
      step({ pull: moved, headSettled: false, evidence: { requesting: false, own: true } }),
      {
        kind: 'clear',
        why: 'owner_dismissed',
        reReviewAfter: false,
      },
    )
  })

  it('compares heads without regard to letter case', () => {
    assert.deepEqual(
      step({
        pull: { state: 'open', headSha: HEAD.toUpperCase(), draft: false, repositoryId: '5001' },
      }),
      { kind: 'keep' },
    )
  })
})

describe('giving up on a row that never showed its review', () => {
  const base = { now: T0 + 1000, loggedAt: T0, headMoved: false, closed: false }
  it('waits while the head holds, the pull request is open and the day is not out', () => {
    assert.equal(givesUp(base), false)
    assert.equal(givesUp({ ...base, now: T0 + REQUEST_GIVE_UP_MS - 1 }), false)
  })
  it('gives up when the head moved, the pull request closed, or a day passed', () => {
    assert.equal(givesUp({ ...base, headMoved: true }), true)
    assert.equal(givesUp({ ...base, closed: true }), true)
    assert.equal(givesUp({ ...base, now: T0 + REQUEST_GIVE_UP_MS }), true)
  })
})

type Settled = { jobId: number; why: string }

function clearEnv(reviews: unknown, writerOver?: (w: ReturnType<typeof fakeWriter>) => void) {
  const gh = new FakeGithub().on('/repos/acme/api/pulls/3/reviews', () =>
    reviews === 'fail' ? json(500, { message: 'boom' }) : json(200, reviews),
  )
  const w = fakeWriter()
  writerOver?.(w)
  const settled: Settled[] = []
  const refused: number[] = []
  let builds = 0
  return {
    gh,
    w,
    settled,
    refused,
    builds: () => builds,
    env: {
      http: gh,
      writer: () => {
        builds++
        return w.writer
      },
      store: {
        settleChangeRequest: (jobId: number, why: string) => {
          settled.push({ jobId, why })
          return true
        },
        refuseChangeRequest: (jobId: number) => void refused.push(jobId),
      },
      now: T0,
      viewer: OWNER,
    },
  }
}

const apiReview = (id: number, state: string, body = requestBody(), login = OWNER) => ({
  id,
  state,
  user: { login },
  body,
})

describe('taking a request back', () => {
  it('dismisses the proven request with the fixed message for the reason, then settles the row', async () => {
    for (const [why, message] of [
      ['fixed', REQUEST_WITHDRAW_MESSAGES.request_fixed],
      ['owner_dismissed', REQUEST_WITHDRAW_MESSAGES.request_owner_dismissed],
      ['stopped', REQUEST_WITHDRAW_MESSAGES.request_stopped],
      ['closed', REQUEST_WITHDRAW_MESSAGES.request_closed],
    ] as const) {
      const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
      assert.deepEqual(await clearRequest(t.env as never, row(), why), { kind: 'cleared' })
      assert.deepEqual(
        t.w.dismissed(),
        [{ repo: 'acme/api', number: 3, reviewId: 100, message }],
        why,
      )
      assert.deepEqual(t.settled, [{ jobId: 7, why }])
    }
  })

  it('writes nothing, and builds no writer, for a review that is not provably its own', async () => {
    const cases: [string, unknown][] = [
      ['another author', [apiReview(100, 'CHANGES_REQUESTED', requestBody(), 'mallory')]],
      ['a mismatched marker', [apiReview(100, 'CHANGES_REQUESTED', requestBody(OTHER))]],
      ['no such review', [apiReview(101, 'CHANGES_REQUESTED')]],
      ['a comment', [apiReview(100, 'COMMENTED')]],
    ]
    for (const [name, reviews] of cases) {
      const t = clearEnv(reviews)
      assert.equal((await clearRequest(t.env as never, row(), 'fixed')).kind, 'unsure', name)
      assert.deepEqual(t.w.calls, [], name)
      assert.equal(t.builds(), 0, name)
      assert.deepEqual(t.settled, [], name)
    }
  })

  it('never touches the owner’s own request by hand: a later review of theirs settles the row with no write', async () => {
    const t = clearEnv([
      apiReview(100, 'CHANGES_REQUESTED'),
      apiReview(105, 'CHANGES_REQUESTED', 'by hand'),
    ])
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed'), {
      kind: 'settled',
      why: 'superseded',
    })
    assert.deepEqual(t.w.calls, [])
    assert.deepEqual(t.settled, [{ jobId: 7, why: 'superseded' }])
  })

  it('a row with no review id, and a review already dismissed, write nothing', async () => {
    const none = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
    assert.equal(
      (await clearRequest(none.env as never, row({ reviewId: null }), 'fixed')).kind,
      'unsure',
    )
    assert.deepEqual(none.w.calls, [])
    const gone = clearEnv([apiReview(100, 'DISMISSED')])
    assert.deepEqual(await clearRequest(gone.env as never, row(), 'closed'), {
      kind: 'settled',
      why: 'already_dismissed',
    })
    assert.deepEqual(gone.w.calls, [])
  })

  it('reviews that cannot be read change nothing', async () => {
    const t = clearEnv('fail')
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed'), { kind: 'unreadable' })
    assert.deepEqual([t.w.calls, t.settled, t.refused], [[], [], []])
  })

  it('a refusal marks the row stuck and keeps it; a fault that passes does not', async () => {
    for (const kind of ['forbidden', 'rejected', 'not_found'] as const) {
      const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')], (w) => {
        w.writer.dismissReview = () => Promise.resolve({ ok: false, kind, message: 'no' })
      })
      assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed'), {
        kind: 'failed',
        failure: kind,
        refused: true,
      })
      assert.deepEqual([t.refused, t.settled], [[7], []], kind)
    }
    for (const kind of [
      'network',
      'server',
      'rate_limited',
      'auth',
      'token_unavailable',
    ] as const) {
      const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')], (w) => {
        w.writer.dismissReview = () => Promise.resolve({ ok: false, kind, message: 'no' })
      })
      assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed'), {
        kind: 'failed',
        failure: kind,
        refused: false,
      })
      assert.deepEqual([t.refused, t.settled], [[], []], kind)
    }
  })

  it('an answer that is not DISMISSED is a refusal, not a success', async () => {
    const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')], (w) => {
      w.writer.dismissReview = () =>
        Promise.resolve({ ok: true, reviewId: 100, state: 'CHANGES_REQUESTED' })
    })
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed'), {
      kind: 'failed',
      failure: 'not_dismissed',
      refused: true,
    })
    assert.deepEqual(t.settled, [])
  })

  it('a writer that cannot be had (a stop was asked for) fails without a refusal', async () => {
    const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
    t.env.writer = () => {
      throw new Error('stopped')
    }
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed'), {
      kind: 'failed',
      failure: 'refused_after_stop',
      refused: false,
    })
    assert.deepEqual([t.refused, t.settled], [[], []])
  })
})

describe('listing what still stands', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ repo: 'acme/api', number: i + 1 }))
  it('names at most ten pull requests, then counts the rest', () => {
    assert.equal(standingList(rows.slice(0, 2)), 'acme/api#1, acme/api#2')
    assert.match(standingList(rows), /acme\/api#10 and 2 more$/)
    assert.equal(standingList(rows).includes('acme/api#11'), false)
  })

  it('says nothing for none, and says what is not taken back while paused', () => {
    assert.equal(standingSentence([], true), '')
    assert.equal(
      standingSentence(rows.slice(0, 1), true),
      '1 request for changes of yours still stands and is not taken back while PRowlet is paused: acme/api#1',
    )
    assert.match(
      standingSentence(rows.slice(0, 2), true),
      /^2 requests for changes of yours still stand and are not taken back/,
    )
    assert.equal(
      standingSentence(rows.slice(0, 2), false),
      'standing requests for changes: acme/api#1, acme/api#2',
    )
  })
})
