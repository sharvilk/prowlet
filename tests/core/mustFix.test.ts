// "Must this be fixed before merging?": what the refuter is asked, what is read from its answer, and what the panel and
// the review record keep of it. No answer is never "it can follow".

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding, MustFix } from '../../src/core/findings.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { approvesWithMinors, decideWithSwitch } from '../../src/core/publication-policy.js'
import type { ReviewVerdict } from '../../src/core/publication-types.js'
import {
  askedOf,
  carriedFinding,
  earlierFindingsOf,
  forFollowup,
} from '../../src/core/earlierFindings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { parseVerdicts } from '../../src/core/passOutput.js'
import {
  MUST_FIX_LIMIT,
  MUST_FIX_QUESTION,
  disprovePrompt,
  followupPrompt,
} from '../../src/core/prompts.js'
import { BIG_OPTIONS, WIDE, review } from '../bigRig.js'
import type { Sized } from '../bigRig.js'
import { openApproval } from '../approvalFixtures.js'
import { finding } from '../findingFixtures.js'
import { AGREED, answered, confirming, panelWith, reporting } from '../mustFixRig.js'
import { HEAD, JOB, outcomeOf } from '../publishStepRig.js'

const times = (text: string, part: string): number => text.split(part).length - 1

describe('the question put to the refuter', () => {
  const prompt = disprovePrompt({ title: 't', body: '', commitMessages: [], diff: '' }, [
    finding('F1'),
  ])

  it('is there once, before the verdict instructions, and the answer format carries it', () => {
    assert.equal(times(prompt, MUST_FIX_QUESTION), 1)
    assert.ok(
      prompt.indexOf(MUST_FIX_QUESTION) < prompt.indexOf('For each finding give a verdict.'),
    )
    assert.match(prompt, /"must_fix":false,"must_fix_kind":"none","must_fix_why":"one sentence"/)
    assert.match(prompt, /or answer "unsure" also decide "must_fix"/)
  })
})

describe('reading the answer', () => {
  const read = (more: Record<string, unknown>, verdict = 'confirmed') => {
    const parsed = parseVerdicts(
      JSON.stringify({
        verdicts: [{ id: 'F1', verdict, rests_on: 'code', reason: 'src/a.ts:1', ...more }],
      }),
      [finding('F1')],
    )
    assert.ok(parsed.ok, JSON.stringify(parsed))
    return parsed.value.verdicts[0]?.mustFix
  }

  it('takes a boolean and its sentence, whatever else the answer holds', () => {
    assert.deepEqual(read({ must_fix: true, must_fix_why: 'Old links stay valid.', extra: 1 }), {
      must: true,
      why: 'Old links stay valid.',
    })
    assert.deepEqual(read({ must_fix: false }), { must: false, why: '' })
    assert.equal(read({ must_fix: false }, 'unsure')?.must, false)
  })

  it('is no answer when must_fix is missing, not a boolean, or on a refutation', () => {
    for (const value of [undefined, 'false', 'no', 0, null, {}]) {
      assert.equal(read({ must_fix: value, must_fix_why: 'x' }), undefined, String(value))
    }
    assert.equal(read({ must_fix: false }, 'refuted'), undefined)
  })

  it('drops an odd sentence and keeps the review', () => {
    assert.deepEqual(read({ must_fix: true, must_fix_why: 'x'.repeat(MUST_FIX_LIMIT + 1) }), {
      must: true,
      why: '',
    })
    assert.equal(read({ must_fix: true, must_fix_why: 7 })?.why, '')
  })

  it('cleans the sentence: no markup, secret or home path gets through', () => {
    const why =
      read({
        must_fix: true,
        must_fix_why: `<img src=x>\nsee /Users/someone/notes and ghp_${'a'.repeat(36)}`,
      })?.why ?? ''
    assert.doesNotMatch(why, /<img|\n|someone|ghp_aaaa/)
  })
})

describe('what the panel keeps', () => {
  const run = async (verify: string, severity = 'minor') => {
    const { panel } = await panelWith({ correctness: reporting(severity), cross: AGREED, verify })
    return panel
  }

  it('keeps the answer on the finding it was given for, and in the record', async () => {
    const panel = await run(confirming({ must_fix: false, must_fix_why: 'It can follow.' }))
    assert.deepEqual(panel.blocking[0]?.mustFix, { must: false, why: 'It can follow.' })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    assert.deepEqual(record.findings[0]?.mustFix, { must: false, why: 'It can follow.' })
  })

  it('records a finding above a nit with no answer as not answered', async () => {
    const panel = await run(confirming({}))
    assert.equal(panel.blocking[0]?.mustFix, undefined)
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    assert.equal(record.findings[0]?.mustFix, null)
  })

  it('takes no "it can follow" from a pass that did not open the file', async () => {
    const panel = await run(confirming({ must_fix: false }, false))
    assert.equal(panel.blocking[0]?.mustFix, undefined)
  })

  it('takes "fix it first" whether or not the file was opened', async () => {
    const panel = await run(confirming({ must_fix: true }, false))
    assert.equal(panel.blocking[0]?.mustFix?.must, true)
  })

  it('takes no answer from a finder, and none past the number the refuter is given', async () => {
    const { panel } = await panelWith(
      { correctness: reporting('minor'), cross: AGREED, verify: confirming({ must_fix: false }) },
      { maxVerifiedFindings: 0 },
    )
    assert.equal(panel.blocking[0]?.mustFix, undefined)
  })
})

const YES: MustFix = { must: true, why: 'Old links stay valid for anyone with an old message.' }
const NO: MustFix = { must: false, why: 'A retry undoes it.' }
const ANSWERS = [
  ['yes', YES],
  ['no', NO],
  ['missing', undefined],
] as const
const MODES = ['strict', 'balanced', 'lenient'] as const
type Mode = (typeof MODES)[number]

const answeredAs = (answer: MustFix | undefined, over: Partial<Finding> = {}): Finding =>
  finding('F1', {
    severity: 'minor',
    ...over,
    ...(answer === undefined ? {} : { mustFix: answer }),
  })

const lensed = (f: Finding, lens: string): Finding => ({
  ...f,
  source: { pass: 'reviewer', lens },
})

const verdictFrom = (spec: Parameters<typeof outcomeOf>[0]): ReviewVerdict => {
  const { panel } = outcomeOf(spec)
  for (const one of panel.dropped) {
    const lens = one.source.lens
    if (lens === 'security' || lens === 'intent') one.lens = lens
  }
  const v = panelVerdict(panel)
  assert.ok(v.ok)
  return v.verdict
}

const approves = (verdict: ReviewVerdict, mode: Mode): boolean =>
  approvesWithMinors(verdict, openApproval(HEAD, { approvalMode: mode }))

const KINDS: Record<string, (answer: MustFix | undefined) => Finding> = {
  minor: (a) => answeredAs(a),
  major: (a) => answeredAs(a, { severity: 'major' }),
  blocker: (a) => answeredAs(a, { severity: 'blocker' }),
  security: (a) => lensed(answeredAs(a), 'security'),
  'intent minor': (a) => lensed(answeredAs(a), 'intent'),
  'intent major': (a) => lensed(answeredAs(a, { severity: 'major' }), 'intent'),
  'minor about security': (a) => answeredAs(a, { category: 'security' }),
}

/** The kinds a "no" lets through: as a finding, and as a question the verifier could not settle. */
const PLAIN = ['minor', 'intent minor', 'minor about security']
const PLAIN_ASKED = ['minor', 'minor about security']

describe('the golden table: a finding, its answer and the mode', () => {
  for (const [kind, of] of Object.entries(KINDS)) {
    for (const [word, answer] of ANSWERS) {
      for (const mode of MODES) {
        const passes = mode === 'lenient' || (mode === 'balanced' && word === 'no')
        const expected = PLAIN.includes(kind) && passes
        it(`${kind}, ${word}, ${mode}: ${expected ? 'may approve' : 'holds'}`, () => {
          assert.equal(approves(verdictFrom({ kept: [of(answer)] }), mode), expected)
          const asked = verdictFrom({ unexamined: [of(answer)] })
          const open = PLAIN_ASKED.includes(kind) && passes
          assert.equal(approves(asked, mode), open, 'as a question')
        })
      }
    }
  }
})

describe('the count of minors', () => {
  const many = (n: number, answer: MustFix): Finding[] =>
    Array.from({ length: n }, (_, i) =>
      finding(`F${i}`, {
        severity: 'minor',
        title: `thing ${i}`,
        path: `src/f${i}.ts`,
        mustFix: answer,
      }),
    )

  it('never decides: forty that can follow approve, one that cannot holds', () => {
    assert.equal(approves(verdictFrom({ kept: many(40, NO) }), 'balanced'), true)
    const one = [...many(3, NO), answeredAs(YES, { title: 'other', path: 'src/z.ts' })]
    assert.equal(approves(verdictFrom({ kept: one }), 'balanced'), false)
  })

  it('counts how many can follow and how many nobody answered for', () => {
    const v = verdictFrom({
      kept: [
        answeredAs(NO, { id: 'F1' }),
        answeredAs(YES, { id: 'F2', title: 'two', line: 11 }),
        answeredAs(undefined, { id: 'F3', title: 'three', line: 12 }),
      ],
      unexamined: [answeredAs(undefined, { id: 'F4', title: 'four' })],
    })
    assert.deepEqual([v.minorsCleared, v.minorsUnanswered], [1, 2])
  })

  it('a fold must be fixed first when any member must, with the sentence of the most severe', () => {
    for (const [answers, cleared, must] of [
      [[NO, NO], 1, false],
      [[NO, YES], 0, true],
      [[YES, NO], 0, true],
      [[NO, undefined], 0, undefined],
      [[undefined, YES], 0, true],
    ] as const) {
      const [a, b] = answers
      const panel = outcomeOf({
        kept: [answeredAs(a, { id: 'F1' }), answeredAs(b, { id: 'F2', title: 'two', line: 11 })],
      }).panel
      const second = panel.blocking[1]
      assert.ok(second)
      second.sameAs = 'F1'
      const v = panelVerdict(panel)
      assert.ok(v.ok)
      assert.equal(v.findings.blocking.length, 1)
      assert.equal(v.verdict.minorsCleared, cleared)
      assert.equal(v.findings.blocking[0]?.mustFix?.must, must)
      if (must === true) assert.equal(v.findings.blocking[0]?.mustFix?.why, YES.why)
    }
  })

  it('a stored verdict with no count holds, and one that counts too many is malformed', () => {
    const { minorsCleared, ...old } = verdictFrom({ kept: many(2, NO) })
    assert.equal(minorsCleared, 2)
    assert.equal(approves(old, 'balanced'), false)
    assert.equal(approves(old, 'lenient'), true)
    assert.equal(approves({ ...old, minorsCleared: 3 }, 'balanced'), false)
    assert.equal(approves({ ...old, minorsCleared: 1 }, 'balanced'), false)
  })
})

describe('over random reviews, under balanced', () => {
  let seed = 7
  const pick = <T>(list: readonly T[]): T => {
    seed = (seed * 48_271) % 2_147_483_647
    return list[seed % list.length] as T
  }

  it('an approval never stands beside a finding that holds', () => {
    let approved = 0
    for (let n = 0; n < 600; n++) {
      const kept: Finding[] = []
      const asked: Finding[] = []
      let holds = false
      for (let i = 0; i < pick([1, 2, 3, 8]); i++) {
        const kind = pick(['minor', 'minor', 'minor', 'minor', 'minor', ...Object.keys(KINDS)])
        const [word, answer] = pick([ANSWERS[1], ANSWERS[1], ANSWERS[1], ...ANSWERS])
        const of = KINDS[kind]
        assert.ok(of)
        const made = {
          ...of(answer),
          id: `F${i}`,
          title: `thing ${i}`,
          path: `src/f${i}.ts`,
        }
        const into = pick([kept, kept, asked])
        into.push(made)
        holds ||= !(into === asked ? PLAIN_ASKED : PLAIN).includes(kind) || word !== 'no'
      }
      const verdict = verdictFrom({ kept, unexamined: asked })
      const decided = decideWithSwitch(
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
          publish: 'post',
          approval: openApproval(HEAD),
        },
        true,
      )
      assert.equal(decided.kind === 'approve', !holds, JSON.stringify({ kept, asked }))
      if (decided.kind === 'approve') approved++
    }
    assert.ok(approved > 50, `${approved}`)
  })
})

describe('a finding carried from an earlier review', () => {
  const recordOf = (mustFix: MustFix | null | undefined) => {
    const panel = outcomeOf({ kept: [answeredAs(mustFix ?? undefined)] }).panel
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    if (mustFix === undefined) for (const f of record.findings) delete f.mustFix
    return { ...record, id: 1 }
  }
  const earlierOf = (mustFix: MustFix | null | undefined) =>
    askedOf(earlierFindingsOf(recordOf(mustFix), {}))
  const prompt = (mustFix: MustFix | null | undefined): string =>
    followupPrompt(
      { title: 't', body: '', commitMessages: [], diff: '' },
      forFollowup(earlierOf(mustFix)),
    )

  it('keeps the answer the record holds', () => {
    for (const answer of [YES, NO]) {
      const [earlier] = earlierOf(answer)
      assert.ok(earlier)
      assert.deepEqual(carriedFinding(earlier, false).mustFix, answer)
    }
    for (const none of [null, undefined]) {
      const [earlier] = earlierOf(none)
      assert.ok(earlier)
      assert.equal(carriedFinding(earlier, false).mustFix, undefined)
    }
  })

  it('is asked in the same words only when it has no answer', () => {
    assert.equal(times(prompt(undefined), MUST_FIX_QUESTION), 1)
    assert.equal(times(prompt(null), MUST_FIX_QUESTION), 1)
    assert.equal(times(prompt(NO), MUST_FIX_QUESTION), 0)
  })

  const settled = async (mustFix: MustFix | undefined, more: object, opens = true) => {
    const earlier = earlierFindingsOf(recordOf(mustFix), {})
    const { panel } = await panelWith(
      {
        followup: answered(
          JSON.stringify({
            answers: [{ id: 'E1', answer: 'still', cited: 'src/a.ts:1 still does', ...more }],
          }),
          opens,
        ),
      },
      { earlier },
    )
    return panel.blocking[0]?.mustFix
  }

  it('takes the follow-up answer for one that had none, and none means it holds', async () => {
    assert.equal((await settled(undefined, { must_fix: false }))?.must, false)
    assert.equal((await settled(undefined, { must_fix: true }))?.must, true)
    assert.equal(await settled(undefined, {}), undefined)
    assert.equal(await settled(undefined, { must_fix: 'no' }), undefined)
  })

  it('takes no "it can follow" from a check that did not open the file', async () => {
    assert.equal(await settled(undefined, { must_fix: false }, false), undefined)
  })

  it('does not let the follow-up check change a stored answer', async () => {
    assert.equal((await settled(YES, { must_fix: false }))?.must, true)
  })
})

describe('a big review read in parts', () => {
  it('keeps the answer each finding was given, and holds on the one with none', async () => {
    const files = ['src/a.ts', 'src/b.ts']
    const sized = files.map((path): Sized => [path, 1600, WIDE])
    const found = JSON.stringify({
      findings: files.map((path, i) => ({
        id: `f${i}`,
        severity: 'minor',
        category: 'correctness',
        path,
        line: 1,
        title: `thing in ${path}`,
        body: `It goes wrong in ${path}.`,
      })),
    })
    const { result } = await review(sized, BIG_OPTIONS, (pass, prompt) => {
      if (pass === 'correctness') return { text: found }
      if (pass === 'cross') {
        const shown = [...new Set(prompt.match(/"id": "F\d+"/g))].map((one) => one.slice(7, -1))
        return {
          text: JSON.stringify({
            assessments: shown.map((id) => ({
              id,
              stance: 'agree',
              severity: 'minor',
              reason: '',
            })),
          }),
        }
      }
      if (pass !== 'verifier') return {}
      const ids = [...new Set(prompt.match(/"id": "F\d+"/g))].map((one) => one.slice(7, -1))
      return {
        text: JSON.stringify({
          verdicts: ids.map((id, i) => ({
            id,
            verdict: 'confirmed',
            rests_on: 'code',
            reason: 'src/a.ts:1',
            ...(i === 0 ? { must_fix: false } : {}),
          })),
        }),
        reads: files,
      }
    })
    assert.ok(result.ok, JSON.stringify(result))
    assert.ok(result.panel.big !== undefined, 'read in parts')
    const v = panelVerdict(result.panel)
    assert.ok(v.ok)
    assert.equal(v.verdict.minorsCleared, 1)
    assert.ok((v.verdict.minorsUnanswered ?? 0) > 0)
    assert.equal(approves(v.verdict, 'balanced'), false)
  })
})
