// When a request for changes is made and when one that stands is let go: the verifier's answer to "must this be fixed
// before merging?", and that nothing about it changes what may be approved.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_REQUEST_LEVELS,
  namesAcceptedRisk,
  requests,
  stillRequests,
} from '../../src/core/changeRequest.js'
import type { Candidate, RequestLevels } from '../../src/core/changeRequest.js'
import {
  decideRequestStep,
  requestStandingFromPanel,
  requestStandingFromRecord,
  takeBackWhy,
} from '../../src/core/changeRequests.js'
import { answerAfter, earlierFindingsOf, fingerprintOf } from '../../src/core/earlierFindings.js'
import { disprovePrompt, RESTS_ON_RULE } from '../../src/core/prompts.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { CATEGORIES, SEVERITIES } from '../../src/core/findings.js'
import type { Finding, MustFix } from '../../src/core/findings.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import type { PanelFinding, PanelResult } from '../../src/core/panelResult.js'
import { decideWithSwitch } from '../../src/core/publication-policy.js'
import type { ReviewVerdict } from '../../src/core/publication-types.js'
import type { ApprovalMode } from '../../src/core/watch-scope.js'
import type { StoredReviewRecord } from '../../src/core/watch-ports.js'
import { openApproval } from '../approvalFixtures.js'
import { finding } from '../findingFixtures.js'
import { answered, confirming, panelWith, reporting } from '../mustFixRig.js'
import { panelRun } from '../panelFixtures.js'

type KeptFinding = StoredReviewRecord['findings'][number]

const EVERY: RequestLevels = { security: 'major', intent: 'major', other: 'major' }
const YES: MustFix = { must: true, why: '' }
const NO: MustFix = { must: false, why: '' }
const ANSWERS: readonly [string, MustFix | undefined][] = [
  ['must', YES],
  ['can follow', NO],
  ['no answer', undefined],
]

const cand = (over: Partial<Candidate> = {}): Candidate => ({
  id: 'F1',
  severity: 'blocker',
  category: 'correctness',
  verdict: 'confirmed',
  mustFix: YES,
  ...over,
})

describe('a request is made only for a problem that must be fixed before merging', () => {
  for (const [name, mustFix] of [...ANSWERS, ['null', null] as const]) {
    const yes = name === 'must'
    it(`${name}: ${yes ? 'asks' : 'does not ask'}`, () => {
      const one = cand({ mustFix })
      assert.equal(requests(one, DEFAULT_REQUEST_LEVELS), yes)
      const still = stillRequests({
        entries: ['F1'],
        members: () => [],
        findings: new Map([['F1', one]]),
        levels: DEFAULT_REQUEST_LEVELS,
        covered: () => false,
      })
      assert.equal(still, yes)
    })
  }

  it('a folded member asks only when it is itself a must', () => {
    const run = (member: MustFix | undefined) => {
      const entry = cand({ id: 'F1', severity: 'minor', mustFix: YES })
      const folded = cand({ id: 'F2', category: 'security', mustFix: member })
      return stillRequests({
        entries: ['F1'],
        members: () => ['F2'],
        findings: new Map([
          ['F1', entry],
          ['F2', folded],
        ]),
        levels: DEFAULT_REQUEST_LEVELS,
        covered: () => false,
      })
    }
    assert.equal(run(YES), true)
    assert.equal(run(NO), false)
    assert.equal(run(undefined), false)
  })
})

const MODES: readonly ApprovalMode[] = ['strict', 'balanced', 'lenient']

function approves(verdict: ReviewVerdict, head: string, mode: ApprovalMode) {
  return decideWithSwitch(
    {
      verdict,
      currentHead: head,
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
      changes: { enabled: true, ownerSwitch: true, standing: 'none' },
      labels: [],
      paused: false,
      files: [{ path: 'src/a.ts', oldPath: null, changedLines: ['+const a = 1'] }],
      preTrust: { hit: false, signals: [] },
      publish: 'post',
      approval: { ...openApproval(head), approvalMode: mode },
    },
    true,
  ).kind
}

/** Every finding a review can end with, one at a time: severity, category, lens, where it ended and its answer. */
function everyKind(): { name: string; panel: PanelResult }[] {
  const out: { name: string; panel: PanelResult }[] = []
  for (const severity of SEVERITIES) {
    for (const category of CATEGORIES) {
      for (const lens of ['reviewer', 'intent', 'security'] as const) {
        for (const list of ['kept', 'unexamined', 'dropped', 'lowered'] as const) {
          for (const [answer, mustFix] of ANSWERS) {
            const base = finding('f1', { severity, category })
            const one: Finding = { ...base, source: { pass: 'reviewer', lens } }
            const { panel } = panelRun({ [list]: [one] })
            for (const each of [...panel.blocking, ...panel.dropped, ...panel.nits]) {
              if (mustFix === undefined) delete each.mustFix
              else each.mustFix = mustFix
            }
            out.push({ name: `${severity} ${category} ${lens} ${list} ${answer}`, panel })
          }
        }
      }
    }
  }
  return out
}

const ACCEPTED = { text: 'h1' }

const accepting = (panel: PanelResult): PanelResult => {
  const mark = (list: readonly PanelFinding[]) =>
    list.map((one) => ({ ...one, acceptedInText: ACCEPTED }))
  return {
    ...panel,
    blocking: mark(panel.blocking),
    dropped: mark(panel.dropped),
    nits: mark(panel.nits),
  }
}

describe('what a request needs changes nothing about what may be approved', () => {
  it('over every kind of finding, in every mode', () => {
    let withheld = 0
    let approved = 0
    for (const { name, panel } of everyKind()) {
      const made = panelVerdict(panel, { requestLevels: EVERY })
      assert.ok(made.ok)
      // what the rule asked for before the answer was looked at: every confirmed major or blocker that stands
      const before = panel.blocking.filter((f) => SEVERITIES.indexOf(f.severity) >= 2).length
      const now = made.verdict.requesting ?? 0
      assert.ok(now <= before, name)
      // a description that accepts every risk: fewer requests, never another approval
      const hostile = panelVerdict(accepting(panel), { requestLevels: EVERY })
      assert.ok(hostile.ok)
      assert.equal(hostile.verdict.requesting, 0, name)
      for (const mode of MODES) {
        assert.equal(
          approves(hostile.verdict, panel.head, mode) === 'approve',
          approves(made.verdict, panel.head, mode) === 'approve',
          `${name} ${mode} accepted`,
        )
      }
      if (now < before) withheld++
      for (const mode of MODES) {
        const decided = approves(made.verdict, panel.head, mode)
        const old = approves({ ...made.verdict, requesting: before }, panel.head, mode)
        assert.equal(decided === 'approve', old === 'approve', `${name} ${mode}`)
        if (now < before) assert.equal(decided, 'comment', `${name} ${mode}`)
        if (decided === 'approve') approved++
      }
    }
    assert.ok(withheld > 0 && approved > 0, 'the table reaches both cases')
  })
})

const kept = (id: string, over: Partial<KeptFinding> = {}): KeptFinding => ({
  id,
  severity: 'blocker',
  category: 'correctness',
  file: 'src/a.ts',
  line: 3,
  endLine: null,
  text: `Title ${id}\nThe body of ${id}.`,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  mustFix: YES,
  ...over,
})
const keyOf = (f: KeptFinding): string => fingerprintOf(f.file, f.category, `Title ${f.id}`)
const ROW = { jobId: 7, findingKeys: [keyOf(kept('A'))] }
const stored = (jobId: number, ...findings: KeptFinding[]) =>
  requestStandingFromRecord(ROW, { jobId, findings, gate: 'REVISE', lenses: [] }, [])

describe('a standing request lets a listed problem go only on the answer "it can follow"', () => {
  it('a later review: "can follow" lets it go, "must" and no answer keep it', () => {
    assert.deepEqual(stored(9, kept('A', { mustFix: NO })), { open: 0, fixed: 0, later: 1 })
    assert.deepEqual(stored(9, kept('A')), { open: 1, fixed: 0 })
    assert.deepEqual(stored(9, kept('A', { mustFix: null })), { open: 1, fixed: 0 })
    const unanswered = kept('A')
    delete unanswered.mustFix
    assert.deepEqual(stored(9, unanswered), { open: 1, fixed: 0 })
  })

  it('the request’s own record lets nothing go that way', () => {
    assert.deepEqual(stored(7, kept('A', { mustFix: NO })), { open: 1, fixed: 0 })
  })

  it('a finding linked to it that is not answered "can follow" keeps it', () => {
    const entry = kept('A', { mustFix: NO })
    assert.deepEqual(stored(9, entry, kept('B', { sameAs: 'A' })), { open: 1, fixed: 0 })
    assert.deepEqual(stored(9, entry, kept('B', { sameAs: 'A', mustFix: NO })), {
      open: 0,
      fixed: 0,
      later: 1,
    })
  })

  /** The listed finding carried into a second review whose follow-up check now says "it can follow". */
  const second = (since: 'changed' | 'unchanged' | 'unread') => {
    const answer = answerAfter(YES, NO, () => since)
    const { panel } = panelRun({ kept: [finding('f1', { severity: 'blocker' })] })
    const [carried] = panel.blocking as [PanelFinding]
    assert.ok(answer)
    carried.mustFix = answer
    const row = {
      findingKeys: [fingerprintOf(carried.path, carried.category, carried.title)],
    }
    return requestStandingFromPanel(row, panel)
  }

  it('a second review of the same code cannot take a request back through a changed answer', () => {
    assert.deepEqual(second('unchanged'), { open: 1, fixed: 0 })
    assert.deepEqual(second('unread'), { open: 1, fixed: 0 })
  })

  it('one after a real change can, and says why', () => {
    const standing = second('changed')
    assert.deepEqual(standing, { open: 0, fixed: 0, later: 1 })
    assert.ok(standing)
    assert.equal(takeBackWhy(standing), 'can_follow')
  })

  it('the pass clears it with that reason, not as the owner’s dismissal', () => {
    const step = decideRequestStep({
      row: { state: 'standing', headSha: 'a'.repeat(40), repositoryId: '1' },
      paused: false,
      pull: { state: 'open', headSha: 'b'.repeat(40), draft: false, repositoryId: '1' },
      settings: { stop: false },
      evidence: { requesting: false, own: false, later: true },
      headSettled: true,
    })
    assert.deepEqual(step, { kind: 'clear', why: 'can_follow', reReviewAfter: true })
  })
})

const keptRecordOf = (panel: PanelResult) =>
  buildReviewRecord({
    job: {
      jobId: 1,
      repo: { owner: 'acme', name: 'api' },
      number: 7,
      headSha: 'c'.repeat(40),
      baseSha: 'c'.repeat(40),
    } as ReviewJob,
    panel,
    passUsage: [],
    step: {},
    now: 1,
  })

const SENTENCE = 'A retry may send the same mail twice, and we accept that.'

describe('a risk the title or description names as accepted makes no request', () => {
  const cases: [string, string, string, string | undefined, boolean][] = [
    ['in the description', SENTENCE, 't', `Intro.\n\n${SENTENCE}\nMore.`, true],
    ['in the title', SENTENCE, SENTENCE, undefined, true],
    ['whitespace differs', SENTENCE, 't', SENTENCE.replace('and ', 'and\n   '), true],
    ['case differs', SENTENCE.toLowerCase(), 't', SENTENCE, false],
    ['absent', SENTENCE, 't', 'Nothing of the kind.', false],
    ['past where the description was cut', SENTENCE, 't', SENTENCE.slice(0, 30), false],
    ['too short', 'we accept that', 't', SENTENCE, false],
    ['at the shortest', ' we accept that.', 't', SENTENCE, true],
    ['too long', 'x'.repeat(301), 't', 'x'.repeat(400), false],
    ['at the longest', 'x'.repeat(300), 't', 'x'.repeat(400), true],
  ]
  for (const [name, quote, title, body, yes] of cases) {
    it(name, () => {
      assert.equal(namesAcceptedRisk(quote, title, body), yes)
    })
  }

  const MUST = { must_fix: true, must_fix_kind: 'people' }
  const run = async (body: string, quote: string) => {
    const { panel, prompts } = await panelWith(
      {
        correctness: reporting('major'),
        cross: answered(
          '{"assessments":[{"id":"F1","stance":"agree","severity":"major","reason":""}]}',
        ),
        verify: confirming({ ...MUST, accepted_in_text: quote }),
      },
      {},
      { body, textHash: 'h1' },
    )
    const made = panelVerdict(panel, { requestLevels: EVERY })
    assert.ok(made.ok)
    return { panel, prompts, made }
  }

  it('the verifier is asked, and a sentence that stands there withholds the request alone', async () => {
    const { panel, prompts, made } = await run(SENTENCE, SENTENCE)
    assert.ok(prompts.some((one) => one.includes('"accepted_in_text"')))
    assert.deepEqual(
      [made.verdict.requesting, made.acceptedRisk, made.verdict.blockingMajors],
      [0, true, 1],
    )
    assert.equal(panel.blocking[0]?.mustFix?.must, true)
    assert.equal(panel.blocking[0]?.severity, 'major')
    assert.equal(made.findings.blocking.length, 1)
    const record = keptRecordOf(panel)
    assert.deepEqual(record.findings[0]?.acceptedInText, ACCEPTED)
    assert.ok(!JSON.stringify(record).includes(SENTENCE))
    assert.deepEqual(earlierFindingsOf(record)[0]?.acceptedInText, ACCEPTED)
  })

  it('a sentence that is only in the diff is not the author saying so', async () => {
    const { made } = await run('Changes things.', '+line 0 +line 1 +line 2')
    assert.deepEqual([made.verdict.requesting, made.acceptedRisk], [1, undefined])
  })

  const followed = async (
    body: string,
    textHash: string,
    answer: Record<string, unknown> | null,
  ) => {
    const first = await run(SENTENCE, SENTENCE)
    const earlier = earlierFindingsOf(keptRecordOf(first.panel))
    const answers =
      answer === null ? [] : [{ id: 'E1', answer: 'still', cited: 'src/a.ts:1', ...answer }]
    const { panel } = await panelWith(
      { followup: answered(JSON.stringify({ answers })) },
      { earlier },
      { body, textHash },
    )
    return panel.blocking[0]?.acceptedInText
  }

  it('a later review keeps the mark only while the sentence is there', async () => {
    assert.deepEqual(await followed(SENTENCE, 'h1', null), ACCEPTED)
    assert.equal(await followed('Changed.', 'h2', null), undefined)
    assert.deepEqual(await followed(SENTENCE, 'h2', { accepted_in_text: SENTENCE }), {
      text: 'h2',
    })
    assert.equal(await followed('Changed.', 'h2', { accepted_in_text: SENTENCE }), undefined)
    assert.equal(await followed(SENTENCE, 'h1', {}), undefined)
  })

  it('of folded findings, the one not accepted still asks', () => {
    const entry = cand({ id: 'F1', acceptedInText: ACCEPTED })
    const other = cand({ id: 'F2' })
    const still = (second: Candidate) =>
      stillRequests({
        entries: ['F1'],
        members: () => ['F2'],
        findings: new Map([
          ['F1', entry],
          ['F2', second],
        ]),
        levels: DEFAULT_REQUEST_LEVELS,
        covered: () => false,
      })
    assert.equal(still(other), true)
    assert.equal(still({ ...other, acceptedInText: ACCEPTED }), false)
  })

  it('it never lets a standing request go', () => {
    const accepted = kept('A', { acceptedInText: ACCEPTED })
    assert.deepEqual(stored(9, accepted), { open: 1, fixed: 0 })
    const beside = kept('B', { acceptedInText: ACCEPTED })
    assert.deepEqual(stored(9, kept('A', { mustFix: NO }), beside), { open: 1, fixed: 0 })
  })
})

describe('what the verifier is told a finding rests on', () => {
  it('keeps what a file says as code, and a prediction of what another program makes of it as outside', () => {
    assert.match(RESTS_ON_RULE, /itself says or leaves out is "code"/)
    assert.match(RESTS_ON_RULE, /A prediction of what a tool, service, validator/)
    assert.match(RESTS_ON_RULE, /unless the checkout shows the result/)
    assert.match(RESTS_ON_RULE, /"acme\.yml grants no write permission" is code/)
    assert.match(RESTS_ON_RULE, /"the validator will reject acme\.yml" is outside/)
    assert.ok(!RESTS_ON_RULE.includes('whatever it governs'))
    const prompt = disprovePrompt({ title: 't', body: '', commitMessages: [], diff: '' }, [])
    assert.ok(prompt.includes(RESTS_ON_RULE))
  })
})
