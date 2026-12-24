// The publish step for a pull request merged while it was read: the Comment is posted and the owner told so; no
// draft, no approval hold and no request row is left. Through the real entry point, a scripted GitHub and a
// recording writer.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { publishStep } from '../../src/core/publishStep.js'
import { CLEAR_STATE, blocker, build, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { sha } from '../fixtures/github.js'

const MERGED: Setup['after'] = { state: 'closed', merged: true }
const LATER: Setup['after'] = { state: 'closed', merged: true, head: sha(0xc1) }
const POSTED = 'Merged while PRowlet was reading it: a Comment review was posted.'

const withFindings = () => outcomeOf({ kept: [major(), nit()] })

/** The last look and every read after the decision see the pull request merged. */
const mergedAfter = (over: Setup = {}, how: Setup['after'] = MERGED) =>
  build({ outcome: withFindings(), after: how, ...over })

const writes = (t: ReturnType<typeof build>) => t.w.calls.map((c) => c.method)

describe('a pull request merged while it was read, where the repository posts', () => {
  for (const [what, how] of [
    ['at the commit read', MERGED],
    ['with a later commit', LATER],
  ] as const) {
    it(`posts a Comment and tells the owner, merged ${what}`, async () => {
      const t = mergedAfter({ publish: 'post' }, how)
      const step = await publishStep(t.input)
      assert.deepEqual(writes(t), ['createCommentReview'])
      assert.equal(step.moved, undefined, 'it is not sent back to the queue')
      assert.equal(step.notification?.kind, 'posted')
      assert.equal(step.notification?.summary, POSTED)
      assert.equal(step.notification?.counts?.major, 1)
      assert.equal(step.outcome?.kind, 'posted')
      assert.equal(
        step.note,
        'the pull request was merged meanwhile; posted a Comment review as review 4242',
      )
    })
  }

  it('leaves no approval hold, and writes no approval or request record', async () => {
    const approval = build({
      publish: 'post',
      approve: true,
      after: MERGED,
      prState: CLEAR_STATE,
    })
    const step = await publishStep(approval.input)
    assert.deepEqual(writes(approval), ['createCommentReview'])
    assert.equal(step.outcome?.kind, 'posted')
    assert.equal(step.outcome?.holdsApproval, undefined)

    // checks still running would leave a hold on an open pull request
    const held = build({
      publish: 'post',
      approve: true,
      after: MERGED,
      prState: { ...CLEAR_STATE, checks: 'pending' },
    })
    assert.equal((await publishStep(held.input)).outcome?.holdsApproval, undefined)

    const asked = build({
      publish: 'post',
      requestChanges: true,
      after: MERGED,
      outcome: outcomeOf({ kept: [blocker()] }),
    })
    const made = await publishStep(asked.input)
    assert.deepEqual(writes(asked), ['createCommentReview'])
    assert.equal(made.outcome?.kind, 'posted')
    assert.deepEqual(asked.requestLogs, [])
  })

  it('makes no draft when the last look says no, and says how many findings there are', async () => {
    const t = mergedAfter({ publish: 'post', pausedLater: true })
    const step = await publishStep(t.input)
    assert.deepEqual(writes(t), [])
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(
      step.notification?.summary,
      'Merged while PRowlet was reading it, so no draft was made. The review found 1 major finding and 1 nit; `prowlet findings` shows those above a nit.',
    )
    assert.equal(step.reviewId, null)
    assert.equal(step.outcome?.holdsApproval, undefined)
  })
})

describe('a pull request merged while it was read, where the repository keeps drafts', () => {
  it('makes no draft and tells the owner', async () => {
    const t = mergedAfter()
    const step = await publishStep(t.input)
    assert.deepEqual(writes(t), [])
    assert.match(
      step.notification?.summary ?? '',
      /^Merged while PRowlet was reading it, so no draft was made\./,
    )
    assert.equal(
      step.note,
      'the pull request was merged meanwhile; nothing was posted and no draft was made',
    )
  })
})

describe('a pull request closed without merging', () => {
  it('gets nothing, as before', async () => {
    for (const publish of ['post', 'draft'] as const) {
      const t = build({ publish, outcome: withFindings(), after: { state: 'closed' } })
      const step = await publishStep(t.input)
      assert.deepEqual(writes(t), [])
      assert.equal(step.notification, undefined)
      assert.equal(step.note, 'nothing was written: the pull request is closed or merged')
    }
  })
})

describe('a pull request already merged when the publish step first reads it', () => {
  // the usual case: it was merged while the passes ran, so even the decision sees it
  for (const [what, how] of [
    ['at the commit read', MERGED],
    ['with a later commit', LATER],
  ] as const) {
    it(`posts the Comment, merged ${what}`, async () => {
      for (const over of [{}, { approve: true, prState: CLEAR_STATE }] as Setup[]) {
        const t = build({ publish: 'post', outcome: withFindings(), pull: how, ...over })
        const step = await publishStep(t.input)
        assert.deepEqual(writes(t), ['createCommentReview'])
        assert.equal(step.notification?.summary, POSTED)
        assert.equal(step.outcome?.holdsApproval, undefined)
        assert.match(t.w.commented()[0]?.body ?? '', /merged while PRowlet was reading it/)
      }
    })

    it(`makes no draft and says it was merged, merged ${what}`, async () => {
      const t = build({ outcome: withFindings(), pull: how })
      const step = await publishStep(t.input)
      assert.deepEqual(writes(t), [])
      assert.match(step.notification?.summary ?? '', /^Merged while PRowlet was reading it, so no/)
    })
  }
})
