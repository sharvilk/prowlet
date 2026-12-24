// A review that began is finished and posted whatever became of the request while it ran: GitHub no longer listing the
// owner (a teammate reviewed first, or the team or the owner was taken off) holds back neither a Comment nor an approval.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { OWNER, TEAM_OTHER, sha } from '../fixtures/github.js'
import { build, blocker, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const HEAD_PULL = { head: sha(0xa1), users: [], teams: [] }
const approving: Setup = { approve: true, approvalSwitch: true, acceptStale: true }

/** How the request can be gone by the time the review ends, as the pull request and its reviews show it. */
const GONE: readonly (readonly [string, Setup])[] = [
  [
    'a teammate approved first',
    {
      via: 'team',
      reviews: [{ id: 5, user: { login: 'team-mate' }, state: 'APPROVED', body: '' }],
    },
  ],
  ['the team was taken off by hand', { via: 'team' }],
  ['the owner was taken off by hand', { via: 'user' }],
  [
    'only somebody else is asked now',
    { pull: { head: sha(0xa1), users: ['other'], teams: [TEAM_OTHER] } },
  ],
]

describe('a request that goes away while the review runs', () => {
  for (const [how, over] of GONE) {
    const run = (more: Setup) => build({ publish: 'post', pull: HEAD_PULL, ...over, ...more })

    it(`${how}: the Comment is posted, and no timeline is read`, async () => {
      const t = run({ outcome: outcomeOf({ kept: [blocker()] }) })
      const step = await t.step()
      assert.equal(t.w.commented().length, 1, step.note)
      assert.equal(t.w.created().length, 0, 'no private draft')
      assert.equal(step.notification?.kind, 'posted')
      assert.equal(t.gh.paths('/repos/acme/api/issues/').length, 0)
    })

    it(`${how}: the approval is posted`, async () => {
      const t = run({ outcome: outcomeOf(), ...approving })
      await t.step()
      assert.equal(t.w.approved().length, 1)
    })

    it(`${how}: the request for changes is posted`, async () => {
      const t = run({ outcome: outcomeOf({ kept: [blocker()] }), requestChanges: true })
      await t.step()
      assert.equal(t.w.changed().length, 1)
    })
  }

  it('every other gate still holds: paused, a skip label, closed, a moved head', async () => {
    for (const over of [
      { pausedLater: true },
      { skipAuthorsLater: ['sam-author'] },
      { after: { head: sha(0xa1), users: [], state: 'closed' as const } },
      { after: { head: sha(0xee), users: [] } },
    ]) {
      const t = build({ publish: 'post', pull: HEAD_PULL, ...approving, ...over })
      await t.step()
      assert.deepEqual([t.w.approved(), t.w.commented()], [[], []], JSON.stringify(over))
    }
  })

  it('the owner’s own hand review is no reason to keep it private', async () => {
    const byHand = [{ id: 6, user: { login: OWNER }, state: 'COMMENTED', body: 'my own words' }]
    const t = build({ publish: 'post', pull: HEAD_PULL, reviews: byHand })
    await t.step()
    assert.equal(t.w.commented().length, 1)
  })
})
