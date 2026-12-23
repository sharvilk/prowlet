// A request that somebody else's review used up still stands for the review that began under it: GitHub takes the team
// off the requested reviewers and records no removal. A request taken off by hand does not stand.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { markerFor } from '../../src/core/marker.js'
import { NOT_POSTED_SUMMARIES } from '../../src/core/publisher.js'
import { OWNER, TEAM_CORE, TEAM_OTHER, sha } from '../fixtures/github.js'
import { build, blocker, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const requestedTeam = (id = TEAM_CORE) => ({
  event: 'review_requested',
  requested_team: { id, slug: `team-${id}` },
})
const requestedUser = (login = OWNER) => ({
  event: 'review_requested',
  requested_reviewer: { login },
})
const removedTeam = (id = TEAM_CORE) => ({
  event: 'review_request_removed',
  requested_team: { id, slug: `team-${id}` },
})
const removedUser = (login = OWNER) => ({
  event: 'review_request_removed',
  requested_reviewer: { login },
})
const reviewed = (login = 'team-mate', body = '', state = 'approved') => ({
  event: 'reviewed',
  user: { login },
  body,
  state,
})
const filler = (n: number) => Array.from({ length: n }, () => ({ event: 'committed' }))

const USED = [requestedTeam(), reviewed()]

/** A team-only request whose team is gone from the pull request by the time the review ends. */
const run = (timeline: NonNullable<Setup['timeline']>, over: Setup = {}) =>
  build({
    publish: 'post',
    via: 'team',
    pull: { head: sha(0xa1), users: [], teams: [] },
    outcome: outcomeOf({ kept: [blocker()] }),
    timeline,
    ...over,
  })

async function posts(timeline: NonNullable<Setup['timeline']>, over: Setup = {}): Promise<void> {
  const t = run(timeline, over)
  await t.step()
  assert.equal(t.w.commented().length, 1, 'posted as a Comment')
  assert.equal(t.w.created().length, 0)
}

async function keepsDraft(timeline: NonNullable<Setup['timeline']>, over: Setup = {}) {
  const t = run(timeline, over)
  const step = await t.step()
  assert.equal(t.w.commented().length, 0, 'nothing is posted')
  assert.equal(t.w.approved().length, 0)
  assert.equal(t.w.created().length, 1, 'the private draft')
  assert.equal(step.notification?.summary, NOT_POSTED_SUMMARIES.not_requested)
  return t
}

const reads = (t: ReturnType<typeof build>) => t.gh.paths('/repos/acme/api/issues/1/timeline')

describe('a request used up by somebody else’s review', () => {
  it('still stands: the team was asked, a teammate reviewed, and nothing removed the request', async () => {
    await posts(USED)
  })

  it('stands for an approval too, and the timeline is read once', async () => {
    const t = run(USED, {
      outcome: outcomeOf(),
      approve: true,
      approvalSwitch: true,
      acceptStale: true,
    })
    await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.equal(reads(t).length, 1)
  })

  it('stands for a request for changes', async () => {
    const t = run(USED, { requestChanges: true })
    await t.step()
    assert.equal(t.w.changed().length, 1)
    assert.equal(reads(t).length, 1)
  })

  it('does not stand when the team was taken off by hand', async () => {
    await keepsDraft([requestedTeam(), removedTeam()])
    await keepsDraft([requestedTeam(), reviewed(), removedTeam()])
  })

  it('does not stand when the owner was taken off by hand', async () => {
    await keepsDraft([requestedUser(), reviewed(), removedUser()])
    await keepsDraft([requestedTeam(), reviewed(), removedUser()])
  })

  it('stands again when the owner was asked again after a removal', async () => {
    await posts([requestedTeam(), removedTeam(), requestedTeam(), reviewed()])
  })

  it('ignores a removal of somebody else, or of a team the owner is not on', async () => {
    await posts([
      requestedTeam(),
      reviewed(),
      removedTeam(TEAM_OTHER),
      removedUser('another-person'),
    ])
  })

  it('does not stand when nobody else reviewed since the request, or the owner was never asked', async () => {
    await keepsDraft([requestedTeam()])
    await keepsDraft([reviewed(), requestedTeam()])
    await keepsDraft([reviewed()])
    await keepsDraft([requestedTeam(TEAM_OTHER), reviewed()])
    // a direct request is used up only by the owner's own review
    await keepsDraft([requestedUser(), reviewed()])
    await keepsDraft([])
  })

  it('does not stand when the teams cannot be listed', async () => {
    const t = run(USED, { teamIds: null })
    await t.step()
    assert.equal(t.w.commented().length, 0)
  })

  it('counts each of the owner’s teams', async () => {
    const teamIds = [TEAM_CORE, TEAM_OTHER]
    await posts([requestedTeam(TEAM_CORE), requestedTeam(TEAM_OTHER), reviewed()], { teamIds })
    await keepsDraft(
      [requestedTeam(TEAM_CORE), requestedTeam(TEAM_OTHER), reviewed(), removedTeam(TEAM_OTHER)],
      { teamIds },
    )
  })

  it('does not stand when the owner reviewed by hand since the request', async () => {
    await keepsDraft([requestedTeam(), reviewed(OWNER, 'my own words')])
    await keepsDraft([requestedTeam(), reviewed(), reviewed(OWNER.toUpperCase(), '', 'commented')])
    // before the newest request, or PRowlet's own: neither is a hand review since
    await posts([reviewed(OWNER, 'my own words'), ...USED])
    await posts([...USED, reviewed(OWNER, `old\n\n${markerFor(sha(0xc3))}`, 'commented')])
  })

  it('reads a timeline of several pages', async () => {
    const paged = [requestedTeam(), ...filler(150), reviewed()]
    const t = run(paged)
    await t.step()
    assert.equal(t.w.commented().length, 1)
    assert.equal(reads(t).length, 2)
    await keepsDraft([requestedTeam(), reviewed(), ...filler(150), removedTeam()])
  })

  it('keeps the draft when the timeline is cut short', async () => {
    const t = await keepsDraft([...USED, ...filler(600)])
    assert.equal(reads(t).length, 5, 'no page past the limit is asked for')
    await keepsDraft(USED, { timelineLink: '<https://api.github.com/x>; rel="next"; junk' })
  })

  it('keeps the draft when the timeline cannot be read', async () => {
    for (const timeline of [403, 404, 500, 'throws', 'junk'] as const) await keepsDraft(timeline)
    await keepsDraft([...USED, 'not an event'])
    await keepsDraft([...USED, { event: 'review_request_removed' }])
  })

  it('is not read while the owner is still listed, or the owner asked for this review again', async () => {
    const listed = run(USED, { pull: { head: sha(0xa1), users: [], teams: [TEAM_CORE] } })
    await listed.step()
    assert.equal(reads(listed).length, 0)
    const again = run(USED, { asked: 1 })
    await again.step()
    assert.equal(again.w.commented().length, 1)
    assert.equal(reads(again).length, 0)
  })

  it('posts nothing on a pull request closed or merged meanwhile', async () => {
    for (const after of [
      { state: 'closed' as const },
      { state: 'closed' as const, merged: true },
    ]) {
      const t = run(USED, { after: { head: sha(0xa1), users: [], teams: [], ...after } })
      await t.step()
      assert.equal(t.w.calls.length, 0)
      assert.equal(reads(t).length, 0)
    }
  })
})
