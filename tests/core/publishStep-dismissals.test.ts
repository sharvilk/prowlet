// A review that set dismissed findings aside re-reads whether they are still dismissed right before it writes an
// approval: an undo made while the review ran sends a Comment instead, with no approval record and no hold.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NOT_APPROVED_SENTENCES } from '../../src/core/approvalGates.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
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
  const LABEL = 'Set aside by a note of this repository: 1'
  /** Everything written to GitHub for the step: Comments, approvals and drafts. */
  const written = (t: ReturnType<typeof build>): string =>
    JSON.stringify([...t.w.commented(), ...t.w.approved(), ...t.w.created()])
  /** The owner is told the pull request needs him, and nothing is posted, approved or recorded. */
  const assertTold = (t: ReturnType<typeof build>, step: Awaited<ReturnType<typeof t.step>>) => {
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.note_set_aside)
    assert.equal(step.outcome?.kind, 'needs_you')
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.logs.length, 0, 'no approval record')
    assert.equal(t.w.commented().length, 0, 'nothing posted')
    assert.equal(step.outcome?.holdsApproval, undefined, 'a hold would approve it again later')
  }

  it('control: the same review with nothing set aside approves, with no label', async () => {
    const t = build({ ...APPROVE, outcome: outcomeOf({}) })
    await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.ok(!written(t).includes('set aside'))
  })

  describe('with the setting on, the default, and the note rule the only thing in the way', () => {
    it('posting with approval on: tells the owner it needs him, and posts and approves nothing', async () => {
      const outcome = outcomeOf({ noteAside: aside })
      assert.equal(outcome.panel.gate, 'PASS')
      const t = build({ ...APPROVE, outcome })
      assertTold(t, await t.step())
    })

    it('a draft that is left beside the notice says what a note set aside', async () => {
      const t = build({
        ...APPROVE,
        outcome: outcomeOf({ noteAside: aside, kept: [finding('N1', { severity: 'nit' })] }),
      })
      const step = await t.step()
      assert.equal(step.notification?.kind, 'needs_you')
      assert.equal(t.w.created().length, 1)
      assert.ok((t.w.created()[0]?.body ?? '').includes(LABEL))
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 0)
    })

    it('a dry run of a posting repository says it would tell the owner, and writes nothing', async () => {
      const t = build({ ...APPROVE, dry: true, outcome: outcomeOf({ noteAside: aside }) })
      const step = await t.step()
      assert.equal(step.notification?.kind, 'needs_you')
      assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.note_set_aside)
      assert.equal(step.notification?.dry, true)
      assert.deepEqual([t.w.approved(), t.w.commented(), t.w.created()], [[], [], []])
    })

    for (const [name, setup] of [
      ['not posting', { publish: 'draft', approve: true }],
      ['paused', { publish: 'post', approve: true, paused: true }],
    ] as [string, Setup][]) {
      it(`${name}: tells the owner it needs him, with an outcome row, and posts and approves nothing`, async () => {
        const t = build({ ...setup, outcome: outcomeOf({ noteAside: aside }) })
        assertTold(t, await t.step())
      })

      it(`${name}: a review with only minors the mode would approve is told too, not left as a draft`, async () => {
        const t = build({
          ...setup,
          approvalMode: 'lenient',
          outcome: outcomeOf({ noteAside: aside, kept: [finding('M1', { severity: 'minor' })] }),
        })
        const step = await t.step()
        assert.equal(step.notification?.kind, 'needs_you')
        assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.note_set_aside)
        assert.deepEqual(t.w.approved(), [])
        assert.equal(t.w.commented().length, 0)
      })

      it(`${name}: a draft that is left beside the notice says what a note set aside`, async () => {
        const t = build({
          ...setup,
          outcome: outcomeOf({ noteAside: aside, kept: [finding('N1', { severity: 'nit' })] }),
        })
        const step = await t.step()
        assert.equal(step.notification?.kind, 'needs_you')
        assert.equal(t.w.created().length, 1)
        assert.ok((t.w.created()[0]?.body ?? '').includes(LABEL))
        assert.deepEqual(t.w.approved(), [])
      })
    }

    it('a set-aside entry marked as carried counts and is told like a fresh one', async () => {
      const carried = [{ ...aside[0]!, carried: true }]
      const t = build({ ...APPROVE, outcome: outcomeOf({ noteAside: carried }) })
      assertTold(t, await t.step())
    })
  })

  describe('with the setting on and something else in the way of an approval', () => {
    it('approving not turned on for the repository: the Comment says so and that a note set a finding aside, and the owner is not told it needs him', async () => {
      const t = build({ publish: 'post', approve: false, outcome: outcomeOf({ noteAside: aside }) })
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 1)
      assert.ok((t.w.commented()[0]?.body ?? '').includes(LABEL))
      assert.equal(step.notification?.kind, 'posted')
      const summary = step.notification?.summary ?? ''
      assert.ok(summary.includes(NOT_APPROVED_SENTENCES.not_opted_in), summary)
      assert.ok(!summary.includes(NOT_APPROVED_SENTENCES.note_set_aside), summary)
    })

    it('a state that is not ready: the Comment names the state and is labelled', async () => {
      const t = build({
        ...APPROVE,
        prState: { ...CLEAR_STATE, checks: 'failing' },
        outcome: outcomeOf({ noteAside: aside }),
      })
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(step.notification?.kind, 'posted')
      assert.ok((t.w.commented()[0]?.body ?? '').includes(LABEL))
      assert.ok(!(step.notification?.summary ?? '').includes(NOT_APPROVED_SENTENCES.note_set_aside))
      // the review waits for the checks: the approval is held, and the head-move pass settles it when they pass
      assert.equal(step.outcome?.holdsApproval, true)
    })

    it('a standing finding beside a set-aside one: the Comment lists it and says a note set one aside', async () => {
      const t = build({
        ...APPROVE,
        outcome: outcomeOf({ noteAside: aside, kept: [finding('B1', { severity: 'blocker' })] }),
      })
      const step = await t.step()
      assert.equal(step.notification?.kind, 'posted')
      assert.deepEqual(t.w.approved(), [])
      assert.ok((t.w.commented()[0]?.body ?? '').includes(LABEL))
    })

    it('approving not turned on for a repository that does not post: decided as without notes, drafted with the sentence, the owner not told it needs him', async () => {
      const t = build({
        publish: 'draft',
        approve: false,
        outcome: outcomeOf({ noteAside: aside, kept: [finding('N1', { severity: 'nit' })] }),
      })
      const step = await t.step()
      assert.notEqual(step.notification?.kind, 'needs_you')
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 0)
      assert.equal(t.w.created().length, 1)
      assert.ok((t.w.created()[0]?.body ?? '').includes(LABEL))
    })
  })

  describe('with the setting off', () => {
    const OFF: Setup = { ...APPROVE, noteAsideHoldsApproval: false }

    it('approves a clean review, and the approval says a note set a finding aside, with the count', async () => {
      const two = [...aside, { finding: finding('F2', { title: 'Another' }), noteId: 'm-3f9a1c21' }]
      const one = build({ ...OFF, outcome: outcomeOf({ noteAside: aside }) })
      await one.step()
      assert.equal(one.w.approved().length, 1)
      assert.ok(
        (one.w.approved()[0]?.body ?? '').includes('Set aside by a note of this repository: 1'),
      )
      const both = build({ ...OFF, outcome: outcomeOf({ noteAside: two }) })
      await both.step()
      assert.ok(
        (both.w.approved()[0]?.body ?? '').includes('Set aside by a note of this repository: 2'),
      )
    })

    it('approves with comments and says so', async () => {
      const t = build({
        ...OFF,
        outcome: outcomeOf({
          noteAside: aside,
          kept: [finding('M1', { severity: 'minor', mustFix: FOLLOWS })],
        }),
      })
      await t.step()
      assert.equal(t.w.approved().length, 1)
      assert.ok((t.w.approved()[0]?.body ?? '').includes(LABEL))
    })

    it('never approves past another gate: the decision is the one without the note, and the Comment says what a note set aside', async () => {
      const cases: [string, Setup, 'comment' | 'nothing', string | null][] = [
        [
          'owner switch off',
          { ...OFF, ownerSwitch: false },
          'comment',
          NOT_APPROVED_SENTENCES.owner_switch_off,
        ],
        ['not posting', { ...OFF, publish: 'draft' }, 'nothing', null],
        ['paused', { ...OFF, paused: true }, 'nothing', null],
        [
          'checks failing',
          { ...OFF, prState: { ...CLEAR_STATE, checks: 'failing' } },
          'comment',
          'the checks have not passed',
        ],
      ]
      for (const [name, setup, written, reason] of cases) {
        const t = build({ ...setup, outcome: outcomeOf({ noteAside: aside }) })
        const step = await t.step()
        assert.deepEqual(t.w.approved(), [], name)
        assert.notEqual(step.notification?.kind, 'needs_you', name)
        if (written === 'nothing') {
          // a clean review of a repository that does not post, or a paused queue, is not written at all
          assert.deepEqual([t.w.commented(), t.w.created()], [[], []], name)
        } else {
          assert.equal(t.w.commented().length, 1, name)
          assert.ok((t.w.commented()[0]?.body ?? '').includes(LABEL), name)
          assert.ok(
            (step.notification?.summary ?? '').includes(reason ?? ''),
            `${name}: ${step.notification?.summary}`,
          )
        }
      }
    })
  })

  describe('the last look before the approval is written', () => {
    const OFF: Setup = { ...APPROVE, noteAsideHoldsApproval: false }

    it('control: a note that still stands, with the setting off, approves', async () => {
      const t = build({ ...OFF, outcome: outcomeOf({ noteAside: aside }) })
      await t.step()
      assert.equal(t.w.approved().length, 1)
    })

    it('a setting that holds by then sends a Comment: no approval, no approval record, no hold', async () => {
      const t = build({
        ...OFF,
        noteAsideHoldsApprovalLater: true,
        outcome: outcomeOf({ noteAside: aside }),
      })
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.logs.length, 0, 'no approval record')
      assert.equal(t.w.commented().length, 1)
      assert.equal(step.notification?.kind, 'posted')
      assert.equal(step.outcome?.holdsApproval, undefined)
    })

    for (const [name, noteIds] of [
      ['a note that was removed while the review ran', []],
      ['another note standing in its place', ['m-00000001']],
      ['notes that cannot be read', null],
      ['notes whose read throws', 'throws'],
    ] as [string, NonNullable<Setup['noteIds']> | null][]) {
      it(`${name} sends a Comment: no approval, no approval record`, async () => {
        const t = build({ ...OFF, noteIds, outcome: outcomeOf({ noteAside: aside }) })
        const step = await t.step()
        assert.deepEqual(t.w.approved(), [])
        assert.equal(t.logs.length, 0, 'no approval record')
        assert.equal(t.w.commented().length, 1)
        assert.equal(step.notification?.kind, 'posted')
      })
    }

    it('a review that set nothing aside asks nothing of the notes', async () => {
      const t = build({ ...OFF, noteIds: 'throws', outcome: outcomeOf({}) })
      await t.step()
      assert.equal(t.w.approved().length, 1)
    })
  })

  it('writes neither the note id, nor the text of a note that reads like a finding title, nor the finding it set aside, in any approval mode or setting', async () => {
    // the finding the note set aside carries the note's own words and an id-like string
    const noted = [
      {
        finding: finding('F1', {
          title: 'Migrations run by hand before deploy',
          body: 'Migrations run by hand before deploy, as note m-3f9a1c20 says; see also m-3f9a1c21.',
        }),
        noteId: 'm-3f9a1c20',
      },
    ]
    for (const noteAsideHoldsApproval of [true, false] as const) {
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
              noteAside: noted,
              ...(minor ? { kept: [finding('M1', { severity: 'minor' })] } : {}),
            }),
          })
          await t.step()
          const text = written(t)
          const where = `${noteAsideHoldsApproval} ${approvalMode} ${publish} ${minor}`
          assert.ok(!text.includes('m-3f9a1c2'), where)
          assert.ok(!text.includes('Migrations run by hand'), where)
          assert.ok(!text.includes('Column read'), where)
        }
      }
    }
  })
})
