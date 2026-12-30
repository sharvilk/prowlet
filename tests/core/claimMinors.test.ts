// A finding about the pull request's own text (from the intent lens, or tagged as an unmet claim by any pass) weighs as
// intent only at major or blocker; as a minor it is a minor like any other. Shown as a golden table of the weight, then of the decision the
// weight gives under each approval mode, and of the callers that keep the older meaning.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { kindOf } from '../../src/core/changeRequest.js'
import { isIntentFinding, isIntentOrClaimFinding } from '../../src/core/findings.js'
import type { Finding } from '../../src/core/findings.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { approvesWithMinors } from '../../src/core/publication-policy.js'
import { openApproval } from '../approvalFixtures.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
import { HEAD, outcomeOf } from '../publishStepRig.js'

type Severity = 'minor' | 'major' | 'blocker'

const on = (f: Finding, lens: 'intent' | 'trace' | 'correctness' | 'security') => ({
  ...f,
  source: { pass: 'reviewer' as const, lens },
})

describe('which findings weigh as intent', () => {
  // [lens, claim, severity, weighs as intent]
  const TABLE: readonly (readonly [string, boolean, Severity, boolean])[] = [
    ['intent', false, 'minor', false],
    ['intent', false, 'major', true],
    ['intent', true, 'minor', false],
    ['intent', true, 'blocker', true],
    ['trace', false, 'minor', false],
    ['trace', false, 'major', false],
    ['trace', true, 'minor', false],
    ['trace', true, 'major', true],
    ['trace', true, 'blocker', true],
    ['correctness', true, 'minor', false],
    ['correctness', true, 'major', true],
  ]

  it('is the golden table', () => {
    for (const [lens, claim, severity, expected] of TABLE) {
      assert.equal(isIntentFinding(lens, claim, severity), expected, `${lens} ${claim} ${severity}`)
    }
  })

  it('is the same through the panel verdict: the intent count and the minor count', () => {
    for (const [lens, claim, severity, expected] of TABLE) {
      const v = panelVerdict(
        outcomeOf({
          kept: [
            on(finding('F1', { severity, claim }), lens as 'intent' | 'trace' | 'correctness'),
          ],
        }).panel,
      )
      assert.ok(v.ok, `${lens} ${claim} ${severity}`)
      assert.equal(v.verdict.blockingIntent, expected ? 1 : 0, `${lens} ${claim} ${severity}`)
      assert.equal(
        v.verdict.blockingMinors,
        !expected && severity === 'minor' ? 1 : 0,
        `${lens} ${claim} ${severity}`,
      )
    }
  })
})

describe('what the weight decides under each approval mode', () => {
  const decide = (
    lens: 'intent' | 'trace',
    claim: boolean,
    severity: Severity,
    mode: 'balanced' | 'lenient' | 'strict',
  ): boolean => {
    const v = panelVerdict(
      outcomeOf({ kept: [on(finding('F1', { severity, claim, mustFix: FOLLOWS }), lens)] }).panel,
    )
    assert.ok(v.ok)
    return approvesWithMinors(v.verdict, openApproval(HEAD, { approvalMode: mode }))
  }

  it('a minor about the text that can follow approves with comments in balanced and lenient, never in strict', () => {
    for (const [lens, claim] of [
      ['trace', true],
      ['intent', false],
      ['intent', true],
    ] as const) {
      assert.equal(decide(lens, claim, 'minor', 'balanced'), true, `${lens} ${claim}`)
      assert.equal(decide(lens, claim, 'minor', 'lenient'), true, `${lens} ${claim}`)
      assert.equal(decide(lens, claim, 'minor', 'strict'), false, `${lens} ${claim}`)
    }
  })

  it('a major or a blocker about the text never approves, whatever its answer', () => {
    for (const mode of ['balanced', 'lenient', 'strict'] as const) {
      for (const severity of ['major', 'blocker'] as const) {
        assert.equal(decide('trace', true, severity, mode), false, `${severity} ${mode}`)
        assert.equal(decide('intent', false, severity, mode), false, `intent ${severity} ${mode}`)
      }
    }
  })

  it('claim-tagged minors nobody answered for hold a balanced approval, however many, like any others', () => {
    const kept = [1, 2, 3, 4, 5, 6].map((n) =>
      on(finding(`F${n}`, { severity: 'minor', claim: true, line: 10 + n }), 'trace'),
    )
    const v = panelVerdict(outcomeOf({ kept }).panel)
    assert.ok(v.ok)
    assert.equal(v.verdict.blockingMinors, 6)
    assert.equal(approvesWithMinors(v.verdict, null), false)
    assert.equal(
      approvesWithMinors(v.verdict, openApproval(HEAD, { approvalMode: 'lenient' })),
      true,
    )
  })

  it('a claim-tagged security major stays security; as a minor it is a minor like any other', () => {
    const weigh = (severity: Severity) => {
      const v = panelVerdict(
        outcomeOf({
          kept: [
            on(
              finding('F1', { severity, claim: true, category: 'security', mustFix: FOLLOWS }),
              'trace',
            ),
          ],
        }).panel,
      )
      assert.ok(v.ok)
      return v.verdict
    }
    assert.deepEqual([weigh('major').blockingSecurity, weigh('major').blockingIntent], [1, 0])
    assert.equal(approvesWithMinors(weigh('major'), null), false)
    assert.deepEqual([weigh('minor').blockingSecurity, weigh('minor').blockingMinors], [0, 1])
    assert.equal(approvesWithMinors(weigh('minor'), null), true)
  })
})

describe('the callers that keep the older meaning', () => {
  it('a request for changes still reads a claim-tagged minor as an intent finding', () => {
    assert.equal(isIntentOrClaimFinding('trace', true), true)
    assert.equal(kindOf({ category: 'correctness', lens: 'trace', claim: true }), 'intent')
    assert.equal(kindOf({ category: 'correctness', lens: 'trace', claim: false }), 'other')
    assert.equal(kindOf({ category: 'correctness', lens: 'intent', claim: false }), 'intent')
  })

  it('a claim-tagged minor question is a plain minor question too', () => {
    const panel = outcomeOf({
      unexamined: [finding('Q1', { severity: 'minor', claim: true })],
    }).panel
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.equal(v.verdict.questions, 1)
    assert.equal(v.verdict.questionMinors, 1)
    assert.equal(approvesWithMinors(v.verdict, null), false, 'nobody answered that it can follow')
  })
})
