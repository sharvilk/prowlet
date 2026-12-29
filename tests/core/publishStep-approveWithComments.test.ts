// An approval that lists minors, through the real publish step with a scripted GitHub and a recording writer: what is
// posted (one approval request carrying the minors and nits as inline comments and in the body), what the owner is
// told, and the cases where the same review is a Comment instead.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isOwnApprovalBody } from '../../src/core/approvalGates.js'
import { markerFor } from '../../src/core/marker.js'
import { clearState, standing } from '../approvalFixtures.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
import { HEAD, WORKFLOW_DIFF, build, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import type { Finding } from '../../src/core/findings.js'
import { APPROVED_TITLE, titleLine } from '../../src/core/reviewText.js'

const APPROVE: Setup = { publish: 'post', approve: true }
const PENDING = clearState(HEAD, { checks: 'pending' })
const REQUESTED = clearState(HEAD, { changeRequestedBy: [standing('quinn-reviewer')] })

const minor = (id: string, over: Partial<Finding> = {}): Finding =>
  finding(id, { severity: 'minor', mustFix: FOLLOWS, ...over })

/** How a Comment that lists one minor finding opens. */
const ONE_CAN_WAIT = `${titleLine('🟡 Nothing has to be fixed first')}\n\nThere is one small comment on the code that can wait.\n\n`
/** What only a review with nothing to list says. */
const NOTHING_TO_CHANGE = /Nothing to fix|nothing in them has to change|Nothing in what was read/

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
    assert.ok(
      body.startsWith(
        `${titleLine(APPROVED_TITLE)}\n\nLooks good. There are 2 small comments on the code, and none of them has to hold this up.\n\n`,
      ),
      body,
    )
    assert.ok(isOwnApprovalBody(body), 'the head-move pass can tell it is PRowlet’s own approval')
    assert.match(body, /<details>\n<summary>1 nit<\/summary>\n\n- \[`a\.ts:\d+`\]\([^)]*\) title/)
    assert.ok(body.trimEnd().endsWith(markerFor(HEAD) ?? '?'), 'the marker is last')
    assert.doesNotMatch(body, NOTHING_TO_CHANGE)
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
    assert.match(sent?.body ?? '', /There is one small comment below, and it does not have to/)
    assert.match(sent?.body ?? '', /\*\*🟡 Can wait\*\*\n\n- a general minor: \[a\.ts\]\(/)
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

  it('is a Comment listing the findings when minors must be fixed before merging, and for strict', async () => {
    const six = Array.from({ length: 6 }, (_, i) =>
      minor(`m${i + 1}`, { line: 11 + i, mustFix: { must: true, why: 'Old links stay valid.' } }),
    )
    const over = build({ ...APPROVE, outcome: outcomeOf({ kept: six }) })
    const step = await over.step()
    assert.deepEqual(over.w.approved(), [])
    assert.equal(over.w.commented().length, 1)
    const listed = over.w.commented()[0]?.body ?? ''
    assert.ok(listed.startsWith(`${titleLine('🛠️ Six fixes before this merges')}\n`), listed)
    assert.match(listed, /\n6\. title m6: /)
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
    assert.ok(body.startsWith(ONE_CAN_WAIT), body)
    assert.match(
      t.w
        .commented()[0]
        ?.comments.map((c) => c.body)
        .join('\n') ?? '',
      /still listed/,
    )
    assert.doesNotMatch(body, NOTHING_TO_CHANGE)
    assert.equal(step.notification?.kind, 'posted')
  })
  it('leaves a hold that approves with the comments when the last look finds the checks running', async () => {
    const t = build({
      ...APPROVE,
      prStateLater: PENDING,
      outcome: outcomeOf({ kept: [minor('m1', { title: 'still listed' })] }),
    })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.w.commented().length, 1)
    // the reason stands under the title, once, and not as a note at the end
    assert.ok(
      t.w
        .commented()[0]
        ?.body.startsWith(
          `${ONE_CAN_WAIT.trimEnd()} Not approved yet: the checks are still running. If they pass and nothing else has changed, an approval follows.\n\n`,
        ),
      t.w.commented()[0]?.body,
    )
    assert.doesNotMatch(t.w.commented()[0]?.body ?? '', /approval waits for them/)
    assert.equal(step.outcome?.kind, 'posted')
    assert.equal(step.outcome?.holdsApproval, true)
    assert.equal(step.outcome?.heldMinors?.verdict.blockingMinors, 1)
    assert.deepEqual(
      step.outcome?.heldMinors?.keys,
      ['src/a.ts|correctness|still listed'],
      'the fingerprints the record gives',
    )
    assert.equal(step.outcome?.heldMinors?.verdict.reviewedHead, HEAD)
  })

  it('leaves no hold when the last look finds another reviewer’s request for changes: the Comment that lists the minors stands', async () => {
    const t = build({
      ...APPROVE,
      prStateLater: REQUESTED,
      outcome: outcomeOf({ kept: [minor('m1', { title: 'still listed' })] }),
    })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.w.commented().length, 1)
    assert.equal(step.outcome?.kind, 'posted')
    assert.equal(step.outcome?.holdsApproval, undefined, 'no row for the head-move pass to approve')
  })

  it('leaves a hold, and says an approval with these comments waits, when running checks stop it at the decision', async () => {
    const t = build({
      ...APPROVE,
      prState: PENDING,
      outcome: outcomeOf({ kept: [minor('m1'), minor('m2', { line: 12 })] }),
    })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.match(
      t.w.commented()[0]?.body ?? '',
      /There are 2 small comments on the code that can wait\./,
    )
    assert.equal(
      step.notification?.summary,
      'Not approved because: the checks are still running, and an approval with these comments waits for them to pass.',
    )
    assert.equal(step.outcome?.holdsApproval, true)
    assert.equal(step.outcome?.heldMinors?.verdict.blockingMinors, 2)
  })

  it('promises no approval for a review that was asked for again, which leaves no hold', async () => {
    const t = build({
      ...APPROVE,
      asked: 1,
      prState: PENDING,
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    const step = await t.step()
    assert.equal(step.outcome?.holdsApproval, undefined)
    const body = t.w.commented()[0]?.body ?? ''
    assert.doesNotMatch(body, /an approval follows/)
    assert.match(body, /Not approved: the checks are still running\./)
    assert.doesNotMatch(body, /approval waits/)
  })

  it('promises an approval after running checks only where the held approval can end in one', async () => {
    const run = outcomeOf({ kept: [] })
    const noteAside = [
      { finding: nit('x'), noteId: 'n1', held: false, carried: false },
    ] as unknown as NonNullable<typeof run.panel.noteAside>
    const outcome = { ...run, panel: { ...run.panel, noteAside } }
    const bodyOf = async (over: Setup): Promise<string> => {
      const t = build({ ...APPROVE, prState: PENDING, ...over })
      const step = await t.step()
      assert.equal(step.outcome?.holdsApproval, true)
      return t.w.commented()[0]?.body ?? ''
    }
    for (const body of [
      await bodyOf({ outcome: run }),
      await bodyOf({ outcome, noteAsideHoldsApproval: false }),
    ]) {
      assert.match(body, /Not approved yet: .* an approval follows\./)
    }
    // the repository holds an approval for a finding a note set aside: the pass ends this hold with the owner
    const body = await bodyOf({ outcome })
    assert.match(body, /Not approved: the checks are still running\./)
    assert.doesNotMatch(body, /approval follows/)
  })

  it('does not store the file lists, so a review with many risky files is still held', async () => {
    const riskFiles = Array.from({ length: 200 }, (_, i) => ({
      path: `deploy/environments/very/long/path/to/file-number-${i}.yml`,
      kind: 'ci' as const,
    }))
    const t = build({
      ...APPROVE,
      prState: PENDING,
      outcome: outcomeOf({ kept: [minor('m1')], riskFiles }),
    })
    const step = await t.step()
    assert.equal(step.outcome?.holdsApproval, true)
    assert.deepEqual(step.outcome?.heldMinors?.verdict.riskFiles, [])
    assert.deepEqual(step.outcome?.heldMinors?.verdict.notOpened, [])
  })

  it('keeps the verdict of a lenient review with many minors, and holds nothing the mode would not approve', async () => {
    const many = Array.from({ length: 7 }, (_, i) => minor(`m${i + 1}`, { line: 11 + i }))
    const lenient = build({
      ...APPROVE,
      approvalMode: 'lenient',
      prState: PENDING,
      outcome: outcomeOf({ kept: many }),
    })
    const held = await lenient.step()
    assert.equal(held.outcome?.holdsApproval, true)
    assert.equal(held.outcome?.heldMinors?.verdict.blockingMinors, 7)

    for (const mode of ['balanced', 'strict'] as const) {
      const refused = build({
        ...APPROVE,
        approvalMode: mode,
        prState: PENDING,
        outcome: outcomeOf({
          kept: many.map((one) => ({ ...one, mustFix: { must: true, why: '' } })),
        }),
      })
      const step = await refused.step()
      assert.equal(
        step.outcome?.holdsApproval,
        undefined,
        `${mode} mode never approves minors that must be fixed`,
      )
    }
  })

  it('never holds for a major, for a change to sensitive files, for a review the owner asked for again, or for a state that is not only running checks', async () => {
    const major1 = build({
      ...APPROVE,
      prState: PENDING,
      outcome: outcomeOf({ kept: [minor('m1'), major('m2')] }),
    })
    assert.equal((await major1.step()).outcome?.holdsApproval, undefined, 'a major')

    const sensitive = build({
      ...APPROVE,
      prState: PENDING,
      outcome: outcomeOf({ kept: [minor('m1')], diff: WORKFLOW_DIFF }),
    })
    assert.equal((await sensitive.step()).outcome?.holdsApproval, undefined, 'a sensitive file')

    const again = build({
      ...APPROVE,
      asked: 1,
      prState: PENDING,
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    assert.equal((await again.step()).outcome?.holdsApproval, undefined, 'asked for again')

    const conflict = build({
      ...APPROVE,
      prState: clearState(HEAD, { conflicts: 'conflicting' }),
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    assert.equal((await conflict.step()).outcome?.holdsApproval, undefined, 'a conflict')

    const both = build({
      ...APPROVE,
      prState: clearState(HEAD, { checks: 'pending', conflicts: 'conflicting' }),
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    assert.equal(
      (await both.step()).outcome?.holdsApproval,
      undefined,
      'a conflict beside running checks',
    )

    const behind = build({
      ...APPROVE,
      prState: clearState(HEAD, { checks: 'pending', behind: true, requiresUpToDate: 'yes' }),
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    assert.equal(
      (await behind.step()).outcome?.holdsApproval,
      undefined,
      'a branch that must be brought up to date beside running checks',
    )

    const failing = build({
      ...APPROVE,
      prState: clearState(HEAD, { checks: 'failing' }),
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    assert.equal((await failing.step()).outcome?.holdsApproval, undefined, 'failed checks')
  })

  it('is a Comment that says why, and leaves no hold, when another reviewer’s request for changes stops it at the decision', async () => {
    const t = build({
      ...APPROVE,
      prState: REQUESTED,
      outcome: outcomeOf({ kept: [minor('m1')] }),
    })
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.ok(
      t.w
        .commented()[0]
        ?.body.startsWith(
          `${ONE_CAN_WAIT.trimEnd()} Not approved: approving is left to the reviewer.\n\n`,
        ),
      t.w.commented()[0]?.body,
    )
    assert.match(step.notification?.summary ?? '', /Not approved because/)
    assert.equal(step.outcome?.holdsApproval, undefined)
  })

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
