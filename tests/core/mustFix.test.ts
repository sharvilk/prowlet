// "Must this be fixed before merging?": what the refuter is asked, what is read from its answer, and what the panel and
// the review record keep of it. No answer is never "it can follow".

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding, MustFix } from '../../src/core/findings.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { approvesWithMinors, decideWithSwitch } from '../../src/core/publication-policy.js'
import type { ReviewVerdict } from '../../src/core/publication-types.js'
import {
  MAX_EARLIER_ASKED,
  askedOf,
  carriedFinding,
  earlierFindingsOf,
  forFollowup,
  joinLinkedEarlier,
} from '../../src/core/earlierFindings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { parseVerdicts } from '../../src/core/passOutput.js'
import {
  MUST_FIX_LIMIT,
  MUST_FIX_QUESTION,
  disprovePrompt,
  followupPrompt,
} from '../../src/core/prompts.js'
import { runPanel } from '../../src/core/panel.js'
import { BIG_OPTIONS, WIDE, added, bigPanel, request, review } from '../bigRig.js'
import type { Sized } from '../bigRig.js'
import { openApproval } from '../approvalFixtures.js'
import { finding } from '../findingFixtures.js'
import {
  AGREED,
  GONE,
  PATH,
  renaming,
  answered,
  confirming,
  deleting,
  panelWith,
  reporting,
} from '../mustFixRig.js'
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

  it('takes a "no" that names a harm as no answer', () => {
    for (const kind of ['data', 'people', 'exposure', 'purpose', 'breakage', ' Exposure ']) {
      assert.equal(read({ must_fix: false, must_fix_kind: kind }), undefined, kind)
      assert.equal(read({ must_fix: true, must_fix_kind: kind })?.must, true, kind)
    }
    for (const kind of [undefined, 'none', 'odd', 7, null]) {
      assert.equal(read({ must_fix: false, must_fix_kind: kind })?.must, false, String(kind))
    }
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
    const given = { must: false, why: 'It can follow.', at: { head: 'c'.repeat(40) } }
    assert.deepEqual(panel.blocking[0]?.mustFix, given)
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    assert.deepEqual(record.findings[0]?.mustFix, given)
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

  it('throws the answer away with a verdict that gives no reason', async () => {
    const panel = await run(confirming({ verdict: 'unsure', reason: '', must_fix: false }))
    assert.equal(panel.blocking[0]?.verdict, 'unverified')
    assert.equal(panel.blocking[0]?.mustFix, undefined)
  })

  it('asks again about a "no" from a pass that did not open the file', async () => {
    const { panel } = await panelWith({
      correctness: reporting('minor'),
      cross: AGREED,
      verify: [confirming({ must_fix: false }, false), confirming({ must_fix: false })],
    })
    assert.equal(panel.blocking[0]?.mustFix?.must, false)
  })

  it('lets a second try replace the first answer, with none when it gives none', async () => {
    const { panel } = await panelWith({
      correctness: reporting('minor'),
      cross: AGREED,
      verify: [
        confirming(
          { verdict: 'confirmed_with_corrections', severity: 'nit', must_fix: true },
          false,
        ),
        confirming({}),
      ],
    })
    assert.equal(panel.blocking[0]?.mustFix, undefined)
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
const PLAIN_ASKED = ['minor', 'intent minor', 'minor about security']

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

  it('puts a security-lens minor in the first list, whatever was answered', () => {
    const { panel } = outcomeOf({ kept: [lensed(answeredAs(NO), 'security')] })
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual(v.findings.fixFirst, ['F1'])
  })

  it('lists a folded question first when any member holds', () => {
    for (const lens of ['security', 'intent', 'correctness'] as const) {
      const { panel } = outcomeOf({
        unexamined: [
          answeredAs(NO, { id: 'F1', title: 'one' }),
          lensed(answeredAs(NO, { id: 'F2', title: 'two', line: 12 }), lens),
        ],
      })
      for (const one of panel.dropped) one.lens = one.source.lens as typeof one.lens
      const second = panel.dropped[1]
      assert.ok(second)
      second.sameAs = 'F1'
      const v = panelVerdict(panel)
      assert.ok(v.ok)
      assert.equal(v.findings.questions.length, 1)
      assert.deepEqual(v.findings.fixFirst, lens === 'security' ? ['F1'] : undefined, lens)
    }
  })

  it('counts of answers that make no sense approve nothing, under any mode', () => {
    const v = verdictFrom({ kept: many(2, NO) })
    for (const bad of [{ minorsCleared: 3 }, { minorsUnanswered: -1 }, { minorsUnanswered: 1 }]) {
      assert.equal(approves({ ...v, ...bad }, 'lenient'), false, JSON.stringify(bad))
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
      const carried = carriedFinding(earlier, false).mustFix
      assert.deepEqual([carried?.must, carried?.why], [answer.must, answer.why])
    }
    for (const none of [null, undefined]) {
      const [earlier] = earlierOf(none)
      assert.ok(earlier)
      assert.equal(carriedFinding(earlier, false).mustFix, undefined)
    }
  })

  it('is asked in the same words whatever answer the record holds', () => {
    for (const stored of [YES, NO, undefined, null]) {
      assert.equal(times(prompt(stored), MUST_FIX_QUESTION), 1, JSON.stringify(stored))
    }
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
})

/** Where a finding was first raised, where its answer was last given, and the commit under review. */
const RAISED = 'a'.repeat(40)
const MARK = 'b'.repeat(40)
const NOW = 'c'.repeat(40)

/** The record of a review at `MARK` that holds one finding, its answer given there. */
const marked = (stored: MustFix | undefined, over: Partial<Finding> = {}) => {
  const kept = finding('F1', {
    severity: 'minor',
    title: 'A small thing',
    body: 'It goes wrong.',
    path: PATH,
    line: 1,
    ...over,
    ...(stored === undefined ? {} : { mustFix: { ...stored, at: { head: MARK, text: 't1' } } }),
  })
  const { panel } = outcomeOf({ kept: [kept] })
  const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
  for (const one of record.findings) one.raised = { head: RAISED, text: 't1' }
  return { ...record, headSha: MARK }
}

type Later = {
  commit?: string
  textHash?: string
  /** The files that changed since `MARK`; null when git cannot say. Since the raising commit the file always did. */
  since?: string[] | null
}

const followingUp = async (
  record: ReturnType<typeof marked>,
  reply: Record<string, unknown>,
  later: Later = {},
  replies: Parameters<typeof panelWith>[0] = {},
) => {
  const since = later.since === undefined ? [PATH] : later.since
  const answer = { id: 'E1', answer: 'still', cited: 'src/a.ts:1 still does', ...reply }
  const { panel } = await panelWith(
    { followup: answered(JSON.stringify({ answers: [answer] })), ...replies },
    { earlier: earlierFindingsOf(record, {}) },
    {
      commit: later.commit ?? NOW,
      textHash: later.textHash ?? 't1',
      changedSince: async (from) => (from === RAISED ? [PATH] : since),
    },
  )
  return panel
}

const freshly = (must: boolean | undefined): Record<string, unknown> =>
  must === undefined ? {} : { must_fix: must }

describe('a stored answer and a fresh one', () => {
  const SINCE = { changed: [PATH], unchanged: ['README.md'], unread: null }
  const STORED = { yes: YES, no: NO, none: undefined }
  const FRESH = { yes: true, no: false, none: undefined }
  const Y = true
  const N = false
  const H = undefined
  /** Stored by row, fresh yes, no and none by column; `H` is no answer, which holds. */
  const TABLE = {
    changed: { yes: [Y, N, Y], no: [Y, N, H], none: [Y, N, H] },
    unchanged: { yes: [Y, Y, Y], no: [Y, N, N], none: [Y, N, H] },
    unread: { yes: [Y, Y, Y], no: [Y, N, H], none: [Y, N, H] },
  }

  for (const [since, changed] of Object.entries(SINCE)) {
    it(`merges them by the table, and the decision follows, ${since}`, async () => {
      for (const [stored, answer] of Object.entries(STORED)) {
        for (const [at, fresh] of Object.values(FRESH).entries()) {
          const panel = await followingUp(marked(answer), freshly(fresh), { since: changed })
          const must = panel.blocking[0]?.mustFix?.must
          const row = TABLE[since as keyof typeof TABLE][stored as keyof typeof STORED]
          assert.equal(must, row[at], `stored ${stored}, fresh ${at}`)
          const v = panelVerdict(panel)
          assert.ok(v.ok)
          assert.equal(approves(v.verdict, 'balanced'), must === false, `${stored} ${at}`)
        }
      }
    })
  }

  it('keeps a "yes" when the "no" comes from a check that did not open the file', async () => {
    const record = marked(YES)
    const { panel } = await panelWith(
      {
        followup: answered(
          JSON.stringify({
            answers: [{ id: 'E1', answer: 'still', cited: 'src/a.ts:1', must_fix: false }],
          }),
          false,
        ),
      },
      { earlier: earlierFindingsOf(record, {}) },
      { commit: NOW, changedSince: async () => [PATH] },
    )
    assert.equal(panel.blocking[0]?.mustFix?.must, true)
  })

  it('marks an answer where it was given, and a kept one where it was before', async () => {
    const at = async (stored: MustFix, fresh: boolean | undefined) => {
      const panel = await followingUp(marked(stored), freshly(fresh), { since: [] })
      const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 2 })
      return record.findings[0]?.mustFix?.at
    }
    assert.deepEqual(await at(YES, undefined), { head: MARK, text: 't1' })
    assert.deepEqual(await at(YES, false), { head: MARK, text: 't1' })
    assert.deepEqual(await at(NO, undefined), { head: MARK, text: 't1' })
    assert.deepEqual(await at(NO, true), { head: NOW, text: 't1' })
    assert.deepEqual(await at(NO, false), { head: NOW, text: 't1' })
  })

  it('takes a "yes" with no mark as given at its review, and a "no" with none as changed', async () => {
    const unmarked = (stored: MustFix) => {
      const record = marked(stored)
      for (const one of record.findings) delete one.mustFix?.at
      return record
    }
    const fixed = { answer: 'fixed' }
    const same = { commit: MARK, since: [] }
    assert.equal((await followingUp(unmarked(YES), fixed, same)).blocking.length, 1)
    assert.equal(
      (await followingUp(unmarked(YES), freshly(false), same)).blocking[0]?.mustFix?.must,
      true,
    )
    assert.equal((await followingUp(unmarked(NO), {}, same)).blocking[0]?.mustFix, undefined)
    const changed = { since: [PATH] }
    assert.equal((await followingUp(unmarked(YES), fixed, changed)).blocking.length, 0)
    const lifted = await followingUp(unmarked(YES), freshly(false), changed)
    assert.equal(lifted.blocking[0]?.mustFix?.must, false)
  })
})

describe('what clears or lifts a "yes" without a change of the code', () => {
  const fixed = { answer: 'fixed' }

  it('marks a "yes" of the refuter for a finding reported again where it was given', async () => {
    const replies = {
      correctness: reporting('minor'),
      cross: AGREED,
      verify: confirming({ must_fix: true }),
    }
    const panel = await followingUp(marked(YES), {}, { since: [PATH] }, replies)
    assert.equal(panel.blocking.length, 1)
    assert.equal(panel.blocking[0]?.mustFix?.must, true)
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 2 })
    assert.equal(record.findings[0]?.mustFix?.at?.head, NOW)
  })

  it('takes no "fixed" for a minor with a "yes" until something changed since it was given', async () => {
    for (const later of [
      { commit: MARK, since: [] },
      { since: ['README.md'] },
      { since: null },
      { since: [], textHash: 't2' },
    ]) {
      const panel = await followingUp(marked(YES), fixed, later)
      assert.equal(panel.blocking[0]?.mustFix?.must, true, JSON.stringify(later))
    }
    assert.equal((await followingUp(marked(YES), fixed, { since: [PATH] })).blocking.length, 0)
    assert.equal((await followingUp(marked(NO), fixed, { since: [] })).blocking.length, 0)
  })

  it('takes no fresh "no" after an unrelated commit or an edited description', async () => {
    for (const later of [
      { since: ['README.md'] },
      { since: ['README.md'], textHash: 't2' },
      { commit: MARK, since: [], textHash: 't2' },
    ]) {
      const panel = await followingUp(marked(YES), freshly(false), later)
      assert.equal(panel.blocking[0]?.mustFix?.must, true, JSON.stringify(later))
    }
  })

  it('counts an edited description for a finding about the text', async () => {
    const about = marked(YES, { claim: true })
    const panel = await followingUp(about, freshly(false), { since: [], textHash: 't2' })
    assert.equal(panel.blocking[0]?.mustFix?.must, false)
  })

  it('fills no missing answer of a finding reported again from an old "no" whose file changed', async () => {
    const replies = { correctness: reporting('minor'), cross: AGREED, verify: confirming({}) }
    for (const [since, must] of [
      [[PATH], undefined],
      [['README.md'], false],
    ] as const) {
      const panel = await followingUp(marked(NO), {}, { since: [...since] }, replies)
      assert.equal(panel.blocking.length, 1)
      assert.equal(panel.blocking[0]?.mustFix?.must, must)
    }
  })
})

describe('a "no" of the follow-up check that did not see the file', () => {
  const says = (must: boolean): string =>
    JSON.stringify({
      answers: [{ id: 'E1', answer: 'still', cited: 'src/a.ts:1', must_fix: must }],
    })
  const still = says(false)
  type Case = {
    first?: Parameters<typeof answered>
    record?: ReturnType<typeof marked>
    since?: string[]
  }
  const check = async (second: Parameters<typeof answered>, over: Case = {}) => {
    const { panel, prompts } = await panelWith(
      { followup: [answered(...(over.first ?? [still, false])), answered(...second)] },
      { earlier: earlierFindingsOf(over.record ?? marked(undefined), {}) },
      { commit: NOW, changedSince: async () => over.since ?? [PATH] },
    )
    const asked = prompts.filter((one) => one.includes('an earlier review of this pull request'))
    return { asked: asked.length, must: panel.blocking[0]?.mustFix?.must }
  }

  it('is asked for once more, and counts when the second try opened it', async () => {
    assert.deepEqual(await check([still]), { asked: 2, must: false })
    assert.deepEqual(await check([still, false]), { asked: 2, must: undefined })
    assert.deepEqual(await check([still], { record: marked(YES) }), { asked: 2, must: false })
    assert.deepEqual(await check([still], { record: marked(NO) }), { asked: 2, must: false })
  })

  it('is asked for once only when it is a "yes", or saw the file', async () => {
    assert.deepEqual(await check([still], { first: [says(true), false] }), { asked: 1, must: true })
    assert.deepEqual(await check([says(true)], { first: [still] }), { asked: 1, must: false })
  })

  it('is not asked for again where it would change nothing', async () => {
    const since: string[] = []
    assert.equal((await check([still], { record: marked(YES), since })).asked, 1)
    assert.equal((await check([still], { record: marked(NO), since })).asked, 1)
    assert.equal(
      (await check([still], { record: marked(undefined, { severity: 'major' }) })).asked,
      1,
    )
    const security = lensed(finding('F1'), 'security')
    assert.equal(
      (await check([still], { record: marked(undefined, { source: security.source }) })).asked,
      1,
    )
  })
})

describe('more earlier findings than one check is asked about', () => {
  it('asks first about those with no answer, within a severity', () => {
    const kept = Array.from({ length: MAX_EARLIER_ASKED + 10 }, (_, i) =>
      finding(`F${i + 1}`, {
        severity: i === 0 ? 'major' : 'minor',
        title: `thing ${i}`,
        line: i + 1,
        ...(i <= MAX_EARLIER_ASKED ? { mustFix: { ...NO, at: { head: MARK } } } : {}),
      }),
    )
    const { panel } = outcomeOf({ kept })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    const asked = askedOf(earlierFindingsOf(record, {}))
    assert.equal(asked.length, MAX_EARLIER_ASKED)
    assert.equal(asked[0]?.severity, 'major')
    assert.equal(asked.filter((one) => one.mustFix === undefined).length, 9)
  })

  it('counts linked findings as unanswered when one of them is', () => {
    const kept = Array.from({ length: MAX_EARLIER_ASKED + 10 }, (_, i) =>
      finding(`F${i + 1}`, {
        severity: 'minor',
        title: `thing ${i}`,
        line: i + 1,
        ...(i === MAX_EARLIER_ASKED + 9 ? {} : { mustFix: { ...NO, at: { head: MARK } } }),
      }),
    )
    const { panel } = outcomeOf({ kept })
    const [before, last] = panel.blocking.slice(-2)
    assert.ok(before && last)
    last.sameAs = before.id
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    const [first] = askedOf(joinLinkedEarlier(earlierFindingsOf(record, {}), record))
    assert.deepEqual(
      first?.parts?.map((part) => part.mustFix?.must),
      [false, undefined],
    )
  })
})

describe('the follow-up prompt', () => {
  it('shows the shape of a "still" answer with its three must_fix fields', () => {
    const last = followupPrompt({ title: 't', body: '', commitMessages: [], diff: '' }, [])
      .split('\n\n')
      .at(-1)
    const example = /\{"answers":\[.*\]\}/.exec(last ?? '')?.[0] ?? ''
    const still = (JSON.parse(example) as { answers: Record<string, unknown>[] }).answers.find(
      (one) => one.answer === 'still',
    )
    assert.deepEqual(Object.keys(still ?? {}).sort(), [
      'answer',
      'cited',
      'id',
      'must_fix',
      'must_fix_kind',
      'must_fix_why',
    ])
  })
})

describe('a finding reported again', () => {
  const again = async (stored: MustFix | undefined, fresh: boolean | undefined) => {
    const kept = finding('F1', {
      severity: 'minor',
      title: 'A small thing',
      body: 'It goes wrong.',
      path: PATH,
      line: 1,
      ...(stored === undefined ? {} : { mustFix: { ...stored, at: { head: 'c'.repeat(40) } } }),
    })
    const { panel: before } = outcomeOf({ kept: [kept] })
    const record = buildReviewRecord({ job: JOB, panel: before, passUsage: [], step: {}, now: 1 })
    const { panel } = await panelWith(
      {
        correctness: reporting('minor'),
        cross: AGREED,
        verify: confirming(fresh === undefined ? {} : { must_fix: fresh }),
        followup: answered(
          JSON.stringify({ answers: [{ id: 'E1', answer: 'still', cited: 'src/a.ts:1' }] }),
        ),
      },
      { earlier: earlierFindingsOf(record, {}) },
    )
    assert.equal(panel.blocking.length, 1)
    return panel.blocking[0]?.mustFix?.must
  }

  it('keeps any "yes", and takes the one answer there is', async () => {
    assert.equal(await again(YES, false), true)
    assert.equal(await again(YES, undefined), true)
    assert.equal(await again(NO, true), true)
    assert.equal(await again(undefined, false), false)
    assert.equal(await again(NO, undefined), false)
    assert.equal(await again(undefined, undefined), undefined)
  })
})

describe('two earlier records of one finding', () => {
  const joined = (a: MustFix | undefined, b: MustFix | undefined) => {
    const made = [a, b].map((mustFix, i) =>
      finding(`F${i + 1}`, {
        severity: 'minor',
        title: 'same',
        body: 'the same body',
        ...(mustFix === undefined ? {} : { mustFix }),
      }),
    )
    const { panel } = outcomeOf({ kept: made })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    const earlier = earlierFindingsOf(record, {})
    assert.equal(earlier.length, 1)
    return earlier[0]?.mustFix?.must
  }

  it('keeps a "yes" from either, and a "no" only from both', () => {
    assert.equal(joined(YES, NO), true)
    assert.equal(joined(NO, YES), true)
    assert.equal(joined(undefined, YES), true)
    assert.equal(joined(NO, undefined), undefined)
    assert.equal(joined(undefined, NO), undefined)
    assert.equal(joined(NO, NO), false)
  })

  it('asks about findings linked as one problem, and answers for each of them', async () => {
    const two = [
      finding('F1', {
        severity: 'minor',
        title: 'one',
        mustFix: { ...NO, at: { head: 'c'.repeat(40) } },
      }),
      finding('F2', { severity: 'minor', title: 'two', line: 12 }),
    ]
    const { panel: before } = outcomeOf({ kept: two })
    const second = before.blocking[1]
    assert.ok(second)
    second.sameAs = 'F1'
    const record = buildReviewRecord({ job: JOB, panel: before, passUsage: [], step: {}, now: 1 })
    const earlier = joinLinkedEarlier(earlierFindingsOf(record, {}), record)
    assert.equal(earlier.length, 1)
    for (const fresh of [undefined, true, false]) {
      const { panel, prompts } = await panelWith(
        {
          followup: answered(
            JSON.stringify({
              answers: [
                {
                  id: 'E1',
                  answer: 'still',
                  cited: 'src/a.ts:1',
                  ...(fresh === undefined ? {} : { must_fix: fresh }),
                },
              ],
            }),
          ),
        },
        { earlier },
      )
      const check = prompts.find((one) => one.includes('an earlier review of this pull request'))
      assert.equal(times(check ?? '', MUST_FIX_QUESTION), 1)
      assert.deepEqual(
        panel.blocking.map((one) => one.mustFix?.must),
        fresh === undefined ? [false, undefined] : [fresh, fresh],
      )
    }
  })
})

describe('a renamed file', () => {
  it('is not a deleted one: a "no" about its old name counts for nothing', async () => {
    const found = answered(
      JSON.stringify({
        findings: [
          {
            id: 'f1',
            severity: 'minor',
            category: 'correctness',
            path: GONE,
            line: null,
            title: 'A caller is left',
            body: 'It moved.',
          },
        ],
      }),
    )
    const { panel } = await panelWith(
      { correctness: found, cross: AGREED, verify: confirming({ must_fix: false }) },
      {},
      renaming(),
    )
    assert.equal(panel.blocking[0]?.path, GONE)
    assert.equal(panel.blocking[0]?.mustFix, undefined)
  })
})

describe('a file a large review deletes', () => {
  const gone = (text: string): string =>
    [
      `diff --git a/${GONE} b/${GONE}`,
      'deleted file mode 100644',
      `--- a/${GONE}`,
      '+++ /dev/null',
      '@@ -1,1700 +0,0 @@',
      ...Array.from({ length: 1700 }, (_, i) => `-${text}${i}`),
    ].join('\n')

  const answerOfGone = async (text: string) => {
    const diff = `${added(PATH, 1600, 'x')}\n${gone(text)}\n`
    const found = JSON.stringify({
      findings: [
        {
          id: 'f0',
          severity: 'minor',
          category: 'correctness',
          path: GONE,
          line: null,
          title: 'thing',
          body: 'It goes wrong.',
        },
      ],
    })
    const rig = bigPanel([PATH], (pass, prompt) => {
      const ids = [...new Set(prompt.match(/"id": "F\d+"/g))].map((one) => one.slice(7, -1))
      if (pass === 'correctness') return { text: found }
      if (pass === 'cross') {
        const assessments = ids.map((id) => ({
          id,
          stance: 'agree',
          severity: 'minor',
          reason: '',
        }))
        return { text: JSON.stringify({ assessments }) }
      }
      if (pass !== 'verifier') return {}
      const verdicts = ids.map((id) => ({
        id,
        verdict: 'confirmed',
        rests_on: 'code',
        reason: 'x',
        must_fix: false,
      }))
      return { text: JSON.stringify({ verdicts }), reads: [PATH] }
    })
    const result = await runPanel(rig.deps, request(diff, [PATH, GONE]), BIG_OPTIONS)
    assert.ok(result.ok, JSON.stringify(result))
    assert.ok(result.panel.big !== undefined, 'read in parts')
    assert.equal(result.panel.blocking[0]?.path, GONE)
    return result.panel.blocking[0]?.mustFix?.must
  }

  it('gives no answer when the diff it was shown was cut', async () => {
    assert.equal(await answerOfGone('y'), false)
    assert.equal(await answerOfGone('y'.repeat(220)), undefined)
  })
})

describe('a finding on a file the change deletes', () => {
  const found = answered(
    JSON.stringify({
      findings: [
        {
          id: 'f1',
          severity: 'minor',
          category: 'correctness',
          path: GONE,
          line: null,
          title: 'A caller is left',
          body: 'It is gone.',
        },
      ],
    }),
  )
  const refuted = async (more: Record<string, unknown>, binary = false) => {
    const { panel } = await panelWith(
      { correctness: found, cross: AGREED, verify: confirming(more) },
      {},
      deleting(binary),
    )
    assert.equal(panel.blocking[0]?.path, GONE)
    return panel.blocking[0]?.mustFix?.must
  }

  it('takes the refuter\'s "it can follow": the diff shows the whole file', async () => {
    assert.equal(await refuted({ must_fix: false }), false)
    assert.equal(await refuted({ must_fix: true }), true)
    assert.equal(await refuted({}), undefined)
  })

  it('takes none for a binary file, of which the diff shows nothing', async () => {
    assert.equal(await refuted({ must_fix: false }, true), undefined)
  })

  it('takes the follow-up check\'s "it can follow" too', async () => {
    const { panel: before } = outcomeOf({
      kept: [finding('F1', { severity: 'minor', path: GONE, title: 'A caller is left' })],
    })
    const record = buildReviewRecord({ job: JOB, panel: before, passUsage: [], step: {}, now: 1 })
    for (const [binary, expected] of [
      [false, false],
      [true, undefined],
    ] as const) {
      const { panel, prompts } = await panelWith(
        {
          followup: answered(
            JSON.stringify({
              answers: [{ id: 'E1', answer: 'still', cited: 'it is gone', must_fix: false }],
            }),
          ),
        },
        { earlier: earlierFindingsOf(record, {}) },
        deleting(binary),
      )
      assert.equal(panel.blocking[0]?.mustFix?.must, expected)
      // nothing of a deleted binary file can be opened, so asking again would not help
      const asked = prompts.filter((one) => one.includes('an earlier review of this pull request'))
      assert.equal(asked.length, 1)
    }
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
