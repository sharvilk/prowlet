// A review that set dismissed findings aside re-reads whether they are still dismissed right before it writes an
// approval: an undo made while the review ran sends a Comment instead, with no approval record and no hold.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import { finding } from '../findingFixtures.js'
import { build, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const APPROVE: Setup = { publish: 'post', approve: true }

describe('the dismissals a review relied on, read again before the approval', () => {
  it('control: findings still dismissed leave the approval as it was', async () => {
    const t = build({ ...APPROVE, dismissalsStand: true })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  it('a review that set nothing aside asks nothing', async () => {
    const t = build(APPROVE)
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  it('a finding that is no longer dismissed sends a Comment: no approval, no approval record, no hold', async () => {
    const t = build({ ...APPROVE, dismissalsStand: false })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.logs.length, 0, 'no approval record')
    assert.equal(t.w.commented().length, 1)
    assert.equal(step.notification?.kind, 'posted')
    assert.ok(
      (step.notification?.summary ?? '').includes(NOT_APPROVED_SENTENCES.dismissal_undone),
      step.notification?.summary ?? 'no summary',
    )
    assert.equal(step.outcome?.holdsApproval, undefined, 'the hold would approve it again later')
  })

  it('dismissals that cannot be read hold the approval back too', async () => {
    const t = build({ ...APPROVE, dismissalsStand: 'throws' })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.w.commented().length, 1)
  })
})

describe('a finding an owner’s note set aside, through the publish step', () => {
  const aside = [
    { finding: finding('F1', { title: 'Column read before it exists' }), noteId: 'm-3f9a1c20' },
  ]

  it('control: the same review with nothing set aside approves', async () => {
    const t = build({ ...APPROVE, outcome: outcomeOf({}) })
    await t.step()
    assert.equal(t.w.approved().length, 1)
  })

  const MODES: [string, Setup][] = [
    ['posting with approval on', { publish: 'post', approve: true }],
    ['posting with approval off', { publish: 'post', approve: false }],
    ['not posting', { publish: 'draft', approve: true }],
    ['paused', { publish: 'post', approve: true, paused: true }],
  ]

  for (const [name, setup] of MODES) {
    it(`${name}: tells the owner it needs him, with an outcome row, and posts and approves nothing`, async () => {
      const outcome = outcomeOf({ noteAside: aside })
      assert.equal(outcome.panel.gate, 'PASS')
      const t = build({ ...setup, outcome })
      const step = await t.step()
      assert.equal(step.notification?.kind, 'needs_you')
      assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.note_set_aside)
      assert.equal(step.outcome?.kind, 'needs_you')
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.logs.length, 0, 'no approval record')
      assert.equal(t.w.commented().length, 0, 'nothing posted')
      assert.equal(step.outcome?.holdsApproval, undefined, 'a hold would approve it again later')
    })

    it(`${name}: a later review of the same pull request with the carried set-aside is told again`, async () => {
      const first = await build({ ...setup, outcome: outcomeOf({ noteAside: aside }) }).step()
      const later = await build({ ...setup, outcome: outcomeOf({ noteAside: aside }) }).step()
      assert.equal(later.notification?.kind, first.notification?.kind)
      assert.equal(later.notification?.summary, NEEDS_YOU_SUMMARIES.note_set_aside)
      assert.equal(later.outcome?.kind, 'needs_you')
    })
  }

  it('a dry run says it would tell the owner, and writes nothing', async () => {
    const t = build({
      publish: 'post',
      approve: true,
      dry: true,
      outcome: outcomeOf({ noteAside: aside }),
    })
    const step = await t.step()
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(step.notification?.dry, true)
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.w.commented().length, 0)
  })

  it('does not name the note, its text or the finding in what is posted', async () => {
    const t = build({ ...APPROVE, outcome: outcomeOf({ noteAside: aside }) })
    await t.step()
    const posted = JSON.stringify(t.w.commented())
    assert.ok(!posted.includes('m-3f9a1c20'))
    assert.ok(!posted.includes('Column read before it exists'))
  })
})
