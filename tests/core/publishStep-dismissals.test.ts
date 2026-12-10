// A review that set dismissed findings aside re-reads whether they are still dismissed right before it writes an
// approval: an undo made while the review ran sends a Comment instead, with no approval record and no hold.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import { build } from '../publishStepRig.js'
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
