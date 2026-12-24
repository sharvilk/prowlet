// PRowlet never goes over the owner's own words: a review of theirs that is newer than the newest request for them, or
// that came after this review was claimed, leaves PRowlet a Comment, never an approval or a request for changes.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { OWNER, TEAM_CORE, sha } from '../fixtures/github.js'
import { json } from '../fake-github.js'
import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import { COMMENT_ONLY_NOTICES } from '../../src/core/publishStep.js'
import type { StoredChangeRequest } from '../../src/core/watch-ports.js'
import { build, blocker, outcomeOf, CLEAR_STATE } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const CLAIMED = Date.parse('2026-12-01T12:00:00Z')
const at = (time: string): string => `2026-12-01T${time}:00Z`
const asked = (time: string) => ({
  event: 'review_requested',
  created_at: at(time),
  requested_reviewer: { login: OWNER },
})
const askedTeam = (time: string) => ({
  event: 'review_requested',
  created_at: at(time),
  requested_team: { id: TEAM_CORE },
})
const byHand = (state: string, time: string, body = '') => ({
  id: 6,
  user: { login: OWNER },
  state,
  body,
  submitted_at: at(time),
})

const approving: Setup = { approve: true, approvalSwitch: true, acceptStale: true }
const requesting: Setup = { outcome: outcomeOf({ kept: [blocker()] }), requestChanges: true }

function run(over: Setup, timeline: unknown[] | number = [asked('09:00')]) {
  const t = build({ publish: 'post', pull: { head: sha(0xa1), users: [] }, timeline, ...over })
  t.input.job = { ...t.input.job, claimedAt: CLAIMED }
  return t
}

const wrote = (t: ReturnType<typeof run>) => ({
  approved: t.w.approved().length,
  requested: t.w.changed().length,
  commented: t.w.commented().length,
})
const COMMENT_ONLY = { approved: 0, requested: 0, commented: 1 }

describe('the owner’s own review stands', () => {
  const OWN: readonly (readonly [string, Setup])[] = [
    ['approved', { reviews: [byHand('APPROVED', '10:00')] }],
    ['commented', { reviews: [byHand('COMMENTED', '10:00', 'my own words')] }],
    ['a thread reply, after the claim', { reviews: [byHand('COMMENTED', '12:30')] }],
    ['requested changes', { reviews: [byHand('CHANGES_REQUESTED', '10:00')] }],
  ]
  for (const [how, over] of OWN) {
    it(`${how}: no approval, a Comment`, async () => {
      const t = run({ ...approving, ...over })
      const step = await t.step()
      assert.deepEqual(wrote(t), COMMENT_ONLY, step.note)
      assert.doesNotMatch(t.w.commented()[0]?.body ?? '', /your own|review of your|Not approved/i)
      assert.match(step.notification?.summary ?? '', /review of your own/)
    })

    it(`${how}: no request for changes, a Comment`, async () => {
      const t = run({ ...requesting, ...over })
      const step = await t.step()
      assert.deepEqual(wrote(t), COMMENT_ONLY, step.note)
      assert.match(step.notification?.summary ?? '', /review of your own/)
    })
  }

  it('their request for changes is not approved over with hold_for_others = false', async () => {
    const t = run({
      ...approving,
      holdForOthers: false,
      reviews: [byHand('CHANGES_REQUESTED', '10:00')],
    })
    await t.step()
    assert.deepEqual(wrote(t), COMMENT_ONLY)
  })

  it('asked again after their own review: approved', async () => {
    for (const again of [asked('11:00'), askedTeam('11:00')]) {
      const t = run({ ...approving, reviews: [byHand('COMMENTED', '10:00')] }, [
        asked('09:00'),
        again,
      ])
      await t.step()
      assert.equal(t.w.approved().length, 1, JSON.stringify(again))
    }
  })

  it('submitted after the claim: held whatever was asked since', async () => {
    const t = run({ ...approving, reviews: [byHand('COMMENTED', '12:30')] }, [asked('12:45')])
    await t.step()
    assert.deepEqual(wrote(t), COMMENT_ONLY)
  })

  it('a timeline that cannot be read, or reviews cut short: no approval and no request', async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      user: { login: 'team-mate' },
      state: 'COMMENTED',
      body: '',
    }))
    for (const over of [approving, requesting]) {
      const t = run({ ...over, reviews: [byHand('COMMENTED', '10:00')] }, 403)
      await t.step()
      assert.deepEqual(wrote(t), COMMENT_ONLY)
      // every page is full: the newest reviews may not have been read
      const cut = run({ ...over })
      cut.gh.on('/repos/acme/api/pulls/1/reviews', () => json(200, full))
      await cut.step()
      assert.deepEqual([cut.w.approved().length, cut.w.changed().length], [0, 0])
    }
  })

  it('nothing of their own: approved, and no timeline is read', async () => {
    const t = run({ ...approving })
    await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.equal(t.gh.paths('/repos/acme/api/issues/').length, 0)
  })
})

describe('a review that may only comment', () => {
  const marked = (over: Setup, why: 'removed' | 'unread' = 'removed') => {
    const t = run(over, [asked('09:00')])
    t.input.job = { ...t.input.job, commentOnly: why }
    return t
  }

  it('never approves and never requests changes, and the owner is told why', async () => {
    for (const over of [approving, requesting]) {
      for (const why of ['removed', 'unread'] as const) {
        const t = marked(over, why)
        const step = await t.step()
        assert.deepEqual(wrote(t), COMMENT_ONLY)
        const summary = step.notification?.summary ?? ''
        assert.ok(summary.includes(COMMENT_ONLY_NOTICES[why]), summary)
      }
    }
  })

  it('leaves no held approval behind, even where the checks alone hold the approval', async () => {
    const t = marked({ ...approving, prState: { ...CLEAR_STATE, checks: 'pending' } })
    const step = await t.step()
    assert.equal(step.outcome?.holdsApproval, undefined)
  })
})

describe('a review that may only comment, with a request of PRowlet’s own standing', () => {
  it('takes the request back all the same, and still does not approve', async () => {
    const standing: StoredChangeRequest = {
      jobId: 9,
      repo: 'acme/api',
      number: 1,
      headSha: sha(0xc3),
      repositoryId: '5001',
      state: 'standing',
      reviewId: 100,
      loggedAt: 1,
      standingAt: 1,
      settledAt: null,
      settledWhy: null,
      refusedAt: null,
      nextCheckAt: 1,
      findingKeys: ['src/a.ts|correctness|a problem'],
      fixedKeys: [],
    }
    const fixed = outcomeOf({
      earlier: {
        entries: [
          {
            key: 'src/a.ts|correctness|a problem',
            title: 't',
            path: 'p',
            severity: 'major',
            status: 'fixed',
            cited: 'src/a.ts:1',
          },
        ],
      },
    })
    const t = run({ ...approving, requestChanges: true, requestRow: standing, outcome: fixed })
    t.input.job = { ...t.input.job, commentOnly: 'removed' }
    await t.step()
    assert.equal(t.cleared.length, 1)
    assert.deepEqual(wrote(t), COMMENT_ONLY)
  })
})

describe('checks still running, over a review of the owner’s own', () => {
  const waiting: Setup = { ...approving, prState: { ...CLEAR_STATE, checks: 'pending' } }

  it('no held approval is made, and the owner is told of their own review', async () => {
    const t = run({ ...waiting, reviews: [byHand('COMMENTED', '10:00')] }, [asked('09:00')])
    const step = await t.step()
    assert.equal(step.outcome?.holdsApproval, undefined)
    const summary = step.notification?.summary ?? ''
    assert.ok(summary.includes(NOT_APPROVED_SENTENCES.own_review), summary)
  })

  it('without one the hold is made', async () => {
    const t = run({ ...waiting }, [asked('09:00')])
    assert.equal((await t.step()).outcome?.holdsApproval, true)
  })
})
