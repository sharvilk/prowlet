import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  decideHeadMoves,
  type HeadMoveDecision,
  type HeadMoveFacts,
  type HeadMoveRecord,
  type HeadMoveReview,
} from '../../src/core/headMoves.js'
import { asciiLower, markerFor } from '../../src/core/marker.js'

const OLD = 'a'.repeat(40)
const OLDER = '9'.repeat(40)
const NEW = 'b'.repeat(40)
const VIEWER = 'Owl-Owner'

function record(over: Partial<HeadMoveRecord> = {}): HeadMoveRecord {
  return {
    repositoryId: '100',
    repo: 'acme/widgets',
    number: 7,
    kind: 'approved',
    reviewId: 501,
    postedHead: OLD,
    postedAt: '2026-11-20T10:00:00Z',
    ...over,
  }
}

function review(over: Partial<HeadMoveReview> = {}): HeadMoveReview {
  return {
    id: 501,
    authorLogin: VIEWER,
    state: 'APPROVED',
    body: `Looks good.\n\n${markerFor(OLD)}`,
    ...over,
  }
}

function facts(over: Partial<HeadMoveFacts> = {}): HeadMoveFacts {
  return {
    repositoryId: '100',
    repo: 'acme/widgets',
    number: 7,
    state: 'open',
    isDraft: false,
    headSha: NEW,
    reviews: [review()],
    ...over,
  }
}

function run(records: HeadMoveRecord[], f: HeadMoveFacts[]): HeadMoveDecision[] {
  return decideHeadMoves({ records, facts: f, viewerLogin: VIEWER })
}

function one(records: HeadMoveRecord[], f: HeadMoveFacts[]): HeadMoveDecision {
  const out = run(records, f)
  assert.ok(out.length >= 1)
  return out[0] as HeadMoveDecision
}

function recOf(d: HeadMoveDecision): HeadMoveRecord {
  return d.record as HeadMoveRecord
}

function shape(out: HeadMoveDecision[]): string[] {
  return out.map((d) => `${d.kind}:${d.reason}`)
}

describe('head moves: shas (rule 1)', () => {
  it('compares heads lower-cased, so an upper-case current head is unchanged', () => {
    const d = one([record()], [facts({ headSha: OLD.toUpperCase() })])
    assert.equal(d.reason, 'head_unchanged')
  })

  it('accepts an upper-case stored head as the same commit', () => {
    const d = one([record({ postedHead: OLD.toUpperCase() })], [facts({ headSha: OLD })])
    assert.equal(d.reason, 'head_unchanged')
  })

  it('a short or non-hex stored head is needs_you, never a withdraw', () => {
    for (const postedHead of ['abc123', 'z'.repeat(40), '', `${OLD}0`]) {
      const d = one([record({ postedHead })], [facts()])
      assert.deepEqual([d.kind, d.reason], ['needs_you', 'stored_head_malformed'])
    }
  })

  it('a short or non-hex current head is needs_you, never a re-review', () => {
    for (const headSha of ['abc123', 'g'.repeat(40), '']) {
      const d = one([record({ kind: 'needs_you', reviewId: null })], [facts({ headSha })])
      assert.deepEqual([d.kind, d.reason], ['needs_you', 'current_head_malformed'])
    }
  })

  it('a well-formed pair that differs is a move', () => {
    assert.equal(one([record()], [facts()]).kind, 'withdraw')
  })
})

describe('head moves: facts (rule 2)', () => {
  it('facts for another repository id are a mismatch', () => {
    const d = one([record()], [facts({ repositoryId: '999' })])
    assert.deepEqual([d.kind, d.reason], ['needs_you', 'facts_mismatch'])
  })

  it('missing facts are needs_you', () => {
    const d = one([record()], [facts({ number: 8 })])
    assert.deepEqual([d.kind, d.reason], ['needs_you', 'facts_missing'])
    assert.deepEqual(shape(run([record()], [])), ['needs_you:facts_missing'])
  })

  it('two facts for one pull request are ambiguous', () => {
    const d = one([record()], [facts(), facts()])
    assert.deepEqual([d.kind, d.reason], ['needs_you', 'facts_mismatch'])
  })

  it('repository names match without regard to ASCII case, and matching facts are used', () => {
    assert.equal(one([record()], [facts({ repo: 'ACME/Widgets' })]).kind, 'withdraw')
  })

  it('an unknown state is needs_you', () => {
    const d = one([record()], [facts({ state: 'weird' as unknown as 'open' })])
    assert.equal(d.reason, 'state_unknown')
  })
})

describe('head moves: closed and merged (rule 3)', () => {
  it('forgets a merged pull request even with a standing approval', () => {
    const d = one([record()], [facts({ state: 'merged' })])
    assert.deepEqual([d.kind, d.reason], ['forget', 'closed_or_merged'])
  })

  it('takes back a proven approval on a pull request closed without merging, and forgets it when it cannot', () => {
    const proven = one([record()], [facts({ state: 'closed' })])
    assert.deepEqual([proven.kind, proven.reason], ['withdraw', 'closed_approval_proven'])
    for (const reviews of [[], [review({ state: 'DISMISSED' })], [review({ authorLogin: 'x' })]]) {
      const d = one([record()], [facts({ state: 'closed', reviews })])
      assert.deepEqual([d.kind, d.reason], ['forget', 'closed_or_merged'])
    }
    const draft = one([record({ kind: 'draft', reviewId: 502 })], [facts({ state: 'closed' })])
    assert.equal(draft.kind, 'forget')
  })

  it('forgets before judging a malformed stored head', () => {
    assert.equal(one([record({ postedHead: 'x' })], [facts({ state: 'closed' })]).kind, 'forget')
  })

  it('an open pull request is not forgotten', () => {
    assert.notEqual(one([record()], [facts()]).kind, 'forget')
  })
})

describe('head moves: told to stop', () => {
  it('takes back a proven approval of the unchanged head when the owner said stop', () => {
    const d = one([record()], [facts({ headSha: OLD, stop: true })])
    assert.deepEqual([d.kind, d.reason], ['withdraw', 'stopped_approval_proven'])
  })

  it('does nothing without a stop, for an approval already dismissed, and for other kinds', () => {
    assert.equal(one([record()], [facts({ headSha: OLD })]).kind, 'none')
    const dismissed = one(
      [record()],
      [facts({ headSha: OLD, stop: true, reviews: [review({ state: 'DISMISSED' })] })],
    )
    assert.deepEqual([dismissed.kind, dismissed.reason], ['none', 'already_dismissed'])
    const draft = one(
      [record({ kind: 'draft', reviewId: 502 })],
      [facts({ headSha: OLD, stop: true })],
    )
    assert.deepEqual([draft.kind, draft.reason], ['none', 'head_unchanged'])
  })

  it('a stop it cannot prove goes to the owner, never to a withdraw', () => {
    const d = one([record()], [facts({ headSha: OLD, stop: true, reviews: [] })])
    assert.deepEqual([d.kind, d.reason], ['needs_you', 'approval_review_missing'])
  })

  it('a stop that is not a boolean fails closed', () => {
    const d = one([record()], [facts({ headSha: OLD, stop: 'yes' as unknown as boolean })])
    assert.deepEqual([d.kind, d.reason], ['needs_you', 'facts_malformed'])
  })
})

describe('head moves: unchanged head (rule 4)', () => {
  it('does nothing for any kind', () => {
    for (const kind of ['approved', 'needs_you', 'draft'] as const) {
      const d = one(
        [record({ kind, reviewId: kind === 'needs_you' ? null : 501 })],
        [facts({ headSha: OLD })],
      )
      assert.deepEqual([d.kind, d.reason], ['none', 'head_unchanged'])
    }
  })
})

describe('head moves: withdrawing an approval (rule 5)', () => {
  it('withdraws, carrying only the stored review id, repository and number', () => {
    const d = one([record()], [facts()])
    assert.deepEqual(d, {
      kind: 'withdraw',
      reason: 'head_moved_approval_proven',
      record: record(),
      reviewId: 501,
      repo: 'acme/widgets',
      number: 7,
    })
  })

  it('accepts the viewer in another letter case', () => {
    const f = facts({ reviews: [review({ authorLogin: 'owl-owner' })] })
    assert.equal(run([record()], [f])[0]?.kind, 'withdraw')
  })

  it('a forged marker in a review by another login is not a withdraw', () => {
    const f = facts({ reviews: [review({ id: 900, authorLogin: 'mallory' })] })
    const d = one([record({ reviewId: 900 })], [f])
    assert.deepEqual([d.kind, d.reason], ['needs_you', 'approval_author_not_viewer'])
  })

  it('the right id by another author is not a withdraw', () => {
    const f = facts({ reviews: [review({ authorLogin: 'mallory' })] })
    assert.equal(one([record()], [f]).reason, 'approval_author_not_viewer')
  })

  it('a marker by the viewer on another review id alone does not prove the stored id', () => {
    const f = facts({ reviews: [review({ id: 777 })] })
    assert.equal(one([record()], [f]).reason, 'approval_review_missing')
  })

  it('the right author and id with a marker for another head is needs_you', () => {
    const f = facts({ reviews: [review({ body: `x\n${markerFor(OLDER)}` })] })
    assert.equal(one([record()], [f]).reason, 'approval_marker_mismatch')
  })

  it('a marker that is not the last line does not count', () => {
    const f = facts({ reviews: [review({ body: `${markerFor(OLD)}\nMore words` })] })
    assert.equal(one([record()], [f]).reason, 'approval_marker_mismatch')
  })

  it('a body with no marker is needs_you', () => {
    const f = facts({ reviews: [review({ body: 'plain' })] })
    assert.equal(one([record()], [f]).reason, 'approval_marker_mismatch')
  })

  it('a review state other than APPROVED or DISMISSED is needs_you', () => {
    for (const state of ['COMMENTED', 'CHANGES_REQUESTED', 'PENDING', 'approved']) {
      const f = facts({ reviews: [review({ state })] })
      assert.equal(one([record()], [f]).reason, 'approval_state_unexpected')
    }
  })

  it('an already dismissed approval is none', () => {
    const f = facts({ reviews: [review({ state: 'DISMISSED' })] })
    const d = one([record()], [f])
    assert.deepEqual([d.kind, d.reason], ['none', 'already_dismissed'])
  })

  it('a dismissed review by another author is not claimed as already withdrawn', () => {
    const f = facts({ reviews: [review({ state: 'DISMISSED', authorLogin: 'mallory' })] })
    assert.equal(one([record()], [f]).kind, 'needs_you')
  })

  it('a missing review, a null id and a duplicated id are needs_you', () => {
    assert.equal(one([record()], [facts({ reviews: [] })]).reason, 'approval_review_missing')
    assert.equal(
      shape(run([record({ reviewId: null })], [facts()]))[0],
      'needs_you:record_malformed',
    )
    const twice = facts({ reviews: [review(), review()] })
    assert.equal(one([record()], [twice]).reason, 'approval_review_ambiguous')
  })

  it('a null author on the review is needs_you', () => {
    const f = facts({ reviews: [review({ authorLogin: null })] })
    assert.equal(one([record()], [f]).reason, 'approval_author_not_viewer')
  })

  it('an empty viewer proves nothing', () => {
    const out = decideHeadMoves({ records: [record()], facts: [facts()], viewerLogin: '' })
    assert.equal(out[0]?.reason, 'viewer_unknown')
  })

  it('withdraws every stored approval not on the current head, not only the newest', () => {
    const f = facts({
      reviews: [
        review({ id: 501, body: markerFor(OLDER) ?? '' }),
        review({ id: 502, body: markerFor(OLD) ?? '' }),
      ],
    })
    const out = run(
      [
        record({ reviewId: 501, postedHead: OLDER, postedAt: '2026-11-18T10:00:00Z' }),
        record({ reviewId: 502, postedHead: OLD, postedAt: '2026-11-20T10:00:00Z' }),
      ],
      [f],
    )
    assert.deepEqual(shape(out), [
      'withdraw:head_moved_approval_proven',
      'withdraw:head_moved_approval_proven',
      're_review:head_moved',
    ])
    assert.deepEqual(
      out.filter((d) => d.kind === 'withdraw').map((d) => d.kind === 'withdraw' && d.reviewId),
      [501, 502],
    )
  })

  it('an older approval that cannot be proven does not block the proven one, and stops no one else', () => {
    const f = facts({ reviews: [review({ id: 502, body: markerFor(OLD) ?? '' })] })
    const out = run(
      [
        record({ reviewId: 501, postedHead: OLDER, postedAt: '2026-11-18T10:00:00Z' }),
        record({ reviewId: 502, postedHead: OLD, postedAt: '2026-11-20T10:00:00Z' }),
      ],
      [f],
    )
    assert.deepEqual(shape(out), [
      'needs_you:approval_review_missing',
      'withdraw:head_moved_approval_proven',
      're_review:head_moved',
    ])
  })

  it('an approval on the current head is left alone while an older one is withdrawn', () => {
    const f = facts({
      headSha: OLD,
      reviews: [review({ id: 501, body: markerFor(OLDER) ?? '' })],
    })
    const out = run(
      [
        record({ reviewId: 501, postedHead: OLDER, postedAt: '2026-11-18T10:00:00Z' }),
        record({ reviewId: 502, postedHead: OLD, postedAt: '2026-11-20T10:00:00Z' }),
      ],
      [f],
    )
    assert.deepEqual(shape(out), ['withdraw:head_moved_approval_proven', 'none:head_unchanged'])
  })

  it('two records naming one review id withdraw it once', () => {
    const out = run([record(), record()], [facts()])
    assert.deepEqual(shape(out), [
      'withdraw:head_moved_approval_proven',
      'none:duplicate_record',
      're_review:head_moved',
    ])
  })

  it('still withdraws on a GitHub draft pull request', () => {
    const out = run([record()], [facts({ isDraft: true })])
    assert.deepEqual(shape(out), [
      'withdraw:head_moved_approval_proven',
      'wait:pull_request_is_draft',
    ])
  })
})

describe('head moves: re-review (rule 6)', () => {
  it('needs_you moved is a re-review of the current head, lower-cased', () => {
    const d = one(
      [record({ kind: 'needs_you', reviewId: null })],
      [facts({ headSha: NEW.toUpperCase() })],
    )
    assert.equal(d.kind, 're_review')
    assert.equal(d.kind === 're_review' && d.head, NEW)
  })

  it('an approval that withdrew is followed by a re-review', () => {
    assert.deepEqual(shape(run([record()], [facts()])), [
      'withdraw:head_moved_approval_proven',
      're_review:head_moved',
    ])
  })

  it('an already dismissed approval is still re-reviewed', () => {
    const f = facts({ reviews: [review({ state: 'DISMISSED' })] })
    assert.deepEqual(shape(run([record()], [f])), [
      'none:already_dismissed',
      're_review:head_moved',
    ])
  })

  it('an unproven newest approval is not re-reviewed', () => {
    assert.deepEqual(shape(run([record()], [facts({ reviews: [] })])), [
      'needs_you:approval_review_missing',
    ])
  })

  it('with follow-ups on, a posted or draft outcome is re-reviewed once the head has settled, and waits before that', () => {
    for (const kind of ['posted', 'draft'] as const) {
      const r = record({ kind, reviewId: 301 })
      assert.deepEqual(shape(run([r], [facts({ onNewCommits: true, headSettled: true })])), [
        're_review:head_moved',
      ])
      assert.deepEqual(shape(run([r], [facts({ onNewCommits: true })])), [
        'none:new_head_in_quiet_period',
      ])
      assert.deepEqual(
        shape(run([r], [facts({ onNewCommits: true, headSettled: true, isDraft: true })])),
        ['wait:pull_request_is_draft'],
      )
      assert.deepEqual(shape(run([r], [facts({ headSettled: true })])), [
        `none:${kind}_waits_for_re_request`,
      ])
    }
  })

  it('with follow-ups on, a needs-you or approved outcome also waits out the quiet period; an approval is still withdrawn at once', () => {
    const quiet = facts({ onNewCommits: true })
    assert.deepEqual(shape(run([record({ kind: 'needs_you', reviewId: null })], [quiet])), [
      'none:new_head_in_quiet_period',
    ])
    assert.deepEqual(shape(run([record()], [quiet])), [
      'none:new_head_in_quiet_period',
      'withdraw:head_moved_approval_proven',
    ])
  })

  it('a follow-up fact of the wrong type fails closed', () => {
    const bad = { ...facts(), onNewCommits: 'yes' } as unknown as HeadMoveFacts
    assert.deepEqual(shape(run([record({ kind: 'posted', reviewId: 301 })], [bad])), [
      'needs_you:facts_malformed',
    ])
  })

  it('a draft with findings waits for a re-request', () => {
    const d = one([record({ kind: 'draft' })], [facts()])
    assert.deepEqual([d.kind, d.reason], ['none', 'draft_waits_for_re_request'])
  })

  it('a posted Comment waits for a re-request, and needs a review id like a draft', () => {
    const d = one([record({ kind: 'posted', reviewId: 301 })], [facts()])
    assert.deepEqual([d.kind, d.reason], ['none', 'posted_waits_for_re_request'])
    assert.equal(shape(run([record({ kind: 'posted', reviewId: null })], [facts()])).length, 1)
    assert.match(
      shape(run([record({ kind: 'posted', reviewId: null })], [facts()]))[0] ?? '',
      /^needs_you:/,
    )
  })

  it('a needs-you item and then a posted Comment: the newer posted record decides, so nothing is re-reviewed', () => {
    const out = run(
      [
        record({ kind: 'needs_you', reviewId: null, postedAt: '2026-11-19T10:00:00Z' }),
        record({ kind: 'posted', reviewId: 301, postedAt: '2026-11-21T10:00:00Z' }),
      ],
      [facts()],
    )
    assert.ok(!shape(out).some((x) => x.startsWith('re_review')), shape(out).join())
  })

  it('a draft with findings and then a needs-you item re-reviews, once, from the newer record', () => {
    const out = run(
      [
        record({ kind: 'draft', reviewId: 300, postedAt: '2026-11-19T10:00:00Z' }),
        record({ kind: 'needs_you', reviewId: null, postedAt: '2026-11-21T10:00:00Z' }),
      ],
      [facts()],
    )
    assert.deepEqual(shape(out), ['none:superseded_by_newer_record', 're_review:head_moved'])
  })

  it('a needs-you item and then a draft waits', () => {
    const out = run(
      [
        record({ kind: 'needs_you', reviewId: null, postedAt: '2026-11-19T10:00:00Z' }),
        record({ kind: 'draft', reviewId: 300, postedAt: '2026-11-21T10:00:00Z' }),
      ],
      [facts()],
    )
    assert.deepEqual(shape(out), [
      'none:superseded_by_newer_record',
      'none:draft_waits_for_re_request',
    ])
  })

  it('a time tie goes to the larger review id', () => {
    const same = '2026-11-20T10:00:00Z'
    const out = run(
      [
        record({ kind: 'draft', reviewId: 900, postedAt: same }),
        record({ kind: 'needs_you', reviewId: null, postedAt: same }),
      ],
      [facts()],
    )
    assert.deepEqual(shape(out), [
      'none:draft_waits_for_re_request',
      'none:superseded_by_newer_record',
    ])
  })

  it('a time and id tie goes needs_you over approved over draft', () => {
    const same = '2026-11-20T10:00:00Z'
    const mk = (kind: HeadMoveRecord['kind']) => record({ kind, reviewId: 600, postedAt: same })
    for (const order of [
      ['draft', 'approved', 'needs_you'],
      ['needs_you', 'draft', 'approved'],
      ['approved', 'needs_you', 'draft'],
    ] as const) {
      const out = run(order.map(mk), [facts()])
      const re = out.filter((d) => d.kind === 're_review')
      assert.equal(re.length, 1)
      assert.equal(re[0]?.record.kind, 'needs_you')
    }
  })

  it('a pull request that is a GitHub draft waits instead of re-reviewing', () => {
    const d = one([record({ kind: 'needs_you', reviewId: null })], [facts({ isDraft: true })])
    assert.deepEqual([d.kind, d.reason], ['wait', 'pull_request_is_draft'])
  })

  it('no re-review when the newest record is already on the current head', () => {
    const out = run(
      [
        record({
          kind: 'needs_you',
          reviewId: null,
          postedHead: OLDER,
          postedAt: '2026-11-18T10:00:00Z',
        }),
        record({
          kind: 'needs_you',
          reviewId: null,
          postedHead: NEW,
          postedAt: '2026-11-21T10:00:00Z',
        }),
      ],
      [facts()],
    )
    assert.deepEqual(shape(out), ['none:superseded_by_newer_record', 'none:head_unchanged'])
  })

  it('two pull requests each get their own re-review', () => {
    const out = run(
      [
        record({ kind: 'needs_you', reviewId: null, number: 9 }),
        record({ kind: 'needs_you', reviewId: null, number: 7 }),
      ],
      [facts({ number: 7 }), facts({ number: 9 })],
    )
    assert.deepEqual(
      out.map((d) => [d.kind, recOf(d).number]),
      [
        ['re_review', 7],
        ['re_review', 9],
      ],
    )
  })
})

describe('head moves: order (rule 8)', () => {
  it('sorts by repository, number, then input order, whatever the input order', () => {
    const recs = [
      record({ repo: 'b/zed', repositoryId: '2', number: 1, kind: 'needs_you', reviewId: null }),
      record({ repo: 'a/one', repositoryId: '1', number: 12, kind: 'needs_you', reviewId: null }),
      record({ repo: 'a/one', repositoryId: '1', number: 3, kind: 'needs_you', reviewId: null }),
    ]
    const fs = [
      facts({ repo: 'b/zed', repositoryId: '2', number: 1 }),
      facts({ repo: 'a/one', repositoryId: '1', number: 12 }),
      facts({ repo: 'a/one', repositoryId: '1', number: 3 }),
    ]
    const names = (out: HeadMoveDecision[]) => out.map((d) => `${recOf(d).repo}#${recOf(d).number}`)
    const expected = ['a/one#3', 'a/one#12', 'b/zed#1']
    assert.deepEqual(names(run(recs, fs)), expected)
    assert.deepEqual(names(run([...recs].reverse(), [...fs].reverse())), expected)
  })

  it('gives the same output twice and does not change its input', () => {
    const recs = [record(), record({ kind: 'draft', reviewId: 3 })]
    const fs = [facts()]
    const before = JSON.stringify([recs, fs])
    assert.deepEqual(run(recs, fs), run(recs, fs))
    assert.equal(JSON.stringify([recs, fs]), before)
  })
})

// A small seeded generator (mulberry32), so the fuzz is the same on every run.
function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('head moves: nothing but a bounded withdraw writes (rule 7)', () => {
  it('holds over 3000 seeded random cases', () => {
    const rand = prng(20261127)
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
    const heads = [OLD, OLDER, NEW, OLD, NEW, OLD.toUpperCase(), 'abc', '', 'z'.repeat(40)]
    const logins = Array.from<string | null>({ length: 10 })
      .fill(VIEWER)
      .concat([VIEWER.toLowerCase(), 'mallory', null])
    const states = Array.from({ length: 9 }, () => 'APPROVED').concat([
      'DISMISSED',
      'COMMENTED',
      'weird',
    ])
    const allowed = new Set(['none', 'forget', 'withdraw', 're_review', 'wait', 'needs_you'])
    let withdraws = 0
    let reReviews = 0

    for (let n = 0; n < 3000; n++) {
      const recs: HeadMoveRecord[] = []
      const fs: HeadMoveFacts[] = []
      const prs = 1 + Math.floor(rand() * 3)
      for (let p = 0; p < prs; p++) {
        const number = 1 + p
        const reviews: HeadMoveReview[] = []
        for (let k = 0; k < 1 + Math.floor(rand() * 3); k++) {
          const kind = pick(['approved', 'needs_you', 'draft'] as const)
          const made: HeadMoveRecord = {
            repositoryId: '100',
            repo: 'acme/widgets',
            number,
            kind,
            reviewId: kind === 'needs_you' ? null : rand() < 0.1 ? null : 500 + recs.length,
            postedHead: pick([OLD, OLDER, OLD, OLDER, OLD, OLDER, OLD.toUpperCase(), 'abc']),
            postedAt: pick(['2026-11-20T10:00:00Z', '2026-11-21T10:00:00Z', 'not a time']),
          }
          recs.push(made)
          if (made.reviewId !== null && rand() < 0.8) {
            reviews.push({
              id: rand() < 0.9 ? made.reviewId : made.reviewId + 1,
              authorLogin: pick(logins),
              state: pick(states),
              body: pick([
                ...Array.from(
                  { length: 8 },
                  () => `t\n${markerFor(asciiLower(made.postedHead)) ?? ''}`,
                ),
                `t\n${markerFor(pick(heads)) ?? ''}`,
                `${markerFor(asciiLower(made.postedHead)) ?? ''}\nmore`,
                'plain',
              ]),
            })
          }
        }
        if (rand() < 0.9) {
          fs.push({
            repositoryId: pick(['100', '100', '101']),
            repo: 'acme/widgets',
            number,
            state: pick(['open', 'open', 'open', 'closed', 'merged'] as const),
            isDraft: rand() < 0.3,
            headSha: pick([NEW, NEW, NEW, NEW, NEW, NEW.toUpperCase(), OLD, '']),
            stop: rand() < 0.2,
            reviews,
          })
        }
      }

      const out = run(recs, fs)
      assert.ok(
        out.length >= recs.length,
        `a record got no decision: ${out.length} for ${recs.length}`,
      )
      const perPr = new Map<number, number>()
      for (const d of out) {
        assert.ok(allowed.has(d.kind), `unexpected kind ${d.kind}`)
        if (d.kind === 'withdraw') {
          withdraws++
          assert.deepEqual(Object.keys(d).sort(), [
            'kind',
            'number',
            'reason',
            'record',
            'repo',
            'reviewId',
          ])
          assert.equal(d.record.kind, 'approved')
          assert.equal(d.reviewId, d.record.reviewId)
          assert.equal(d.repo, d.record.repo)
          assert.equal(d.number, d.record.number)
          const f = fs.find((x) => x.number === d.number)
          assert.ok(f !== undefined && f.repositoryId === d.record.repositoryId)
          // closed without merging only for the closed rule, open only for the other two
          assert.equal(f.state === 'closed', d.reason === 'closed_approval_proven')
          assert.ok(f.state === 'open' || f.state === 'closed')
          if (d.reason === 'stopped_approval_proven') assert.equal(f.stop, true)
          assert.ok(f.reviews.some((r) => r.id === d.reviewId && r.state === 'APPROVED'))
        } else if (d.kind === 're_review') {
          reReviews++
          assert.deepEqual(Object.keys(d).sort(), ['head', 'kind', 'reason', 'record'])
          perPr.set(d.record.number, (perPr.get(d.record.number) ?? 0) + 1)
          assert.notEqual(d.record.kind, 'draft')
        } else {
          assert.deepEqual(Object.keys(d).sort(), ['kind', 'reason', 'record'])
        }
      }
      for (const count of perPr.values()) assert.ok(count <= 1)
    }
    assert.ok(withdraws > 100, `fuzz reached few withdraws: ${withdraws}`)
    assert.ok(reReviews > 100, `fuzz reached few re-reviews: ${reReviews}`)
  })
})

// Wrong types, one field at a time. `ok` says which values a field accepts; every other value must fail
// closed with the stated reason, and never become a withdraw or a re-review.
const WRONG_VALUES: readonly unknown[] = [
  null,
  undefined,
  7,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  -1,
  0,
  '',
  true,
  'x',
  {},
  [],
  ['a'],
]

type Spec = { field: string; ok: (v: unknown) => boolean; reason: (v: unknown) => string }

const isStr = (v: unknown): boolean => typeof v === 'string'
const isPos = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

const RECORD_SPECS: Spec[] = [
  { field: 'repositoryId', ok: (v) => isStr(v) && v !== '', reason: () => 'record_malformed' },
  { field: 'repo', ok: () => false, reason: () => 'record_malformed' },
  { field: 'number', ok: isPos, reason: () => 'record_malformed' },
  {
    field: 'kind',
    ok: () => false,
    reason: (v) => (typeof v === 'string' ? 'record_kind_unknown' : 'record_malformed'),
  },
  { field: 'reviewId', ok: isPos, reason: () => 'record_malformed' },
  { field: 'postedHead', ok: isStr, reason: () => 'record_malformed' },
  { field: 'postedAt', ok: isStr, reason: () => 'record_malformed' },
]

const FACTS_SPECS: Spec[] = [
  { field: 'repositoryId', ok: isStr, reason: () => 'facts_malformed' },
  { field: 'repo', ok: isStr, reason: () => 'facts_missing' },
  { field: 'number', ok: isPos, reason: () => 'facts_missing' },
  { field: 'state', ok: isStr, reason: () => 'facts_malformed' },
  { field: 'isDraft', ok: (v) => typeof v === 'boolean', reason: () => 'facts_malformed' },
  { field: 'headSha', ok: isStr, reason: () => 'facts_malformed' },
  { field: 'reviews', ok: Array.isArray, reason: () => 'facts_malformed' },
]

const REVIEW_SPECS: Spec[] = [
  { field: 'id', ok: () => false, reason: () => 'approval_review_missing' },
  {
    field: 'authorLogin',
    ok: (v) => v === null || isStr(v),
    reason: () => 'approval_review_malformed',
  },
  { field: 'state', ok: isStr, reason: () => 'approval_review_malformed' },
  { field: 'body', ok: (v) => v === null || isStr(v), reason: () => 'approval_review_malformed' },
]

function withField(base: object, field: string, value: unknown): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...base }
  if (value === undefined) delete copy[field]
  else copy[field] = value
  return copy
}

function call(records: unknown, f: unknown, viewerLogin: unknown = VIEWER): HeadMoveDecision[] {
  return decideHeadMoves({ records, facts: f, viewerLogin })
}

describe('head moves: wrong types fail closed', () => {
  it('a record with any one field of the wrong type is needs_you, never a decision', () => {
    for (const spec of RECORD_SPECS) {
      for (const value of WRONG_VALUES) {
        if (spec.ok(value)) continue
        const out = call([withField(record(), spec.field, value)], [facts()])
        const label = `record.${spec.field}=${String(value)}`
        assert.deepEqual(shape(out), [`needs_you:${spec.reason(value)}`], label)
      }
    }
  })

  it('an approved or draft record with no review id is malformed; needs_you may have none', () => {
    for (const kind of ['approved', 'draft'] as const) {
      const out = call([record({ kind, reviewId: null })], [facts()])
      assert.deepEqual(shape(out), ['needs_you:record_malformed'], kind)
    }
    const ok = call([record({ kind: 'needs_you', reviewId: null })], [facts()])
    assert.deepEqual(shape(ok), ['re_review:head_moved'])
  })

  it('a facts entry with any one field of the wrong type fails its records closed', () => {
    for (const spec of FACTS_SPECS) {
      for (const value of WRONG_VALUES) {
        if (spec.ok(value)) continue
        const out = call([record()], [withField(facts(), spec.field, value)])
        const label = `facts.${spec.field}=${String(value)}`
        assert.deepEqual(shape(out), [`needs_you:${spec.reason(value)}`], label)
      }
    }
  })

  it('a malformed facts entry poisons its pull request even beside a good one', () => {
    const bad = withField(facts(), 'isDraft', 'no')
    assert.deepEqual(shape(call([record()], [facts(), bad])), ['needs_you:facts_malformed'])
    assert.deepEqual(shape(call([record()], [bad, facts()])), ['needs_you:facts_malformed'])
  })

  it('a review with a wrong field never proves anything; its id pointing there is malformed', () => {
    for (const spec of REVIEW_SPECS) {
      for (const value of WRONG_VALUES) {
        if (spec.ok(value)) continue
        const f = facts({
          reviews: [withField(review(), spec.field, value) as unknown as HeadMoveReview],
        })
        const out = call([record()], [f])
        const label = `review.${spec.field}=${String(value)}`
        assert.deepEqual(shape(out), [`needs_you:${spec.reason(value)}`], label)
      }
    }
  })

  it('a malformed review sharing the stored id beside a good one is not used', () => {
    const bad = withField(review(), 'state', 7) as unknown as HeadMoveReview
    const out = call([record()], [facts({ reviews: [review(), bad] })])
    assert.deepEqual(shape(out), ['needs_you:approval_review_malformed'])
  })

  it('null entries are skipped or fail closed, never thrown on', () => {
    assert.deepEqual(shape(call([null], [facts()])), ['needs_you:record_malformed'])
    assert.deepEqual(shape(call([null, record()], [facts()])), [
      'withdraw:head_moved_approval_proven',
      're_review:head_moved',
      'needs_you:record_malformed',
    ])
    assert.deepEqual(shape(call([record()], [null])), ['needs_you:facts_missing'])
    assert.deepEqual(shape(call([record()], [null, facts()])), [
      'withdraw:head_moved_approval_proven',
      're_review:head_moved',
    ])
    const nullReview = facts({ reviews: [null as unknown as HeadMoveReview] })
    assert.deepEqual(shape(call([record()], [nullReview])), ['needs_you:approval_review_missing'])
    const mixed = facts({ reviews: [null as unknown as HeadMoveReview, review()] })
    assert.equal(call([record()], [mixed])[0]?.kind, 'withdraw')
  })

  it('a top level of the wrong shape decides nothing', () => {
    for (const value of [null, undefined, 7, 1.5, Number.NaN, true, 'x', {}]) {
      assert.deepEqual(call(value, [facts()]), [], `records=${String(value)}`)
      assert.deepEqual(call([record()], value), [], `facts=${String(value)}`)
    }
    for (const input of [null, undefined, 7, 'x', true, [], { facts: [] }, { records: [] }]) {
      assert.deepEqual(decideHeadMoves(input), [], `input=${String(input)}`)
    }
  })

  it('a viewer that is not a non-empty string is unknown for every well-formed record', () => {
    for (const value of [null, undefined, '', 7, 1.5, Number.NaN, true, {}, [], ['a']]) {
      const recs = [record(), record({ number: 8, kind: 'needs_you', reviewId: null }), 'junk']
      const out = decideHeadMoves({
        records: recs,
        facts: [facts(), facts({ number: 8 })],
        viewerLogin: value,
      })
      assert.deepEqual(
        shape(out),
        ['needs_you:viewer_unknown', 'needs_you:viewer_unknown', 'needs_you:record_malformed'],
        `viewer=${String(value)}`,
      )
    }
  })

  it('a malformed record is left out of the newest choice and does not cost a sibling its decision', () => {
    const good = record({ kind: 'needs_you', reviewId: null, postedAt: '2026-11-20T10:00:00Z' })
    const bad = record({ kind: 'needs_you', reviewId: null, postedAt: '2030-01-01T00:00:00Z' })
    const out = call([good, { ...bad, repositoryId: null }], [facts()])
    assert.deepEqual(shape(out), ['re_review:head_moved', 'needs_you:record_malformed'])
  })

  it('malformed records come after the rest, in input order', () => {
    const out = call([null, record(), 5], [facts()])
    assert.deepEqual(
      out.map((d) => d.record === null || d.record === 5),
      [false, false, true, true],
    )
  })
})

describe('head moves: ordering by time', () => {
  it('an unreadable postedAt counts as the oldest, so the readable record decides', () => {
    const readable = record({
      kind: 'needs_you',
      reviewId: null,
      postedAt: '2026-11-20T10:00:00Z',
      postedHead: OLD,
    })
    const unreadable = record({
      kind: 'draft',
      reviewId: 900,
      postedAt: 'not a time',
      postedHead: OLD,
    })
    for (const recs of [
      [readable, unreadable],
      [unreadable, readable],
    ]) {
      const out = call(recs, [facts()])
      assert.deepEqual(out.map((d) => d.kind).sort(), ['none', 're_review'])
      assert.equal(
        (out.find((d) => d.kind === 're_review')?.record as HeadMoveRecord).postedAt,
        readable.postedAt,
      )
    }
  })

  it('only an ISO 8601 time is readable', () => {
    const early = record({ kind: 'needs_you', reviewId: null, postedAt: '2026-11-20T10:00:00Z' })
    const later = record({ kind: 'draft', reviewId: 900, postedAt: '2030-01-01T00:00:00+02:00' })
    for (const at of ['2030-01-01T10:00Z', '2030-01-01T10:00:30.5-07:00']) {
      const o = call([early, record({ kind: 'draft', reviewId: 900, postedAt: at })], [facts()])
      assert.equal(
        o.some((d) => d.kind === 're_review'),
        false,
        at,
      )
    }
    assert.deepEqual(shape(call([early, later], [facts()])), [
      'none:superseded_by_newer_record',
      'none:draft_waits_for_re_request',
    ])
    for (const postedAt of [
      'Jan 1 2030',
      '2030-01-01',
      '2030-01-01 10:00:00',
      '2030-01-01T10:00',
      '2030-01-01T10:00:00',
    ]) {
      const out = call([early, record({ kind: 'draft', reviewId: 900, postedAt })], [facts()])
      assert.equal(
        out.some((d) => d.kind === 're_review'),
        true,
        postedAt,
      )
    }
  })
})

describe('head moves: look-alike logins', () => {
  it('a non-ASCII look-alike of the viewer is not the viewer', () => {
    const cyrillicE = String.fromCodePoint(0x435)
    const kelvin = String.fromCodePoint(0x212a)
    const fullwidthO = String.fromCodePoint(0xff2f)
    const cases: [string, string][] = [
      [`Owl-Own${cyrillicE}r`, VIEWER],
      [`${fullwidthO}wl-Owner`, VIEWER],
      [`${kelvin}ate`, 'kate'],
    ]
    for (const [authorLogin, viewer] of cases) {
      const f = facts({ reviews: [review({ authorLogin })] })
      const out = call([record()], [f], viewer)
      assert.deepEqual(shape(out), ['needs_you:approval_author_not_viewer'], authorLogin)
    }
  })
})

describe('head moves: wrong types injected at random', () => {
  it('never throws, and no withdraw or re-review comes from a malformed element', () => {
    const rand = prng(20261128)
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T
    let injected = 0
    let proven = 0

    for (let n = 0; n < 3000; n++) {
      const count = 1 + Math.floor(rand() * 4)
      const recs: Record<string, unknown>[] = []
      const fs: Record<string, unknown>[] = []
      const tainted = new Set<number>()
      for (let i = 1; i <= count; i++) {
        const kind = pick(['approved', 'needs_you', 'draft'] as const)
        const id = kind === 'needs_you' ? null : 500 + i
        recs.push({ ...record({ number: i, kind, reviewId: id }) })
        const rv = id === null ? [] : [{ ...review({ id }) }]
        fs.push({ ...facts({ number: i }), reviews: rv })
      }
      for (let i = 1; i <= count; i++) {
        if (rand() < 0.5) continue
        const where = pick(['record', 'facts', 'review'] as const)
        const specs =
          where === 'record' ? RECORD_SPECS : where === 'facts' ? FACTS_SPECS : REVIEW_SPECS
        const spec = pick(specs)
        const nullable =
          where === 'record' && spec.field === 'reviewId' && recs[i - 1]?.['kind'] === 'needs_you'
        const bad = WRONG_VALUES.filter((v) => !spec.ok(v) && !(nullable && v === null))
        const value = pick(bad)
        if (where === 'record') recs[i - 1] = withField(recs[i - 1] as object, spec.field, value)
        else if (where === 'facts') fs[i - 1] = withField(fs[i - 1] as object, spec.field, value)
        else {
          const f = fs[i - 1] as { reviews: object[] }
          if (f.reviews.length === 0) continue
          f.reviews = [withField(f.reviews[0] as object, spec.field, value)]
        }
        tainted.add(i)
        injected++
      }
      const out = call(recs, fs)
      for (const d of out) {
        if (d.kind === 'withdraw' || d.kind === 're_review' || d.kind === 'wait') {
          const number = (d.record as HeadMoveRecord).number
          assert.ok(!tainted.has(number), `${d.kind} for tainted pull request ${number}`)
          if (d.kind === 'withdraw') proven++
        }
      }
    }
    assert.ok(injected > 1000, `few injections: ${injected}`)
    assert.ok(proven > 100, `few withdraws: ${proven}`)
  })
})

describe('head moves: input that throws when read', () => {
  const boom = (base: object, field: string): object =>
    Object.defineProperty({ ...base }, field, {
      enumerable: true,
      get(): never {
        throw new Error('hostile')
      },
    })

  it('a record, a facts entry or a review whose field getter throws gives no decisions', () => {
    const f = facts()
    assert.deepEqual(call([boom(record(), 'kind')], [f]), [])
    assert.deepEqual(call([record()], [boom(f, 'headSha')]), [])
    assert.deepEqual(call([record()], [{ ...f, reviews: [boom(review(), 'state')] }]), [])
  })

  it('a top-level input whose records getter throws gives no decisions', () => {
    const input = Object.defineProperty({ facts: [facts()], viewerLogin: VIEWER }, 'records', {
      enumerable: true,
      get(): never {
        throw new Error('hostile')
      },
    })
    assert.deepEqual(decideHeadMoves(input), [])
  })
})
