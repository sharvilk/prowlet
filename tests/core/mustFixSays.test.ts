// What the author and the owner see: the list of what to fix before merging at the top of a review, the setting that
// turns it off, the owner's count of minors nobody answered for, and the findings views.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { findingsViewOf, holdingFindingsOf } from '../../src/core/findingDismissals.js'
import type { Finding, MustFix } from '../../src/core/findings.js'
import type { StateNote } from '../../src/core/prState.js'
import { asCleanedFinding } from '../../src/core/publisher.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { resolvePublishing } from '../../src/core/publishingSettings.js'
import { finding } from '../findingFixtures.js'
import { writtenReview } from '../helpers/reviewBody.js'
import { JOB, build, outcomeOf } from '../publishStepRig.js'
import { APPROVED_TITLE, titleLine } from '../../src/core/reviewText.js'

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

const FIX = '**🔴 Fix before merging**'
const LATER = '**🔴 Fix in a follow-up**'
const WAIT = '**🟡 Can wait**'
const RANKED_TO_WAIT = /Can wait|can wait/
const RANKED = /Fix before merging|Fix in a follow-up|Can wait|can wait/

/** The titles listed under a heading, in order; none when the review has no such section. */
const listed = (body: string, heading: string): string[] => {
  const start = body.indexOf(`${heading}\n`)
  if (start < 0) return []
  const rest = body.slice(start + heading.length)
  const end = rest.search(/\n(\*\*[^\n]+\*\*\n|<details>|Posted by )/)
  const items = rest.slice(0, end < 0 ? undefined : end).matchAll(/^(?:\d+\.|-) (.+?): \[/gm)
  return [...items].map((match) => match[1] ?? '')
}

/** What stands under the item of this title. */
const under = (body: string, title: string): string =>
  new RegExp(`^(?:\\d+\\.|-) ${title}: .*\n((?: +.*\n)*)`, 'm').exec(body)?.[1]?.trim() ?? ''

describe('the list at the top of a Comment', () => {
  it('names what to fix first, then counts what can follow', async () => {
    const { body, comments } = await commentOf(MIXED)
    assert.ok(body.startsWith('### 🛠️ Three fixes before this merges\n'), body)
    assert.deepEqual(listed(body, FIX), [
      'Pager drops the last page',
      'The reset link stays valid',
      'Nobody answered this',
    ])
    assert.equal(under(body, 'Pager drops the last page'), '')
    assert.match(under(body, 'The reset link stays valid'), /^Why now: Anyone with an old message/)
    assert.equal(
      under(body, 'Nobody answered this'),
      'PRowlet did not settle whether it can follow.',
    )
    assert.deepEqual(listed(body, WAIT), ['A name that hides', 'A comment that lies'])
    assert.ok(body.indexOf(FIX) < body.indexOf(WAIT))
    const inline = comments.map((c) => c.body)
    assert.ok(inline.some((b) => /^🔴 \*\*Pager[^\n]*\nThis needs a fix before merging\./.test(b)))
    assert.ok(inline.some((b) => b.startsWith('🟡 **A name that hides**\nThis can wait.')))
  })

  it('says "Fix first" on a pull request merged meanwhile, after the line that says so', async () => {
    const pull = { state: 'closed', merged: true } as const
    const { body, comments } = await commentOf(MIXED, { pull })
    assert.equal(listed(body, LATER).length, 3)
    assert.equal(listed(body, WAIT).length, 2)
    assert.doesNotMatch(body, /before merging/)
    assert.ok(body.indexOf('Merged while it was being read') < body.indexOf(LATER))
    assert.match(body, /^3 things are worth fixing in a follow-up\.$/m)
    const inline = comments.map((c) => c.body)
    assert.ok(inline.some((b) => /^🔴 \*\*Pager[^\n]*\nFix first\./.test(b)))

    const strict = await commentOf(MIXED, { pull, approve: true, approvalMode: 'strict' })
    assert.equal(listed(strict.body, LATER).length, 5)
    assert.doesNotMatch(strict.body, /approves/)
  })

  it('lists every one to fix first, and counts them in the title', async () => {
    const many = Array.from({ length: 23 }, (_, i) =>
      of(`F${i}`, `Thing ${i}`, { path: `src/f${i}.ts`, mustFix: YES }),
    )
    const { body } = await commentOf(many)
    assert.ok(body.startsWith('### 🛠️ 23 fixes before this merges\n'), body)
    assert.equal(listed(body, FIX).length, 23)
    assert.doesNotMatch(body, /and \d+ more|Can wait/)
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
    assert.deepEqual(listed(body, '**❓ To answer before merging**'), ['Is this locked'])
    assert.match(body, /^\d\. Is this locked: \[/m)
    assert.match(body, /^This one could not be settled from the code, and it decides/m)
    assert.deepEqual(listed(body, FIX), [])
    assert.doesNotMatch(body, /\*\*❓ (A question|Questions)\*\*/, 'asked once')
  })

  it('is not there when nothing holds, on an approval with comments, or with fix_first off', async () => {
    const approved = build({
      publish: 'post',
      approve: true,
      outcome: outcomeOf({ kept: [of('F1', 'One', { mustFix: NO })] }),
    })
    await approved.step()
    const body = approved.w.approved()[0]?.body ?? ''
    assert.ok(body.startsWith(`${titleLine(APPROVED_TITLE)}\n`), body)
    assert.match(body, /There is one small comment on the code, and it does not have to hold/)
    assert.doesNotMatch(body, RANKED)

    const off = await commentOf(MIXED, { fixFirst: false })
    assert.doesNotMatch(off.body, RANKED)
    assert.equal(listed(off.body, '**💬 Comments**').length, 5)
    assert.ok(off.comments.every((c) => c.body.startsWith('💬 ')))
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
    assert.deepEqual(listed(body, FIX), ['A name that hides', 'A comment that lies'])
    assert.equal(under(body, 'A name that hides'), 'PRowlet approves nothing above a nit here.')
    assert.doesNotMatch(body, RANKED_TO_WAIT)
    assert.ok(comments.every((c) => /^🔴 [^\n]*\nThis needs a fix before merging\./.test(c.body)))
  })

  it('says strict’s sentence for a minor nobody answered for', async () => {
    const { body } = await commentOf([of('F3', 'Nobody answered this', { line: 30 })], strict)
    assert.equal(under(body, 'Nobody answered this'), 'PRowlet approves nothing above a nit here.')
    assert.doesNotMatch(body, /did not settle/)
  })

  it('keeps both lists under lenient, where minors never hold', async () => {
    const { body } = await commentOf(MIXED, {
      approvalMode: 'lenient',
      approve: true,
      approvalSwitch: true,
    })
    assert.equal(listed(body, FIX).length, 3)
    assert.equal(listed(body, WAIT).length, 2)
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
    const also = '**🔴 Also fix before merging**'
    assert.ok(at(FIX) < at(also))
    assert.ok(at(also) < at(WAIT))
    assert.deepEqual(listed(body, FIX), ['Every order is lost'])
    assert.equal(listed(body, also).length, 3)
    assert.equal(listed(body, WAIT).length, 2)
    assert.equal(body.split('Every order is lost').length - 1, 1, body)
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
    assert.equal(under(body, 'A key that is loose'), 'From the security check.')
    assert.equal(under(body, 'Pager drops the last page'), '')
  })
})

describe('beside something to fix first', () => {
  const one = asCleanedFinding(of('F1', 'Pager drops the last page', { severity: 'major' }))
  assert.ok(one)
  const found = { blocking: [one], questions: [], dropped: [], nits: [] }
  const waits: StateNote = {
    text: 'Checks are still running; approval waits for them.',
    blocks: true,
    ownerSide: false,
    ownLimit: false,
    because: 'the checks are still running',
  }

  it('never speaks of an approval, and says only that the checks run when nothing is to fix', () => {
    const said = (fixFirst: string[]): string =>
      writtenReview({
        findings: { ...found, ...(fixFirst.length > 0 ? { fixFirst } : {}) },
        stateNotes: [waits],
      })
    assert.match(said([]), /^Checks are still running\.$/m)
    assert.doesNotMatch(said(['F1']), /approval|Approving/i)
  })

  it('counts what a check found once, however often it ran', () => {
    const body = writtenReview({ findings: found, lensesRan: ['correctness', 'correctness'] })
    assert.match(body, /^\*\*Checked for\*\* bugs \(1 found\)$/m)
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
