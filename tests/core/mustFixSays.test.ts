// What the author and the owner see: the list of what to fix before merging at the top of a review, the setting that
// turns it off, the owner's count of minors nobody answered for, and the findings views.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { APPROVED_WITH_COMMENTS_HEADLINE } from '../../src/core/approvalGates.js'
import { findingsViewOf, holdingFindingsOf } from '../../src/core/findingDismissals.js'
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

  it('says "Fix first" on a pull request merged meanwhile, after the line that says so', async () => {
    const pull = { state: 'closed', merged: true } as const
    const { body, comments } = await commentOf(MIXED, { pull })
    assert.match(body, /\*\*Fix first \(3\)\*\*/)
    assert.match(body, /\*\*Can follow later \(2\)\*\*/)
    assert.doesNotMatch(body, /before merging/)
    assert.ok(body.indexOf('was merged while') < body.indexOf('Fix first'))
    const inline = comments.map((c) => c.body)
    assert.ok(inline.some((b) => b.startsWith('**major, fix first: Pager')))

    const strict = await commentOf(MIXED, { pull, approve: true, approvalMode: 'strict' })
    assert.match(strict.body, /\*\*Fix first \(5\)\*\*/)
    assert.doesNotMatch(strict.body, /approves/)
  })

  it('shows at most twenty lines, then how many more', async () => {
    const many = Array.from({ length: 23 }, (_, i) =>
      of(`F${i}`, `Thing ${i}`, { path: `src/f${i}.ts`, mustFix: YES }),
    )
    const { body } = await commentOf(many)
    assert.match(body, /Fix before merging \(23\)/)
    assert.match(body, /\n- and 3 more\n/)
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

describe('the list under each mode', () => {
  const ANSWERED_NO = [
    of('F4', 'A name that hides', { line: 11, mustFix: NO }),
    of('F5', 'A comment that lies', { line: 40, mustFix: NO }),
  ]
  const strict = { approvalMode: 'strict', approve: true, approvalSwitch: true } as const

  it('names every finding under strict, and says nothing can follow', async () => {
    const { body, comments } = await commentOf(ANSWERED_NO, strict)
    assert.match(body, /\*\*Fix before merging \(2\)\*\*/)
    assert.match(body, /A name that hides\. PRowlet approves nothing above a nit here\./)
    assert.doesNotMatch(body, /can follow later/i)
    assert.ok(comments.every((c) => c.body.startsWith('**minor, fix before merging: ')))
  })

  it('says strict’s sentence for a minor nobody answered for', async () => {
    const { body } = await commentOf([of('F3', 'Nobody answered this', { line: 30 })], strict)
    assert.match(body, /Nobody answered this\. PRowlet approves nothing above a nit here\./)
    assert.doesNotMatch(body, /did not settle/)
  })

  it('keeps both lists under lenient, where minors never hold', async () => {
    const { body } = await commentOf(MIXED, {
      approvalMode: 'lenient',
      approve: true,
      approvalSwitch: true,
    })
    assert.match(body, /Fix before merging \(3\)/)
    assert.match(body, /Can follow later \(2\)/)
  })

  it('marks every standing finding in the views under strict, and says none can follow', () => {
    const { panel } = outcomeOf({ kept: ANSWERED_NO })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    const views = holdingFindingsOf({ ...record, createdAt: 1 }, { approvalMode: 'strict' }, [])
    assert.deepEqual(
      views.map((v) => [v.fixFirst, v.canFollow]),
      [
        [{ why: '' }, undefined],
        [{ why: '' }, undefined],
      ],
    )
  })

  it('says which of them hold under each mode', () => {
    const { panel } = outcomeOf({ kept: MIXED })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    const holding = (approvalMode: string): string[] =>
      holdingFindingsOf({ ...record, createdAt: 1 }, { approvalMode }, [])
        .filter((v) => v.canFollow !== true && v.holdsNothing !== true)
        .map((v) => v.title)
        .sort()
    assert.equal(holding('strict').length, 5)
    assert.equal(holding('balanced').length, 3)
    assert.deepEqual(holding('lenient'), ['Pager drops the last page'])
  })
})

describe('a finding that holds nothing although it is not answered "it can follow"', () => {
  const viewsOf = (kept: Finding[], approvalMode: string, linked = false) => {
    const { panel } = outcomeOf({ kept })
    const second = panel.blocking[1]
    if (linked && second !== undefined) second.sameAs = 'F1'
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    return holdingFindingsOf({ ...record, createdAt: 1 }, { approvalMode }, [], true)
  }
  const said = (kept: Finding[], mode: string, linked = false) =>
    viewsOf(kept, mode, linked).map((v) => [
      v.fixFirst === null ? null : v.fixFirst.why,
      v.canFollow === true,
      v.holdsNothing === true,
    ])
  const pair = (a: MustFix | undefined, b: MustFix | undefined, severity = 'minor') => [
    of('F1', 'One', { line: 11, ...(a === undefined ? {} : { mustFix: a }) }),
    of('F2', 'Two', {
      line: 12,
      path: 'src/b.ts',
      severity: severity as Finding['severity'],
      ...(b === undefined ? {} : { mustFix: b }),
    }),
  ]

  it('says one thing only under lenient, for a "yes" or no answer', () => {
    assert.deepEqual(said(pair(YES, undefined), 'lenient'), [
      [null, false, true],
      [null, false, true],
    ])
    assert.deepEqual(said([of('F1', 'One', { mustFix: NO })], 'lenient'), [[null, true, false]])
  })

  it('lets one of a group follow only when all of it can', () => {
    assert.deepEqual(said(pair(NO, YES), 'balanced', true), [
      [YES.why, false, false],
      [YES.why, false, false],
    ])
    assert.deepEqual(said(pair(NO, NO), 'balanced', true), [
      [null, true, false],
      [null, true, false],
    ])
    assert.deepEqual(said(pair(NO, YES), 'lenient', true), [
      [null, false, true],
      [null, false, true],
    ])
    const major = said(pair(NO, undefined, 'major'), 'balanced', true)
    assert.ok(major.every(([why, follows]) => why === '' && follows === false))
  })
})

describe('a request for changes', () => {
  it('says what it rests on first, then what else to fix, and names nothing twice', async () => {
    const t = build({
      publish: 'post',
      requestChanges: true,
      requestRow: null,
      outcome: outcomeOf({
        kept: [of('F0', 'Every order is lost', { severity: 'blocker', line: 41 }), ...MIXED],
      }),
    })
    await t.step()
    const body = t.w.changed()[0]?.body ?? ''
    const at = (text: string): number => {
      const found = body.indexOf(text)
      assert.ok(found >= 0, `${text}\n${body}`)
      return found
    }
    assert.ok(at('**What needs a fix**') < at('**Also fix before merging (3)**'))
    assert.ok(at('**Also fix before merging (3)**') < at('Can follow later (2'))
    assert.equal(body.split('Every order is lost').length - 1, 1, body)
    assert.doesNotMatch(body, /\*\*Fix before merging/)
  })
})

describe('why a listed finding is there', () => {
  it('says when the security check reported a minor, and nothing for a major', async () => {
    const { body } = await commentOf([
      MIXED[0] as Finding,
      {
        ...of('S1', 'A key that is loose', { line: 12, mustFix: NO }),
        source: { pass: 'reviewer', lens: 'security' },
      },
    ])
    assert.match(body, /minor: A key that is loose\. From the security check\.\n/)
    assert.match(body, /major: Pager drops the last page\n/)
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

  it('shows the sentence without its Markdown escapes', () => {
    const why = 'Every caller of get\\_user() gets a wrong \\`id\\` when &lt;T&gt; is null.'
    const { panel } = outcomeOf({ kept: [of('F1', 'One', { mustFix: { must: true, why } })] })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    const view = findingsViewOf({ ...record, createdAt: 1, headSha: record.headSha }, {}, [])
    assert.equal(
      view?.holding[0]?.fixFirst?.why,
      'Every caller of get_user() gets a wrong `id` when <T> is null.',
    )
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
