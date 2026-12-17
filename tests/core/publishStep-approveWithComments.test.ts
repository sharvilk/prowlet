// An approval that lists minors, through the real publish step with a scripted GitHub and a recording writer: what is
// posted (one approval request carrying the minors and nits as inline comments and in the body), what the owner is
// told, and the cases where the same review is a Comment instead.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { APPROVED_WITH_COMMENTS_HEADLINE, isOwnApprovalBody } from '../../src/core/approvalGates.js'
import { markerFor } from '../../src/core/marker.js'
import { clearState, standing } from '../approvalFixtures.js'
import { finding } from '../findingFixtures.js'
import { HEAD, build, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import type { Finding } from '../../src/core/findings.js'

const APPROVE: Setup = { publish: 'post', approve: true }
const PENDING = clearState(HEAD, { checks: 'pending' })
const REQUESTED = clearState(HEAD, { changeRequestedBy: [standing('quinn-reviewer')] })

const minor = (id: string, over: Partial<Finding> = {}): Finding =>
  finding(id, { severity: 'minor', ...over })

describe('an approval with comments', () => {
  it('is one approval request that carries the minors inline, the nit in the closed section, and says so under a neutral heading', async () => {
    const t = build({
      ...APPROVE,
      outcome: outcomeOf({
        kept: [
          minor('m1', { title: 'first minor', line: 11 }),
          minor('m2', { title: 'second minor', line: 12 }),
          nit('n1'),
        ],
      }),
    })
    t.w.approveWith(() => ({ ok: true, reviewId: 4242 }))
    const step = await t.step()

    assert.equal(t.w.approved().length, 1, 'one approval')
    assert.deepEqual([t.w.created(), t.w.commented()], [[], []], 'nothing else is written')
    const sent = t.w.approved()[0]
    assert.equal(sent?.commitId, HEAD)
    const body = sent?.body ?? ''
    assert.ok(body.startsWith(`${APPROVED_WITH_COMMENTS_HEADLINE}\n`), body)
    assert.ok(isOwnApprovalBody(body), 'the head-move pass can tell it is PRowlet’s own approval')
    assert.match(body, /2 minor findings and 1 nit; comments on the changed lines: 2/)
    assert.match(body, /<details>\n<summary>1 nit<\/summary>\n\n- `src\/a.ts:\d+` title/)
    assert.ok(body.trimEnd().endsWith(markerFor(HEAD) ?? '?'), 'the marker is last')
    assert.doesNotMatch(body, /No blocking findings/)
    assert.equal(
      sent?.comments.length,
      2,
      'the minors are inline comments on the approval and the nit is not',
    )
    const inline = sent?.comments.map((c) => c.body).join('\n') ?? ''
    assert.match(inline, /first minor/)
    assert.match(inline, /second minor/)

    assert.equal(step.notification?.kind, 'approved')
    assert.equal(step.notification?.reviewId, '4242')
    assert.equal(step.notification?.summary, 'Approved with 2 minor findings (balanced mode).')
    assert.deepEqual(step.notification?.counts, { minor: 2, nit: 1 })
    assert.deepEqual(step.outcome, {
      kind: 'approved',
      reviewId: 4242,
      postedHead: HEAD,
      repositoryId: '5001',
    })
  })

  it('lists a finding that has no line in the body, with its place', async () => {
    const t = build({
      ...APPROVE,
      outcome: outcomeOf({
        kept: [minor('m1', { title: 'a general minor', anchor: 'general', line: null })],
      }),
    })
    await t.step()
    const sent = t.w.approved()[0]
    assert.equal(sent?.comments.length, 0)
    assert.match(sent?.body ?? '', /Findings, listed here/)
    assert.match(sent?.body ?? '', /a general minor/)
  })

  it('names the mode in the owner’s notice', async () => {
    const t = build({
      ...APPROVE,
      approvalMode: 'lenient',
      outcome: outcomeOf({
        kept: Array.from({ length: 7 }, (_, i) => minor(`m${i + 1}`, { line: 11 + i })),
      }),
    })
    const step = await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.equal(step.notification?.summary, 'Approved with 7 minor findings (lenient mode).')
  })

  it('tells the owner once that a finding the checks rated on both sides of the nit line was counted as a minor', async () => {
    const run = outcomeOf({ kept: [minor('m1')] })
    const [split] = run.panel.blocking
    assert.ok(split)
    split.split = true
    run.panel.reasons = ['severity_split', 'surviving_finding']
    const t = build({ ...APPROVE, outcome: run })
    const step = await t.step()
    assert.equal(t.w.approved().length, 1, 'a split is never a hand-over')
    assert.equal(
      step.notification?.summary,
      'Approved with 1 minor finding (balanced mode). The checks disagreed whether one finding blocks; it is counted as a minor.',
    )
    assert.equal((step.notification?.summary ?? '').match(/disagreed/g)?.length, 1)
  })

  it('is a Comment listing the findings when more minors remain than the mode allows, and for strict', async () => {
    const six = Array.from({ length: 6 }, (_, i) => minor(`m${i + 1}`, { line: 11 + i }))
    const over = build({ ...APPROVE, outcome: outcomeOf({ kept: six }) })
    const step = await over.step()
    assert.deepEqual(over.w.approved(), [])
    assert.equal(over.w.commented().length, 1)
    assert.match(over.w.commented()[0]?.body ?? '', /PRowlet found 6 minor findings/)
    assert.equal(step.notification?.kind, 'posted')

    const strict = build({
      ...APPROVE,
      approvalMode: 'strict',
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    await strict.step()
    assert.deepEqual(strict.w.approved(), [])
    assert.equal(strict.w.commented().length, 1)
  })

  it('is a Comment beside a major, and it is left a private draft on a repository that drafts', async () => {
    const withMajor = build({
      ...APPROVE,
      outcome: outcomeOf({ kept: [minor('m1'), major('m2')] }),
    })
    await withMajor.step()
    assert.deepEqual(withMajor.w.approved(), [])
    assert.equal(withMajor.w.commented().length, 1)

    const drafting = build({
      publish: 'draft',
      approve: true,
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    await drafting.step()
    assert.deepEqual([drafting.w.approved(), drafting.w.commented()], [[], []])
    assert.equal(drafting.w.created().length, 1)
  })

  it('goes out as the Comment that lists the findings when the last look no longer allows the approval', async () => {
    const t = build({
      ...APPROVE,
      ownerSwitchLater: false,
      outcome: outcomeOf({ kept: [minor('m1', { title: 'still listed' })] }),
    })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    const body = t.w.commented()[0]?.body ?? ''
    assert.match(body, /PRowlet found 1 minor finding/)
    assert.match(
      t.w
        .commented()[0]
        ?.comments.map((c) => c.body)
        .join('\n') ?? '',
      /still listed/,
    )
    assert.doesNotMatch(body, /No blocking findings/)
    assert.equal(step.notification?.kind, 'posted')
  })
  for (const [name, later] of [
    ['a check that is no longer passing', PENDING],
    ['another reviewer’s request for changes', REQUESTED],
  ] as const) {
    it(`leaves no hold when the last look finds ${name}: the Comment that lists the minors stands`, async () => {
      const t = build({
        ...APPROVE,
        prStateLater: later,
        outcome: outcomeOf({ kept: [minor('m1', { title: 'still listed' })] }),
      })
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.equal(t.w.commented().length, 1)
      assert.match(t.w.commented()[0]?.body ?? '', /PRowlet found 1 minor finding/)
      assert.equal(step.outcome?.kind, 'posted')
      assert.equal(
        step.outcome?.holdsApproval,
        undefined,
        'no row for the head-move pass to approve',
      )
    })
  }

  for (const [name, state] of [
    ['a check that is not passing', PENDING],
    ['another reviewer’s request for changes', REQUESTED],
  ] as const) {
    it(`is a Comment that says why, and leaves no hold, when ${name} stops it at the decision`, async () => {
      const t = build({
        ...APPROVE,
        prState: state,
        outcome: outcomeOf({ kept: [minor('m1')] }),
      })
      const step = await t.step()
      assert.deepEqual(t.w.approved(), [])
      assert.match(t.w.commented()[0]?.body ?? '', /PRowlet found 1 minor finding/)
      assert.match(step.notification?.summary ?? '', /Not approved because/)
      assert.equal(step.outcome?.holdsApproval, undefined)
    })
  }

  it('says in the Comment’s notice which gate stopped the approval', async () => {
    const t = build({ ...APPROVE, ownerSwitch: false, outcome: outcomeOf({ kept: [minor('m1')] }) })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.match(step.notification?.summary ?? '', /Not approved because/)
    assert.equal(step.outcome?.holdsApproval, undefined)
  })

  it('names how many findings the checks disagreed about, by count', async () => {
    const run = outcomeOf({ kept: [minor('m1'), minor('m2', { line: 20 })] })
    for (const blocking of run.panel.blocking) blocking.split = true
    run.panel.reasons = ['severity_split', 'surviving_finding']
    const t = build({ ...APPROVE, outcome: run })
    const step = await t.step()
    assert.match(
      step.notification?.summary ?? '',
      /The checks disagreed whether 2 findings block; they are counted as minors at the highest of their severities\./,
    )
  })
})
