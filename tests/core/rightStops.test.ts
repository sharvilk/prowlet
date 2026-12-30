// When a request for changes is made and when one that stands is let go: the verifier's answer to "must this be fixed
// before merging?", and that nothing about it changes what may be approved.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_REQUEST_LEVELS, requests, stillRequests } from '../../src/core/changeRequest.js'
import type { Candidate, RequestLevels } from '../../src/core/changeRequest.js'
import {
  decideRequestStep,
  requestStandingFromPanel,
  requestStandingFromRecord,
  takeBackWhy,
} from '../../src/core/changeRequests.js'
import { answerAfter, fingerprintOf } from '../../src/core/earlierFindings.js'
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
