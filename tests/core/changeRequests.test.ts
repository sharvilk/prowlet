// A request for changes of PRowlet's own, once it exists: how it is proved to be PRowlet's (and never the owner's own,
// which is the same account), what the stored findings say about it, one pass step per row of the decision table, and the
// call that takes it back. Every table is run in both directions: the case that must clear, and each look-alike that must not.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  asksInRecord,
  REQUEST_GIVE_UP_MS,
  REQUEST_NOTICES,
  clearRequest,
  decideRequestStep,
  findOrphanRequest,
  findOwnDismissedRequest,
  findOwnRequestReview,
  givesUp,
  lookOwnRequestReview,
  isOwnRequestBody,
  proveOwnRequest,
  settleIfGone,
  fixedKeysAfter,
  requestStandingFromPanel,
  requestStandingFromRecord,
  takeBackWhy,
  standingList,
  standingSentence,
} from '../../src/core/changeRequests.js'
import type { RequestStepFacts } from '../../src/core/changeRequests.js'
import { DEFAULT_REQUEST_LEVELS } from '../../src/core/changeRequest.js'
import { fingerprintOf } from '../../src/core/earlierFindings.js'
import type { HeadMoveReview } from '../../src/core/headMoves.js'
import { markerFor } from '../../src/core/marker.js'
import type {
  KeptFinding,
  StoredChangeRequest,
  StoredDismissal,
  StoredReviewRecord,
} from '../../src/core/watch-ports.js'
import { REQUEST_WITHDRAW_MESSAGES } from '../../src/core/withdraw.js'
import { fakeWriter } from '../fakeWriter.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, pullJson, sha } from '../fixtures/github.js'
import { WRITTEN_UP_TO_BETA_25 } from '../../src/core/reviewLines.js'

const HEAD = sha(0xa1)
const OTHER = sha(0xb2)
const T0 = Date.parse('2026-12-16T20:00:00Z')

const requestBody = (
  head = HEAD,
  first = `${WRITTEN_UP_TO_BETA_25.requestPrefix}${OWNER} found 1 problem it double-checked and requests changes.`,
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
  findingKeys: [],
  fixedKeys: [],
  ...over,
})

describe('the body of PRowlet’s own request', () => {
  it('is recognised by its headline, with or without the line for a review asked for again', () => {
    assert.equal(isOwnRequestBody(requestBody()), true)
    assert.equal(isOwnRequestBody(`${WRITTEN_UP_TO_BETA_25.askedAgain}\n\n${requestBody()}`), true)
    assert.equal(isOwnRequestBody(`\n\n  ${requestBody()}`), true)
    assert.equal(
      isOwnRequestBody(`${WRITTEN_UP_TO_BETA_25.askedAgain}\r\n\r\n${requestBody()}`),
      true,
    )
  })

  it('is not recognised without it: another body, a body that only mentions it, another line first', () => {
    assert.equal(isOwnRequestBody('Looks wrong to me.'), false)
    assert.equal(isOwnRequestBody(`note\n${requestBody()}`), false)
    assert.equal(
      isOwnRequestBody(`${WRITTEN_UP_TO_BETA_25.askedAgain}\nstray\n${requestBody()}`),
      false,
    )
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

  it('does not take an earlier request of PRowlet’s on the same head for the row’s: the second one is found', () => {
    const two = [review(100, 'CHANGES_REQUESTED'), review(101, 'CHANGES_REQUESTED')]
    assert.equal(findOwnRequestReview(two, OWNER, HEAD, [100]), 101)
    assert.equal(findOwnRequestReview(two, OWNER, HEAD, [101]), 100)
    assert.equal(findOwnRequestReview(two, OWNER, HEAD, [100, 101]), null)
    assert.equal(findOwnRequestReview(two, OWNER, HEAD, [7]), null, 'no earlier one among them')
    assert.equal(findOwnRequestReview([review(100, 'CHANGES_REQUESTED')], OWNER, HEAD, [100]), null)
  })
})

describe('telling two marked requests on one head from none', () => {
  it('says ambiguous for two and none for none, where the finder says null for both', () => {
    const two = [review(100, 'CHANGES_REQUESTED'), review(101, 'CHANGES_REQUESTED')]
    assert.equal(lookOwnRequestReview(two, OWNER, HEAD), 'ambiguous')
    assert.equal(lookOwnRequestReview([], OWNER, HEAD), 'none')
    assert.equal(lookOwnRequestReview(two, OWNER, HEAD, [100]), 101)
  })
})

describe('finding the dismissed request a writing row left on GitHub', () => {
  it('finds the viewer’s marked request for the head that a person dismissed, and only that', () => {
    assert.equal(findOwnDismissedRequest([review(100, 'DISMISSED')], OWNER, HEAD), 100)
    assert.equal(findOwnDismissedRequest([review(100, 'CHANGES_REQUESTED')], OWNER, HEAD), null)
    assert.equal(findOwnDismissedRequest([review(100, 'DISMISSED')], OWNER, OTHER), null)
    assert.equal(
      findOwnDismissedRequest([review(100, 'DISMISSED', { authorLogin: 'quinn' })], OWNER, HEAD),
      null,
    )
    assert.equal(
      findOwnDismissedRequest(
        [review(100, 'DISMISSED', { body: `by hand\n${markerFor(HEAD) ?? ''}` })],
        OWNER,
        HEAD,
      ),
      null,
    )
  })

  it('skips an earlier request of PRowlet’s and reads two as none', () => {
    const two = [review(100, 'DISMISSED'), review(101, 'DISMISSED')]
    assert.equal(findOwnDismissedRequest(two, OWNER, HEAD), null)
    assert.equal(findOwnDismissedRequest(two, OWNER, HEAD, [100]), 101)
    assert.equal(findOwnDismissedRequest([review(100, 'DISMISSED')], OWNER, HEAD, [100]), null)
  })
})

describe('finding a request no ledger row knows of', () => {
  const kind = (reviews: HeadMoveReview[], known: number[] = [], head?: string) =>
    findOrphanRequest(reviews, OWNER, known, head).kind
  it('is the viewer’s latest opinion, a marked request on any head, in no row', () => {
    const found = findOrphanRequest([review(100, 'CHANGES_REQUESTED')], OWNER, [])
    assert.deepEqual(found, { kind: 'found', reviewId: 100, headSha: HEAD })
    assert.equal(
      findOrphanRequest([review(100, 'CHANGES_REQUESTED')], OWNER, [], OTHER).kind,
      'none',
    )
    assert.equal(
      findOrphanRequest([review(100, 'CHANGES_REQUESTED')], OWNER, [], HEAD).kind,
      'found',
    )
  })

  it('is not one a row knows, one that is not a request, not the viewer’s, not marked, or no longer the latest opinion', () => {
    assert.equal(kind([review(100, 'CHANGES_REQUESTED')], [100]), 'none', 'a row has it')
    assert.equal(kind([review(100, 'DISMISSED')]), 'none')
    assert.equal(kind([review(100, 'COMMENTED')]), 'none')
    assert.equal(kind([review(100, 'CHANGES_REQUESTED', { authorLogin: 'quinn' })]), 'none')
    assert.equal(
      kind([review(100, 'CHANGES_REQUESTED', { body: `by hand\n${markerFor(HEAD) ?? ''}` })]),
      'none',
      'a hand-made review with the marker is not one',
    )
    assert.equal(kind([review(100, 'CHANGES_REQUESTED', { body: 'no marker at all' })]), 'none')
    assert.equal(
      kind([review(100, 'CHANGES_REQUESTED'), review(101, 'APPROVED', { body: 'by hand' })]),
      'none',
      'replaced by the owner’s own review',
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

const followup = (ran: boolean) => ({ lens: 'followup', ran, findings: null, why: null })

const record = (
  findings: KeptFinding[],
  over: Partial<StoredReviewRecord> = {},
): Parameters<typeof requestStandingFromRecord>[1] => ({
  jobId: 7,
  findings,
  gate: 'REVISE',
  lenses: [],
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

const keyOf = (f: KeptFinding): string => fingerprintOf(f.file, f.category, `Title ${f.id}`)

describe('which findings a request rests on are settled, by the newest stored review', () => {
  const own = (...findings: KeptFinding[]) => ({ jobId: 7, findingKeys: findings.map(keyOf) })
  const a = kept('A', {
    file: 'src/a.ts',
    severity: 'major',
    category: 'security',
    lens: 'security',
  })
  const secDismissal = (f: KeptFinding, over: Partial<StoredDismissal> = {}) =>
    dismissal(f, { security: true, ...over })
  const b = kept('B', { file: 'src/b.ts' })
  const answered = (...fixed: KeptFinding[]) => ({
    readInFull: [],
    diffOnly: [],
    deleted: [],
    binary: [],
    answeredFixed: fixed.map(keyOf),
  })
  const later = (findings: KeptFinding[], ran = true, ...fixed: KeptFinding[]) =>
    record(findings, {
      jobId: 8,
      lenses: [followup(ran)],
      ...(fixed.length === 0 ? {} : { coverage: answered(...fixed) }),
    })

  it('only a later record lets a listed problem that can follow go', () => {
    const follows = kept('A', { mustFix: { must: false, why: '' } })
    for (const [jobId, standing] of [
      [3, { open: 1, fixed: 0 }],
      [7, { open: 1, fixed: 0 }],
      [9, { open: 0, fixed: 0, later: 1 }],
    ] as const) {
      const row = { jobId: 7, findingKeys: [keyOf(follows)] }
      assert.deepEqual(requestStandingFromRecord(row, record([follows], { jobId }), []), standing)
    }
  })

  it('a key an earlier review answered fixed counts as fixed when a checked later review no longer lists it', () => {
    const remembered = { ...own(a, b), fixedKeys: [keyOf(a)] }
    assert.deepEqual(requestStandingFromRecord(remembered, later([], true, b), []), {
      open: 0,
      fixed: 2,
    })
    assert.deepEqual(requestStandingFromRecord(remembered, later([b]), []), { open: 1, fixed: 1 })
    // a review that lists it again, or one nobody checked, or one that is not later, takes nothing from the list
    assert.deepEqual(requestStandingFromRecord(remembered, later([a, b]), []), {
      open: 2,
      fixed: 0,
    })
    assert.deepEqual(requestStandingFromRecord(remembered, later([], false, b), []), {
      open: 2,
      fixed: 0,
    })
    assert.deepEqual(
      requestStandingFromRecord(remembered, record([], { jobId: 7, lenses: [followup(true)] }), []),
      { open: 2, fixed: 0 },
    )
  })

  it('a finding gone from a later review whose follow-up ran was answered fixed; one still there is open', () => {
    assert.deepEqual(requestStandingFromRecord(own(a, b), later([b], true, a), []), {
      open: 1,
      fixed: 1,
    })
    assert.deepEqual(requestStandingFromRecord(own(a, b), later([], true, a, b), []), {
      open: 0,
      fixed: 2,
    })
  })

  it('a finding that merely stops appearing keeps the request: only the record’s own follow-up answers settle it', () => {
    assert.deepEqual(requestStandingFromRecord(own(a, b), later([]), []), { open: 2, fixed: 0 })
    assert.deepEqual(requestStandingFromRecord(own(a, b), later([], true, b), []), {
      open: 1,
      fixed: 1,
    })
    assert.deepEqual(
      requestStandingFromRecord(own(a), later([], false, a), []),
      { open: 1, fixed: 0 },
      'an answer in a record whose follow-up did not run is not evidence',
    )
  })

  it('a finding that is still in the record keeps the request, whatever its verdict (the review’s proof)', () => {
    for (const verdict of ['confirmed', 'unverified', 'unsure', 'refuted']) {
      assert.deepEqual(
        requestStandingFromRecord(own(a), later([{ ...a, verdict }]), []),
        { open: 1, fixed: 0 },
        verdict,
      )
    }
    assert.deepEqual(requestStandingFromRecord(own(a), later([{ ...a, kept: false }]), []), {
      open: 1,
      fixed: 0,
    })
  })

  it('a finding that is merely missing proves nothing when the follow-up did not run, or the record is the request’s own', () => {
    assert.deepEqual(requestStandingFromRecord(own(a), later([], false), []), { open: 1, fixed: 0 })
    assert.deepEqual(
      requestStandingFromRecord(own(a), record([], { lenses: [followup(true)] }), []),
      { open: 1, fixed: 0 },
      'the request’s own record checked nothing since',
    )
    assert.deepEqual(requestStandingFromRecord(own(a), record([a]), []), { open: 1, fixed: 0 })
  })

  it('every finding must be settled: one open finding keeps the request', () => {
    const standing = requestStandingFromRecord(own(a, b), later([b], true, a), [])
    assert.equal(standing?.open, 1)
  })

  it('the owner’s dismissal settles a finding while it is live and reaches it, and a note while it still exists', () => {
    assert.deepEqual(requestStandingFromRecord(own(a), record([a]), [secDismissal(a)]), {
      open: 0,
      fixed: 0,
      aside: 1,
    })
    assert.deepEqual(
      requestStandingFromRecord(
        own(a),
        record([{ ...a, noteAside: 'm-00000001' }]),
        [],
        new Set(['m-00000001']),
      ),
      { open: 0, fixed: 0, aside: 1 },
    )
  })

  it('a record’s own mark settles nothing once the dismissal is undone or the note is gone', () => {
    const dismissedMark = record([{ ...a, dismissed: true }])
    assert.equal(
      requestStandingFromRecord(own(a), dismissedMark, [])?.open,
      1,
      'never dismissed now',
    )
    assert.equal(
      requestStandingFromRecord(own(a), dismissedMark, [secDismissal(a, { revokedAt: T0 + 1 })])
        ?.open,
      1,
      'an undone dismissal',
    )
    const noted = record([{ ...a, noteAside: 'm-00000009' }])
    for (const present of [null, new Set<string>(), new Set(['m-00000001'])]) {
      assert.equal(
        requestStandingFromRecord(own(a), noted, [], present)?.open,
        1,
        `the note is not among ${present === null ? 'unreadable notes' : [...present].join(',') || 'none'}`,
      )
    }
  })

  it('a dismissal that no longer reaches the finding (rated higher, or undone) settles nothing', () => {
    assert.equal(
      requestStandingFromRecord(own(a), record([a]), [secDismissal(a, { severity: 'minor' })])
        ?.open,
      1,
    )
    assert.equal(
      requestStandingFromRecord(own(a), record([a]), [secDismissal(a, { revokedAt: T0 + 1 })])
        ?.open,
      1,
    )
  })

  it('a finding gone from the record is not the owner’s on a dismissal alone: only a checked later review shows it fixed', () => {
    assert.deepEqual(
      requestStandingFromRecord(own(a), record([], { jobId: 8 }), [secDismissal(a)]),
      { open: 1, fixed: 0 },
      'the dismissal’s reach cannot be checked against a finding that is not there',
    )
    assert.deepEqual(requestStandingFromRecord(own(a), later([], true, a), [secDismissal(a)]), {
      open: 0,
      fixed: 1,
    })
  })

  it('a record of a review handed to the owner is no evidence, whatever it holds', () => {
    const handed = {
      ...later([], true, a),
      coverage: { ...answered(a), handedOver: true as const },
    }
    assert.equal(requestStandingFromRecord(own(a), handed, []), null)
    assert.deepEqual(requestStandingFromRecord(own(a), later([], true, a), []), {
      open: 0,
      fixed: 1,
    })
  })

  it('says nothing for a request that rests on no findings, and for a record that cannot say', () => {
    assert.equal(requestStandingFromRecord({ jobId: 7, findingKeys: [] }, later([]), []), null)
    assert.equal(
      requestStandingFromRecord(own(a), record([], { jobId: 8, findingsUnreadable: true }), []),
      null,
    )
    assert.equal(requestStandingFromRecord(own(a), { ...later([]), gate: 'STOP' }, []), null)
  })
})

describe('whether a stored review still asks, for a request that stands', () => {
  it('counts a finding whose risk the text accepts: that sentence only stops a new request', () => {
    const accepted = kept('a', {
      mustFix: { must: true, why: '' },
      acceptedInText: { text: 'h1' },
    })
    assert.equal(asksInRecord(record([accepted]), [], null, DEFAULT_REQUEST_LEVELS), true)
  })
})

describe('which findings a request rests on are settled, by the review being published', () => {
  const key = 'src/a.ts|security|a thing'
  const key2 = 'src/b.ts|correctness|b thing'
  const entry = (k: string, status: 'fixed' | 'still' | 'unsure') => ({
    key: k,
    title: 't',
    path: 'p',
    severity: 'major' as const,
    status,
    cited: status === 'fixed' ? 'src/a.ts:1' : '',
  })
  const rows = (...findingKeys: string[]) => ({ findingKeys })

  it('is settled only when every key was answered fixed', () => {
    const panel = { earlier: { entries: [entry(key, 'fixed'), entry(key2, 'fixed')] } }
    assert.deepEqual(requestStandingFromPanel(rows(key, key2), panel), { open: 0, fixed: 2 })
  })

  it('an accepted finding below the level holds back no problem that can follow', () => {
    const at = (id: string, title: string, over: object) => ({
      id,
      path: 'src/a.ts',
      category: 'security',
      title,
      severity: 'minor',
      ...over,
    })
    const panel = {
      blocking: [
        at('n1', 'a thing', { mustFix: { must: false, why: '' } }),
        at('n2', 'another', { mustFix: { must: true, why: '' }, acceptedInText: { text: 'h1' } }),
      ] as never,
    }
    assert.deepEqual(requestStandingFromPanel(rows(key), panel), { open: 0, fixed: 0, later: 1 })
  })

  it('a key answered still, unsure, or not mentioned at all stays open', () => {
    const fixedFirst = entry(key, 'fixed')
    const open = (entries: ReturnType<typeof entry>[]) =>
      requestStandingFromPanel(rows(key, key2), { earlier: { entries } })?.open
    assert.equal(open([fixedFirst, entry(key2, 'still')]), 1)
    assert.equal(open([fixedFirst, entry(key2, 'unsure')]), 1)
    assert.equal(open([fixedFirst]), 1)
    assert.equal(open([]), 2)
    assert.equal(requestStandingFromPanel(rows(key, key2), {})?.open, 2)
  })

  it('a finding the owner dismissed or a note set aside is settled, without a cited fix', () => {
    const aside = (path: string, category: string, title: string) => ({
      finding: { path, category, title },
      held: 'blocking',
      at: 1,
    })
    const panel = {
      earlier: { entries: [entry(key, 'fixed')] },
      dismissed: [aside('src/b.ts', 'correctness', 'B thing')] as never,
    }
    const mixed = requestStandingFromPanel(rows(key, key2), panel)
    assert.deepEqual(mixed, { open: 0, fixed: 1, aside: 1 })
    assert.ok(mixed)
    assert.equal(takeBackWhy(mixed), 'can_follow', 'one of them may still be in the commit')
    const byNote = {
      noteAside: [{ ...aside('src/b.ts', 'correctness', 'B thing'), noteId: 'm1' }] as never,
    }
    assert.deepEqual(requestStandingFromPanel(rows(key2), byNote), { open: 0, fixed: 0, aside: 1 })
  })

  it('no keys is never settled', () => {
    assert.equal(
      requestStandingFromPanel(rows(), { earlier: { entries: [entry(key, 'fixed')] } }),
      null,
    )
  })

  it('a key an earlier review answered fixed stays fixed, until a review shows the finding again', () => {
    const remembered = { findingKeys: [key, key2], fixedKeys: [key] }
    const second = { earlier: { entries: [entry(key2, 'fixed')] } }
    assert.deepEqual(requestStandingFromPanel(remembered, second), { open: 0, fixed: 2 })
    assert.deepEqual(fixedKeysAfter(remembered, second), [key, key2])
    // not remembered: the same review leaves the first one open
    assert.deepEqual(requestStandingFromPanel(rows(key, key2), second), { open: 1, fixed: 1 })
    const finding = { path: 'src/a.ts', category: 'security', title: 'a thing' } as never
    for (const shown of [
      { blocking: [finding] },
      { dropped: [finding] },
      { nits: [finding] },
      { earlier: { entries: [entry(key, 'still'), entry(key2, 'fixed')] } },
    ]) {
      const panel = { earlier: { entries: [entry(key2, 'fixed')] }, ...shown }
      assert.deepEqual(
        fixedKeysAfter(remembered, panel),
        [key2],
        JSON.stringify(Object.keys(shown)),
      )
      assert.deepEqual(requestStandingFromPanel(remembered, panel), { open: 1, fixed: 1 })
    }
  })

  it('a key answered fixed and raised again is judged as the finding it is, not as fixed', () => {
    const again = (mustFix?: { must: boolean; why: string }) => ({
      earlier: { entries: [entry(key, 'fixed')] },
      blocking: [
        { id: 'F1', path: 'src/a.ts', category: 'security', title: 'a thing', mustFix } as never,
      ],
    })
    const follows = again({ must: false, why: '' })
    assert.deepEqual(fixedKeysAfter(rows(key), follows), [])
    assert.deepEqual(requestStandingFromPanel(rows(key), follows), { open: 0, fixed: 0, later: 1 })
    assert.deepEqual(requestStandingFromPanel(rows(key), again()), { open: 1, fixed: 0 })
    // one the verifier refuted is not there again
    const refuted = {
      earlier: { entries: [entry(key, 'fixed')] },
      dropped: [
        { path: 'src/a.ts', category: 'security', title: 'a thing', verdict: 'refuted' } as never,
      ],
    }
    assert.deepEqual(requestStandingFromPanel(rows(key), refuted), { open: 0, fixed: 1 })
  })

  it('only keys the request rests on are kept', () => {
    const panel = { earlier: { entries: [entry(key, 'fixed'), entry('x|y|z', 'fixed')] } }
    assert.deepEqual(fixedKeysAfter(rows(key), panel), [key])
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

  it('merged settles without a write; closed keeps the request until a fix or the retention time', () => {
    const closed = { state: 'closed' as const, headSha: HEAD, draft: false, repositoryId: '5001' }
    assert.deepEqual(
      step({ pull: { state: 'merged', headSha: HEAD, draft: false, repositoryId: '5001' } }),
      { kind: 'settle', why: 'merged' },
    )
    assert.deepEqual(step({ pull: closed }), { kind: 'keep' })
    assert.deepEqual(step({ pull: closed, settings: { stop: true } }), { kind: 'keep' })
    assert.deepEqual(step({ pull: closed, closedTooLong: true }), {
      kind: 'settle',
      why: 'closed',
    })
    assert.deepEqual(step({ pull: closed, evidence: { requesting: false, own: false } }), {
      kind: 'clear',
      why: 'fixed',
      reReviewAfter: false,
    })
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
      { kind: 'wait', reason: 'quiet' },
      'the request stays until the new head can be queued in the same step',
    )
    assert.deepEqual(
      step({ pull: moved, headSettled: false, evidence: { requesting: false, own: false } }),
      { kind: 'clear', why: 'fixed', reReviewAfter: false },
      'a later review of the head is already there: nothing to queue',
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
  const pull = { head: HEAD as string | 'fail' }
  const gh = new FakeGithub()
    .on('/repos/acme/api/pulls/3/reviews', () =>
      reviews === 'fail'
        ? json(500, { message: 'boom' })
        : json(200, typeof reviews === 'function' ? (reviews as () => unknown)() : reviews),
    )
    .on('/repos/acme/api/pulls/3$', () =>
      pull.head === 'fail'
        ? json(500, { message: 'boom' })
        : json(200, pullJson({ head: pull.head })),
    )
  const w = fakeWriter()
  writerOver?.(w)
  const settled: Settled[] = []
  const refused: number[] = []
  const marked: number[] = []
  let builds = 0
  return {
    gh,
    pull,
    w,
    settled,
    refused,
    marked,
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
        markOwnDismissal: (jobId: number) => void marked.push(jobId),
      },
      now: T0,
      viewer: OWNER,
      pausedNow: () => false,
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
    ] as const) {
      const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
      assert.deepEqual(await clearRequest(t.env as never, row(), why, HEAD), { kind: 'cleared' })
      assert.deepEqual(
        t.w.dismissed(),
        [{ repo: 'acme/api', number: 3, reviewId: 100, message }],
        why,
      )
      assert.deepEqual(t.settled, [{ jobId: 7, why }])
      assert.deepEqual(
        t.marked,
        [7],
        'the row says the dismissal is PRowlet’s own before it is sent',
      )
    }
  })

  it('writes nothing when the row cannot be marked first: a dismissal that is not marked would read as the owner’s', async () => {
    const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
    t.env.store.markOwnDismissal = () => {
      throw new Error('the database cannot be written')
    }
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
      kind: 'failed',
      failure: 'internal',
      refused: false,
    })
    assert.deepEqual(t.w.dismissed(), [])
    assert.deepEqual(t.settled, [])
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
      assert.equal((await clearRequest(t.env as never, row(), 'fixed', HEAD)).kind, 'unsure', name)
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
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
      kind: 'settled',
      why: 'superseded',
    })
    assert.deepEqual(t.w.calls, [])
    assert.deepEqual(t.settled, [{ jobId: 7, why: 'superseded' }])
  })

  it('a row with no review id, and a review already dismissed, write nothing', async () => {
    const none = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
    assert.equal(
      (await clearRequest(none.env as never, row({ reviewId: null }), 'fixed', HEAD)).kind,
      'unsure',
    )
    assert.deepEqual(none.w.calls, [])
    const gone = clearEnv([apiReview(100, 'DISMISSED')])
    assert.deepEqual(await clearRequest(gone.env as never, row(), 'stopped', HEAD), {
      kind: 'settled',
      why: 'already_dismissed',
    })
    assert.deepEqual(gone.w.calls, [])
  })

  it('reviews that cannot be read change nothing', async () => {
    const t = clearEnv('fail')
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
      kind: 'unreadable',
    })
    assert.deepEqual([t.w.calls, t.settled, t.refused], [[], [], []])
  })

  it('a refusal marks the row stuck and keeps it; a fault that passes does not', async () => {
    for (const kind of ['forbidden', 'rejected', 'not_found'] as const) {
      const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')], (w) => {
        w.writer.dismissReview = () => Promise.resolve({ ok: false, kind, message: 'no' })
      })
      assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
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
      assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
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
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
      kind: 'failed',
      failure: 'not_dismissed',
      refused: true,
    })
    assert.deepEqual(t.settled, [])
  })

  it('a pause set while the reviews were read stops the dismissal: it is the last look before the write', async () => {
    for (const pausedNow of [
      () => true,
      () => {
        throw new Error('unreadable')
      },
    ]) {
      const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
      t.env.pausedNow = pausedNow
      assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), { kind: 'paused' })
      assert.deepEqual([t.w.calls, t.settled, t.refused], [[], [], []])
    }
  })

  it('a dismissal that lost a race with another one is not a refusal: the review now reads as dismissed', async () => {
    let reads = 0
    const t = clearEnv(
      () => [apiReview(100, reads++ === 0 ? 'CHANGES_REQUESTED' : 'DISMISSED')],
      (w) => {
        w.writer.dismissReview = () =>
          Promise.resolve({ ok: false, kind: 'rejected', message: 'already' })
      },
    )
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
      kind: 'settled',
      why: 'already_dismissed',
    })
    assert.deepEqual([t.refused, t.settled], [[], [{ jobId: 7, why: 'already_dismissed' }]])
  })

  it('a refusal whose second read still shows the request standing is a refusal', async () => {
    const t = clearEnv(
      () => [apiReview(100, 'CHANGES_REQUESTED')],
      (w) => {
        w.writer.dismissReview = () =>
          Promise.resolve({ ok: false, kind: 'rejected', message: 'no' })
      },
    )
    assert.equal((await clearRequest(t.env as never, row(), 'fixed', HEAD)).kind, 'failed')
    assert.deepEqual([t.refused, t.settled], [[7], []])
  })

  it('a writer that cannot be had (a stop was asked for) fails without a refusal', async () => {
    const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
    t.env.writer = () => {
      throw new Error('stopped')
    }
    assert.deepEqual(await clearRequest(t.env as never, row(), 'fixed', HEAD), {
      kind: 'failed',
      failure: 'refused_after_stop',
      refused: false,
    })
    assert.deepEqual([t.refused, t.settled], [[], []])
  })
})

// What the head says right before the dismissal, and what is then written.
//
// | read again      | written        | result |
// | --------------- | -------------- | ------ |
// | the same head   | the dismissal  | cleared |
// | another head    | nothing        | moved  |
// | cannot be read  | nothing        | moved  |
describe('the head, read again right before a request is taken back', () => {
  for (const [name, head, written] of [
    ['the same head', HEAD, true],
    ['another head', OTHER, false],
    ['a head that cannot be read', 'fail', false],
  ] as const) {
    it(`${written ? 'dismisses' : 'writes nothing'} on ${name}`, async () => {
      const t = clearEnv([apiReview(100, 'CHANGES_REQUESTED')])
      t.pull.head = head
      for (const why of ['fixed', 'owner_dismissed', 'stopped'] as const) {
        assert.equal(
          (await clearRequest(t.env as never, row(), why, HEAD)).kind,
          written ? 'cleared' : 'moved',
        )
      }
      assert.equal(t.w.dismissed().length, written ? 3 : 0)
      assert.equal(t.settled.length, written ? 3 : 0)
      assert.equal(t.marked.length, written ? 3 : 0)
    })
  }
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

describe('a request that is gone from GitHub', () => {
  it('settles a row whose review was dismissed there, or replaced by a review of the owner’s own', async () => {
    for (const [reviews, why] of [
      [[apiReview(100, 'DISMISSED')], 'already_dismissed'],
      [[apiReview(100, 'CHANGES_REQUESTED'), apiReview(101, 'APPROVED', 'by hand')], 'superseded'],
    ] as const) {
      const t = clearEnv(reviews)
      assert.deepEqual(await settleIfGone(t.env as never, row()), { kind: 'settled', why })
      assert.deepEqual(t.settled, [{ jobId: 7, why }])
      assert.deepEqual(t.w.dismissed(), [], 'nothing is written on GitHub')
      assert.equal(t.builds(), 0)
    }
  })

  it('settles nothing for a request that is still there, one it cannot prove, or reviews it cannot read', async () => {
    const cases: [string, unknown, string][] = [
      ['standing', [apiReview(100, 'CHANGES_REQUESTED')], 'standing'],
      ['another author', [apiReview(100, 'DISMISSED', requestBody(), 'mallory')], 'standing'],
      [
        'a mismatched marker',
        [apiReview(100, 'CHANGES_REQUESTED', requestBody(OTHER))],
        'standing',
      ],
      ['not a request body', [apiReview(100, 'CHANGES_REQUESTED', 'by hand')], 'standing'],
      ['no such review', [apiReview(101, 'DISMISSED')], 'standing'],
      ['an unreadable list', 'fail', 'unreadable'],
    ]
    for (const [name, reviews, kind] of cases) {
      const t = clearEnv(reviews)
      assert.deepEqual(await settleIfGone(t.env as never, row()), { kind }, name)
      assert.deepEqual(t.settled, [], name)
    }
  })

  it('reads nothing for a row that is not standing', async () => {
    const t = clearEnv([apiReview(100, 'DISMISSED')])
    assert.deepEqual(
      await settleIfGone(t.env as never, row({ state: 'writing', reviewId: null })),
      {
        kind: 'standing',
      },
    )
    assert.deepEqual(t.gh.paths(), [])
  })

  it('a row that will not settle is still standing', async () => {
    const t = clearEnv([apiReview(100, 'DISMISSED')])
    t.env.store.settleChangeRequest = () => false
    assert.deepEqual(await settleIfGone(t.env as never, row()), { kind: 'standing' })
  })
})

describe('the sentences the owner reads', () => {
  it('say how often a refused dismissal is tried again as it is: less and less often, down to once a day', () => {
    assert.match(
      REQUEST_NOTICES.refused,
      /it tries again less and less often, down to once a day\. GitHub refused the dismissal/,
    )
    assert.doesNotMatch(REQUEST_NOTICES.refused, /at most once a day/)
  })
})
