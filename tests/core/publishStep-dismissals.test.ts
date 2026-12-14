// A review that set dismissed findings aside re-reads whether they are still dismissed right before it writes an
// approval: an undo made while the review ran sends a Comment instead, with no approval record and no hold.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import { noteAsideLine } from '../../src/core/publisher.js'
import { finding } from '../findingFixtures.js'
import { CLEAR_STATE, build, outcomeOf } from '../publishStepRig.js'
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
  const LABEL = noteAsideLine(1)
  /** Everything written to GitHub for the step: Comments, approvals and drafts. */
  const written = (t: ReturnType<typeof build>): string =>
    JSON.stringify([...t.w.commented(), ...t.w.approved(), ...t.w.created()])

  it('control: the same review with nothing set aside approves, with no label', async () => {
    const t = build({ ...APPROVE, outcome: outcomeOf({}) })
    await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.ok(!written(t).includes('set aside'))
  })

  describe('with the setting on, the default', () => {
    for (const [name, setup] of [
      ['posting with approval on', { publish: 'post', approve: true }],
      ['posting with approval off', { publish: 'post', approve: false }],
    ] as [string, Setup][]) {
      it(`${name}: posts the Comment that says a note set a finding aside, and approves nothing`, async () => {
        const outcome = outcomeOf({ noteAside: aside })
        assert.equal(outcome.panel.gate, 'PASS')
        const t = build({ ...setup, outcome })
        const step = await t.step()
        assert.deepEqual(t.w.approved(), [])
        assert.equal(t.logs.length, 0, 'no approval record')
        assert.equal(t.w.commented().length, 1)
        assert.ok((t.w.commented()[0]?.body ?? '').includes(LABEL))
        assert.equal(step.notification?.kind, 'posted')
        assert.ok(
          (step.notification?.summary ?? '').includes(NOT_APPROVED_SENTENCES.note_set_aside),
          step.notification?.summary ?? 'no summary',
        )
        assert.equal(step.outcome?.holdsApproval, undefined, 'a hold would approve it again later')
      })

      it(`${name}: a later review of the same pull request with the carried set-aside says so again`, async () => {
        const first = await build({ ...setup, outcome: outcomeOf({ noteAside: aside }) }).step()
        const t = build({ ...setup, outcome: outcomeOf({ noteAside: aside }) })
        const later = await t.step()
        assert.equal(later.notification?.kind, first.notification?.kind)
        assert.ok((t.w.commented()[0]?.body ?? '').includes(LABEL))
      })
    }

    for (const [name, setup] of [
      ['not posting', { publish: 'draft', approve: true }],
      ['paused', { publish: 'post', approve: true, paused: true }],
    ] as [string, Setup][]) {
      it(`${name}: tells the owner it needs him, with an outcome row, and posts and approves nothing`, async () => {
        const t = build({ ...setup, outcome: outcomeOf({ noteAside: aside }) })
        const step = await t.step()
        assert.equal(step.notification?.kind, 'needs_you')
        assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.note_set_aside)
        assert.equal(step.outcome?.kind, 'needs_you')
        assert.deepEqual(t.w.approved(), [])
        assert.equal(t.logs.length, 0, 'no approval record')
        assert.equal(t.w.commented().length, 0, 'nothing posted')
        assert.equal(step.outcome?.holdsApproval, undefined)
      })
    }

    it('a draft that is left beside the notice says it too', async () => {
      const t = build({
        publish: 'draft',
        approve: true,
        outcome: outcomeOf({ noteAside: aside, kept: [finding('N1', { severity: 'nit' })] }),
      })
      await t.step()
      assert.equal(t.w.created().length, 1)
      assert.ok((t.w.created()[0]?.body ?? '').includes(LABEL))
    })

    it('a dry run says it would tell the owner, and writes nothing', async () => {
      const t = build({
        publish: 'draft',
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
  })

  describe('with the setting off', () => {
    const OFF: Setup = { ...APPROVE, noteAsideHoldsApproval: false }

    it('approves a clean review, and the approval says a note set a finding aside, with the count', async () => {
      const two = [...aside, { finding: finding('F2', { title: 'Another' }), noteId: 'm-3f9a1c21' }]
      const one = build({ ...OFF, outcome: outcomeOf({ noteAside: aside }) })
      await one.step()
      assert.equal(one.w.approved().length, 1)
      assert.ok((one.w.approved()[0]?.body ?? '').includes(noteAsideLine(1)))
      const both = build({ ...OFF, outcome: outcomeOf({ noteAside: two }) })
      await both.step()
      assert.ok((both.w.approved()[0]?.body ?? '').includes(noteAsideLine(2)))
    })

    it('approves with comments and says so', async () => {
      const t = build({
        ...OFF,
        outcome: outcomeOf({ noteAside: aside, kept: [finding('M1', { severity: 'minor' })] }),
      })
      await t.step()
      assert.equal(t.w.approved().length, 1)
      assert.ok((t.w.approved()[0]?.body ?? '').includes(LABEL))
    })

    it('never approves past another gate, and the Comment says so too', async () => {
      for (const setup of [
        { ...OFF, ownerSwitch: false },
        { ...OFF, publish: 'draft' as const },
        { ...OFF, paused: true },
        { ...OFF, prState: { ...CLEAR_STATE, checks: 'failing' as const } },
      ]) {
        const t = build({ ...setup, outcome: outcomeOf({ noteAside: aside }) })
        await t.step()
        assert.deepEqual(t.w.approved(), [], JSON.stringify(setup))
        assert.ok(!t.w.commented().some((c) => c.body.includes('left to the reviewer')))
      }
    })
  })

  it('writes neither the note id nor the finding it set aside, in any approval mode or setting', async () => {
    const settings = [true, false] as const
    for (const noteAsideHoldsApproval of settings) {
      for (const approvalMode of ['strict', 'balanced', 'lenient'] as const) {
        for (const [publish, minor] of [
          ['post', false],
          ['post', true],
          ['draft', true],
        ] as const) {
          const t = build({
            publish,
            approve: true,
            noteAsideHoldsApproval,
            approvalMode,
            outcome: outcomeOf({
              noteAside: aside,
              ...(minor ? { kept: [finding('M1', { severity: 'minor' })] } : {}),
            }),
          })
          await t.step()
          const text = written(t)
          assert.ok(!text.includes('m-3f9a1c20'), `${noteAsideHoldsApproval} ${approvalMode}`)
          assert.ok(!text.includes('Column read before it exists'))
          assert.ok(text.includes(LABEL) || t.w.calls.length === 0)
        }
      }
    }
  })
})
