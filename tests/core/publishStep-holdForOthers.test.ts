// `hold_for_others`: another reviewer's standing request for changes keeps PRowlet from approving. Through
// the publish step with a scripted GitHub: the hold, who does not count, the setting, an unreadable review
// list, the owner's notification sentence and the neutral public text.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  NOT_APPROVED_SENTENCES,
  NOT_APPROVED_VOICE,
  publicNotApprovedSentence,
} from '../../src/core/approvalGates.js'
import { UNNAMED_REVIEWER } from '../../src/core/prStateReviews.js'
import { clearState, standing } from '../approvalFixtures.js'
import { HEAD, build } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { OWNER } from '../fixtures/github.js'

const APPROVE: Setup = { publish: 'post', approve: true }
const REQUESTED = clearState(HEAD, { changeRequestedBy: [standing('quinn-reviewer')] })

describe('hold_for_others at the decision', () => {
  it("another reviewer's standing request for changes holds the approval: a Comment goes out instead", async () => {
    const t = build({ ...APPROVE, prState: REQUESTED })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.logs.length, 0, 'no approval record')
    assert.equal(t.w.commented().length, 1)
    assert.equal(step.notification?.kind, 'posted')
  })

  it('a request from the author does not hold, in any letter case', async () => {
    for (const requester of ['sam-author', 'Sam-Author']) {
      const t = build({
        ...APPROVE,
        prState: clearState(HEAD, { changeRequestedBy: [standing(requester, 5)] }),
      })
      await t.step()
      assert.equal(t.w.approved().length, 1, requester)
    }
  })

  it('a request the owner made by hand holds, the review id telling it from PRowlet’s own', async () => {
    const byHand = build({
      ...APPROVE,
      prState: clearState(HEAD, { changeRequestedBy: [standing(OWNER, 5)] }),
    })
    await byHand.step()
    assert.deepEqual(byHand.w.approved(), [])
    const noId = build({
      ...APPROVE,
      prState: clearState(HEAD, { changeRequestedBy: [standing(OWNER)] }),
    })
    await noId.step()
    assert.deepEqual(noId.w.approved(), [], 'a request with no id cannot be shown to be PRowlet’s')
  })

  it('a bot with a standing request for changes holds like anyone else', async () => {
    const t = build({
      ...APPROVE,
      prState: clearState(HEAD, { changeRequestedBy: [standing('review-bot[bot]')] }),
    })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
  })

  it('a request from a reviewer GitHub gave no name for holds', async () => {
    const t = build({
      ...APPROVE,
      prState: clearState(HEAD, { changeRequestedBy: [standing(`${UNNAMED_REVIEWER}7`, 7)] }),
    })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
  })

  it('a request that no longer stands (the reviewer approved later, or it was dismissed) leaves the approval alone', async () => {
    const t = build({ ...APPROVE, prState: clearState(HEAD, { changeRequestedBy: [] }) })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  it('with the setting off the approval goes out over the request, as before', async () => {
    const t = build({ ...APPROVE, holdForOthers: false, prState: REQUESTED })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  it('reviews that could not be read hold the approval, and the owner is told the state was unread', async () => {
    const t = build({
      ...APPROVE,
      prState: clearState(HEAD, { changeRequestedBy: null }),
    })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(
      step.notification?.summary,
      `Not approved because: ${NOT_APPROVED_SENTENCES.unreadable}.`,
    )
  })

  it('unreadable reviews do not matter with the setting off', async () => {
    const t = build({
      ...APPROVE,
      holdForOthers: false,
      prState: clearState(HEAD, { changeRequestedBy: null }),
    })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  it('tells the owner the one fixed sentence, and the posted Comment stays neutral', async () => {
    const t = build({ ...APPROVE, prState: REQUESTED })
    const step = await t.step()
    assert.equal(
      step.notification?.summary,
      `Not approved because: ${NOT_APPROVED_SENTENCES.others_changes_requested}.`,
    )
    assert.ok(NOT_APPROVED_SENTENCES.others_changes_requested.includes('hold_for_others'))
    const body = t.w.commented()[0]?.body ?? ''
    assert.ok(
      body.includes(
        `Not approved because: ${publicNotApprovedSentence('others_changes_requested', [])}.`,
      ),
      body,
    )
    assert.equal(NOT_APPROVED_VOICE.others_changes_requested, 'left_to_reviewer')
    assert.ok(body.includes('approving is left to the reviewer'), body)
    for (const leak of [
      'hold_for_others',
      'request for changes',
      'quinn-reviewer',
      'config.toml',
    ]) {
      assert.ok(!body.includes(leak), `${leak} leaked into the posted Comment`)
    }
  })

  it('leaves a hold for the head-move pass: a request can be withdrawn without a push', async () => {
    const t = build({ ...APPROVE, prState: REQUESTED })
    const step = await t.step()
    assert.equal(step.outcome?.holdsApproval, true)
    assert.equal(step.outcome?.kind, 'posted')
  })
})

describe('hold_for_others at the last look before the write', () => {
  it('a request that appears between the decision and the write holds the approval', async () => {
    const t = build({ ...APPROVE, prStateLater: REQUESTED })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.logs.length, 0)
    assert.equal(t.w.commented().length + t.w.created().length, 1)
    assert.equal(step.outcome?.holdsApproval, true)
  })

  it('turning the setting off in between does not rescue an approval the decision already held', async () => {
    const t = build({ ...APPROVE, prState: REQUESTED, holdForOthersLater: false })
    await t.step()
    assert.deepEqual(t.w.approved(), [], 'the decision itself held it')
  })

  it('the setting turned on in config.toml in between holds it', async () => {
    const t = build({
      ...APPROVE,
      holdForOthers: false,
      holdForOthersLater: true,
      prStateLater: REQUESTED,
    })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
  })

  it('a request standing in the last look is not held when the setting is off then', async () => {
    const t = build({ ...APPROVE, holdForOthersLater: false, prStateLater: REQUESTED })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })
})
