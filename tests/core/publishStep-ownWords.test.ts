// PRowlet never goes over the owner's own words: a review of theirs that is newer than the newest request for them, or
// that came after this review was claimed, leaves PRowlet a Comment, never an approval or a request for changes.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { OWNER, TEAM_CORE, sha } from '../fixtures/github.js'
import { json } from '../fake-github.js'
import { build, blocker, outcomeOf } from '../publishStepRig.js'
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
