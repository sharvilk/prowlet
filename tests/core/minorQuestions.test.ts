// A question rated minor, that is not a security finding and not about the pull request doing what it says, counts as
// one minor toward the approval mode's limit instead of stopping an approval by itself. Shown here from the panel's
// verdict, through the policy's golden table both ways, to the approval that asks it in the open part of its body.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding } from '../../src/core/findings.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { approvesWithMinors, decideWithSwitch } from '../../src/core/publication-policy.js'
import type { ApprovalInput, Decision, ReviewVerdict } from '../../src/core/publication-types.js'
import { openApproval } from '../approvalFixtures.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
import { HEAD, build, outcomeOf } from '../publishStepRig.js'
import { APPROVED_TITLE, titleLine } from '../../src/core/reviewText.js'

const question = (id: string, over: Partial<Finding> = {}): Finding =>
  finding(id, { severity: 'minor', mustFix: FOLLOWS, ...over })

describe('which questions the panel verdict counts as minor', () => {
  const minorsOf = (over: Partial<Finding>, lens?: 'security' | 'intent'): number | undefined => {
    const panel = outcomeOf({ unexamined: [question('Q1', over)] }).panel
    if (lens !== undefined) for (const f of panel.dropped) f.lens = lens
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.equal(v.verdict.questions, 1)
    return v.verdict.questionMinors
  }

  it('counts a plain minor question, and nothing else', () => {
    assert.equal(minorsOf({}), 1)
    assert.equal(minorsOf({ severity: 'major' }), 0)
    assert.equal(minorsOf({ severity: 'blocker' }), 0)
    assert.equal(minorsOf({ category: 'security' }), 1, 'the security lens did not ask it')
    assert.equal(minorsOf({ category: 'security', severity: 'major' }), 0)
    assert.equal(minorsOf({}, 'security'), 0)
    assert.equal(minorsOf({}, 'intent'), 1)
    assert.equal(minorsOf({ claim: true }), 1)
  })

  it('takes a minor question about the pull request’s text as a plain minor, and nothing more', () => {
    // [over, lens, is a plain minor question]
    const table: [Partial<Finding>, 'security' | 'intent' | undefined, boolean][] = [
      [{ claim: true }, undefined, true],
      [{}, 'intent', true],
      [{ claim: true }, 'intent', true],
      [{ claim: true, severity: 'major' }, undefined, false],
      [{ claim: true, severity: 'blocker' }, undefined, false],
      [{ severity: 'major' }, 'intent', false],
      [{ claim: true }, 'security', false],
      [{ claim: true, category: 'security' }, undefined, false],
      [{ category: 'security' }, 'intent', false],
    ]
    for (const [over, lens, plain] of table) {
      assert.equal(minorsOf(over, lens), plain ? 1 : 0, `${JSON.stringify(over)} ${lens}`)
    }
  })

  it('lets it follow only on a "no": "yes" or no answer keeps it to be fixed first', () => {
    const first = (
      over: Partial<Finding>,
    ): { list: readonly string[]; cleared: number | undefined } => {
      const v = panelVerdict(
        outcomeOf({ unexamined: [question('Q1', { claim: true, ...over })] }).panel,
      )
      assert.ok(v.ok)
      return { list: v.findings.fixFirst ?? [], cleared: v.verdict.minorsCleared }
    }
    assert.deepEqual(first({}), { list: [], cleared: 1 })
    assert.equal(first({ mustFix: { ...FOLLOWS, must: true } }).list.length, 1)
    const unanswered = panelVerdict(
      outcomeOf({ unexamined: [finding('Q1', { severity: 'minor', claim: true })] }).panel,
    )
    assert.ok(unanswered.ok)
    assert.equal(unanswered.findings.fixFirst?.length, 1)
  })

  it('counts each question on its own: two minors and a major make two', () => {
    const panel = outcomeOf({
      unexamined: [
        question('Q1'),
        question('Q2', { line: 12 }),
        question('Q3', { severity: 'major' }),
      ],
    }).panel
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual([v.verdict.questions, v.verdict.questionMinors], [3, 2])
  })

  it('counts a minor question carried from an earlier review like any other', () => {
    const panel = outcomeOf({ unexamined: [question('Q1', { severity: 'major' })] }).panel
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.equal(v.verdict.questionMinors, 0)
  })
})

describe('the policy: a minor question is one minor', () => {
  const verdictOf = (over: Partial<ReviewVerdict> = {}): ReviewVerdict => {
    const blocking = over.blocking ?? 0
    return {
      gate: blocking > 0 ? 'REVISE' : 'PASS',
      reasons: [],
      reviewedHead: HEAD,
      blocking,
      blockingMinors: blocking,
      blockingMajors: 0,
      blockingSecurity: 0,
      blockingIntent: 0,
      dropped: 0,
      refutedTrace: 0,
      questions: 0,
      nits: 0,
      earlierFixed: 0,
      earlierStill: 0,
      earlierUnsure: 0,
      lowered: 0,
      notOpened: [],
      riskFiles: [],
      lensesRan: ['correctness', 'intent'],
      redactions: 0,
      tooBig: false,
      unreadFiles: 0,
      deletionsUnsearched: false,
      // every minor can follow the merge, unless a test says otherwise
      minorsCleared: (over.blockingMinors ?? blocking) + (over.questionMinors ?? 0),
      ...over,
    }
  }
  const decide = (
    verdict: ReviewVerdict,
    approval: Partial<ApprovalInput> = {},
    publish: 'draft' | 'post' = 'post',
    on = true,
  ): Decision =>
    decideWithSwitch(
      {
        verdict,
        currentHead: HEAD,
        facts: {
          authorLogin: 'alice',
          viewerLogin: 'owner',
          authorAssociation: 'COLLABORATOR',
          fork: false,
          requestedOnlyViaTeam: false,
          teamsListable: true,
          repositoryId: '1001',
        },
        optIn: { approve: true, repositoryId: '1001' },
        labels: [],
        paused: false,
        files: [{ path: 'src/app.ts', oldPath: null, changedLines: ['+const a = 1'] }],
        preTrust: { hit: false, signals: [] },
        publish,
        approval: openApproval(HEAD, approval),
      },
      on,
    )
  const WITH_COMMENTS: Decision = { kind: 'approve', reason: 'approved_with_comments' }
  const COMMENT: Decision = { kind: 'comment', reason: 'findings' }
  const asked = (questions: number, questionMinors: number, over: Partial<ReviewVerdict> = {}) =>
    verdictOf({ questions, questionMinors, ...over })
  const STRICT: Partial<ApprovalInput> = { approvalMode: 'strict' }
  const LENIENT: Partial<ApprovalInput> = { approvalMode: 'lenient' }

  it('control: the same review with the question stopping an approval (not marked minor) is a Comment', () => {
    assert.deepEqual(decide(verdictOf({ questions: 1 })), COMMENT)
    assert.deepEqual(decide(verdictOf({ questions: 1, questionMinors: 0 })), COMMENT)
  })

  it('balanced approves a minor question alone, and asks it in an approval with comments', () => {
    assert.deepEqual(decide(asked(1, 1)), WITH_COMMENTS)
    assert.deepEqual(decide(asked(3, 3)), WITH_COMMENTS)
  })

  it('needs each one answered "it can follow", however many there are', () => {
    for (const [findings, questions, cleared, expected] of [
      [0, 6, 6, WITH_COMMENTS],
      [5, 4, 9, WITH_COMMENTS],
      [0, 1, 0, COMMENT],
      [4, 1, 4, COMMENT],
    ] as const) {
      assert.deepEqual(
        decide(asked(questions, questions, { blocking: findings, minorsCleared: cleared })),
        expected,
        `${findings} findings, ${questions} questions, ${cleared} can follow`,
      )
    }
  })

  it('strict stops on it, as it stops on any minor', () => {
    assert.deepEqual(decide(asked(1, 1), STRICT), COMMENT)
    assert.deepEqual(decide(asked(1, 1, { blocking: 1 }), STRICT), COMMENT)
    assert.deepEqual(decide(verdictOf(), STRICT), {
      kind: 'approve',
      reason: 'clean_pass_opted_in',
    })
  })

  it('lenient approves any number of them', () => {
    assert.deepEqual(decide(asked(30, 30), LENIENT), WITH_COMMENTS)
    assert.deepEqual(decide(asked(9, 9, { blocking: 9 }), LENIENT), WITH_COMMENTS)
  })

  it('a question that is not a plain minor still stops it, in every mode', () => {
    for (const mode of [{}, STRICT, LENIENT]) {
      assert.deepEqual(decide(asked(1, 0), mode), COMMENT, 'a major, security or intent question')
      assert.deepEqual(decide(asked(2, 1), mode), COMMENT, 'one minor beside one that is not')
      assert.deepEqual(decide(asked(2, 1, { blocking: 1 }), mode), COMMENT)
    }
  })

  it('every other hold still applies beside a minor question', () => {
    assert.deepEqual(
      decide(asked(1, 1, { blocking: 1, blockingMinors: 0, blockingMajors: 1 })),
      COMMENT,
    )
    assert.deepEqual(
      decide(asked(1, 1, { blocking: 1, blockingMinors: 0, blockingSecurity: 1 })),
      COMMENT,
    )
    assert.deepEqual(
      decide(asked(1, 1, { blocking: 1, blockingMinors: 0, blockingIntent: 1 })),
      COMMENT,
    )
    assert.deepEqual(decide(asked(1, 1, { dropped: 1 })), COMMENT)
    assert.deepEqual(decide(asked(1, 1, { lowered: 1, nits: 1 })), WITH_COMMENTS)
    assert.deepEqual(
      decide(asked(1, 1, { lowered: 1, nits: 1 }), { loweredHoldsApproval: true }),
      COMMENT,
    )
    // A note that set a finding aside, or a gate, leaves a PASS with a question the Comment it always was.
    assert.deepEqual(decide(asked(1, 1, { heldByNote: 1 })), COMMENT)
  })

  it('a gate that refuses the approval leaves the PASS with its question posted exactly as before, with no reason added; a repository that does not post keeps the draft', () => {
    assert.deepEqual(decide(asked(1, 1), {}, 'post', false), COMMENT)
    assert.deepEqual(decide(asked(1, 1), { ownerSwitch: false }), COMMENT)
    assert.deepEqual(decide(asked(1, 1), {}, 'draft'), {
      kind: 'draft',
      reason: 'dropped_findings',
    })
  })

  it('a verdict that names more minor questions than questions is malformed', () => {
    for (const bad of [asked(1, 2), asked(0, 1), asked(1, -1), asked(1, 1.5)]) {
      assert.equal(decide(bad).kind, 'needs-you')
    }
  })

  it('approvesWithMinors says the same on its own', () => {
    const balanced = null
    assert.equal(approvesWithMinors(asked(1, 1), balanced), true)
    assert.equal(approvesWithMinors(asked(1, 0), balanced), false)
    assert.equal(approvesWithMinors(verdictOf(), balanced), false, 'a PASS with nothing to carry')
    assert.equal(approvesWithMinors(verdictOf({ nits: 2 }), balanced), false)
    assert.equal(approvesWithMinors(asked(1, 1), openApproval(HEAD, STRICT)), false)
  })
})

describe('the approval that asks a minor question', () => {
  it('is one approval whose open body counts and lists the question, and the owner is told', async () => {
    const t = build({
      publish: 'post',
      approve: true,
      outcome: outcomeOf({ unexamined: [question('Q1', { title: 'is this lock needed' })] }),
    })
    t.w.approveWith(() => ({ ok: true, reviewId: 77 }))
    const step = await t.step()

    assert.equal(t.w.approved().length, 1, 'approved, not a Comment')
    assert.deepEqual([t.w.created(), t.w.commented()], [[], []])
    const body = t.w.approved()[0]?.body ?? ''
    assert.ok(body.startsWith(`${titleLine(APPROVED_TITLE)}\n`), body)
    assert.match(body, /\*\*❓ A question\*\*/)
    assert.equal(body.split('is this lock needed').length, 2, 'the question, listed once')
    assert.equal(step.notification?.summary, 'Approved with 1 question (balanced mode).')
  })

  it('says so for findings and questions together', async () => {
    const t = build({
      publish: 'post',
      approve: true,
      outcome: outcomeOf({
        kept: [question('m1', { line: 12 })],
        unexamined: [question('Q1', { line: 11 })],
      }),
    })
    t.w.approveWith(() => ({ ok: true, reviewId: 78 }))
    const step = await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.equal(
      step.notification?.summary,
      'Approved with 1 minor finding and 1 question (balanced mode).',
    )
  })

  it('is a Comment when the question is a major', async () => {
    const t = build({
      publish: 'post',
      approve: true,
      outcome: outcomeOf({ unexamined: [question('Q1', { severity: 'major' })] }),
    })
    await t.step()
    assert.equal(t.w.approved().length, 0)
    assert.equal(t.w.commented().length, 1)
  })

  it('is a Comment in strict mode', async () => {
    const t = build({
      publish: 'post',
      approve: true,
      approvalMode: 'strict',
      outcome: outcomeOf({ unexamined: [question('Q1')] }),
    })
    await t.step()
    assert.equal(t.w.approved().length, 0)
    assert.equal(t.w.commented().length, 1)
  })
})
