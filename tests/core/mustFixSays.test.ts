// What the author and the owner see: the list of what to fix before merging at the top of a review, the setting that
// turns it off, the owner's count of minors nobody answered for, and the findings views.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { APPROVED_WITH_COMMENTS_HEADLINE } from '../../src/core/approvalGates.js'
import { holdingFindingsOf } from '../../src/core/findingDismissals.js'
import type { Finding, MustFix } from '../../src/core/findings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { resolvePublishing } from '../../src/core/publishingSettings.js'
import { finding } from '../findingFixtures.js'
import { JOB, build, outcomeOf } from '../publishStepRig.js'

const YES: MustFix = { must: true, why: 'Anyone with an old message can sign in.' }
const NO: MustFix = { must: false, why: 'A retry undoes it.' }

const of = (id: string, title: string, over: Partial<Finding> = {}): Finding =>
  finding(id, { severity: 'minor', title, ...over })

const MIXED = [
  of('F1', 'Pager drops the last page', { severity: 'major', line: 11 }),
  of('F2', 'The reset link stays valid', { line: 12, mustFix: YES }),
  of('F3', 'Nobody answered this', { line: 30 }),
  of('F4', 'A name that hides', { line: 11, mustFix: NO }),
  of('F5', 'A comment that lies', { line: 40, mustFix: NO }),
]

const commentOf = async (kept: Finding[], over: Parameters<typeof build>[0] = {}) => {
  const t = build({ publish: 'post', outcome: outcomeOf({ kept }), ...over })
  const step = await t.step()
  const sent = t.w.commented()[0]
  assert.ok(sent, JSON.stringify(step))
  return { step, body: sent.body, comments: sent.comments }
}

describe('the list at the top of a Comment', () => {
  it('names what to fix first, then counts what can follow', async () => {
    const { body, comments } = await commentOf(MIXED)
    assert.match(body, /\*\*Fix before merging \(3\)\*\*/)
    assert.match(body, /- `src\/a\.ts:11` major: Pager drops the last page\n/)
    assert.match(body, /minor: The reset link stays valid\. Why now: Anyone with an old message/)
    assert.match(body, /minor: Nobody answered this\. PRowlet did not settle whether it can follow/)
    assert.match(body, /\*\*Can follow later \(2\)\*\*/)
    assert.ok(body.indexOf('Fix before merging') < body.indexOf('Can follow later'))
    const inline = comments.map((c) => c.body)
    assert.ok(inline.some((b) => b.startsWith('**major, fix before merging: Pager')))
    assert.ok(inline.some((b) => b.startsWith('**minor: A name that hides**')))
  })

  it('shows at most twenty lines, then how many more', async () => {
    const many = Array.from({ length: 23 }, (_, i) =>
      of(`F${i}`, `Thing ${i}`, { path: `src/f${i}.ts`, mustFix: YES }),
    )
    const { body } = await commentOf(many)
    assert.match(body, /Fix before merging \(23\)/)
    assert.match(body, /\nand 3 more\n/)
    assert.doesNotMatch(body, /Can follow later/)
  })

  it('lists one entry for folded findings, and a question that holds', async () => {
    const t = build({
      publish: 'post',
      outcome: outcomeOf({
        kept: [of('F1', 'One', { line: 11, mustFix: NO })],
        unexamined: [of('Q1', 'Is this locked', { line: 30, mustFix: YES })],
      }),
    })
    await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.match(body, /Fix before merging \(1\)/)
    assert.match(body, /Question \(minor\): Is this locked/)
  })

  it('is not there when nothing holds, on an approval with comments, or with fix_first off', async () => {
    const approved = build({
      publish: 'post',
      approve: true,
      outcome: outcomeOf({ kept: [of('F1', 'One', { mustFix: NO })] }),
    })
    await approved.step()
    const body = approved.w.approved()[0]?.body ?? ''
    assert.ok(body.startsWith(APPROVED_WITH_COMMENTS_HEADLINE), body)
    assert.doesNotMatch(body, /Fix before merging|Can follow later/)

    const off = await commentOf(MIXED, { fixFirst: false })
    assert.doesNotMatch(off.body, /Fix before merging|Can follow later/)
    assert.ok(off.comments.every((c) => !c.body.includes('fix before merging')))
  })
})

describe('the setting', () => {
  it('is true unless the file says false', () => {
    const problems: string[] = []
    const say = (key: string): void => void problems.push(key)
    assert.equal(resolvePublishing(undefined, say).fixFirst, true)
    assert.equal(resolvePublishing({ fix_first: false }, say).fixFirst, false)
    assert.deepEqual(problems, [])
    assert.equal(resolvePublishing({ fix_first: 'no' }, say).fixFirst, true)
    assert.deepEqual(problems, ['publishing.fix_first'])
  })
})

describe('the owner and the findings views', () => {
  it('tells the owner how many minors nobody answered for', async () => {
    const { step } = await commentOf(MIXED)
    assert.match(step.notification?.summary ?? '', /1 minor finding got no answer/)
    const answered = await commentOf([MIXED[0] as Finding, MIXED[1] as Finding])
    assert.doesNotMatch(answered.step.notification?.summary ?? '', /no answer/)
  })

  it('marks what to fix before merging, with its sentence', () => {
    const { panel } = outcomeOf({ kept: MIXED })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    const views = holdingFindingsOf({ ...record, createdAt: 1 }, {}, [])
    assert.deepEqual(Object.fromEntries(views.map((v) => [v.title, v.fixFirst])), {
      'Pager drops the last page': { why: '' },
      'The reset link stays valid': { why: YES.why },
      'Nobody answered this': { why: '' },
      'A name that hides': null,
      'A comment that lies': null,
    })
    const other = outcomeOf({
      kept: [
        finding('S1', { severity: 'minor', category: 'security', title: 'loose', mustFix: NO }),
        {
          ...finding('I1', { severity: 'minor', title: 'claim', line: 11, mustFix: NO }),
          source: { pass: 'reviewer', lens: 'intent' },
        },
      ],
    }).panel
    const kept = buildReviewRecord({ job: JOB, panel: other, passUsage: [], step: {}, now: 1 })
    assert.deepEqual(
      holdingFindingsOf({ ...kept, createdAt: 1 }, {}, []).map((v) => v.fixFirst),
      [null, null],
      'a minor that can follow is not marked, about security or about the text',
    )
    const old = {
      ...record,
      findings: record.findings.map((f) => {
        const before = { ...f }
        delete before.mustFix
        return before
      }),
    }
    const before = holdingFindingsOf({ ...old, createdAt: 1 }, {}, [])
    assert.equal(before.filter((v) => v.fixFirst !== null).length, 1, 'only the major')
  })
})
