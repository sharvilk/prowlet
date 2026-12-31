// Which findings may ask for changes: the golden table of one finding (both directions), the levels, the parity of
// the kind with the weight the approval modes give, and the lists the verdict builds it from (folded entries, the
// owner's dismissals, the notes that set a finding aside). A finding carried from an earlier review is tested in
// earlierFindings.test.ts.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_REQUEST_LEVELS,
  REQUEST_LEVEL_VALUES,
  entryAsks,
  kindOf,
  asksForChanges,
  stillRequests,
} from '../../src/core/changeRequest.js'
import type { Candidate, FindingKind, RequestLevels } from '../../src/core/changeRequest.js'
import { CATEGORIES, SEVERITIES } from '../../src/core/findings.js'
import type { Finding } from '../../src/core/findings.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import type { PanelFinding } from '../../src/core/panelResult.js'
import { finding } from '../findingFixtures.js'
import { panelRun } from '../panelFixtures.js'

const levels = (over: Partial<RequestLevels> = {}): RequestLevels => ({
  ...DEFAULT_REQUEST_LEVELS,
  ...over,
})

const cand = (over: Partial<Candidate> = {}): Candidate => ({
  id: 'F1',
  severity: 'blocker',
  category: 'correctness',
  verdict: 'confirmed',
  mustFix: { must: true },
  ...over,
})

type Row = {
  name: string
  finding: Candidate
  levels?: RequestLevels
  kind: FindingKind
  yes: boolean
}

const TABLE: Row[] = [
  {
    name: 'security by category, blocker',
    finding: cand({ category: 'security' }),
    kind: 'security',
    yes: true,
  },
  {
    name: 'security by category, major',
    finding: cand({ category: 'security', severity: 'major' }),
    kind: 'security',
    yes: true,
  },
  {
    name: 'security by the security lens, category correctness, major',
    finding: cand({ lens: 'security', severity: 'major' }),
    kind: 'security',
    yes: true,
  },
  {
    name: 'security minor',
    finding: cand({ category: 'security', severity: 'minor' }),
    kind: 'security',
    yes: false,
  },
  {
    name: 'security nit',
    finding: cand({ category: 'security', severity: 'nit' }),
    kind: 'security',
    yes: false,
  },
  {
    name: 'intent by the intent lens, blocker',
    finding: cand({ lens: 'intent' }),
    kind: 'intent',
    yes: true,
  },
  {
    name: 'intent by the claim tag, blocker',
    finding: cand({ claim: true, lens: 'correctness' }),
    kind: 'intent',
    yes: true,
  },
  {
    name: 'intent major at the default level',
    finding: cand({ lens: 'intent', severity: 'major' }),
    kind: 'intent',
    yes: false,
  },
  { name: 'other blocker', finding: cand(), kind: 'other', yes: true },
  { name: 'other major', finding: cand({ severity: 'major' }), kind: 'other', yes: false },
  {
    name: 'security AND claim: security wins',
    finding: cand({ category: 'security', claim: true, severity: 'major' }),
    kind: 'security',
    yes: true,
  },
  {
    name: 'unverified blocker',
    finding: cand({ verdict: 'unverified' }),
    kind: 'other',
    yes: false,
  },
  {
    name: 'unverified security blocker',
    finding: cand({ verdict: 'unverified', category: 'security' }),
    kind: 'security',
    yes: false,
  },
  {
    name: 'unsure blocker (a question)',
    finding: cand({ verdict: 'unsure' }),
    kind: 'other',
    yes: false,
  },
  { name: 'refuted blocker', finding: cand({ verdict: 'refuted' }), kind: 'other', yes: false },
  {
    name: 'a verdict this version does not know',
    finding: cand({ verdict: 'pending' }),
    kind: 'other',
    yes: false,
  },
  {
    name: 'a missing verdict',
    finding: cand({ verdict: '' }),
    kind: 'other',
    yes: false,
  },
  {
    name: 'confirmed, corrected to a nit',
    finding: cand({ severity: 'nit' }),
    kind: 'other',
    yes: false,
  },
  {
    name: 'security blocker, level blocker',
    finding: cand({ category: 'security' }),
    levels: levels({ security: 'blocker' }),
    kind: 'security',
    yes: true,
  },
  {
    name: 'security major, level blocker',
    finding: cand({ category: 'security', severity: 'major' }),
    levels: levels({ security: 'blocker' }),
    kind: 'security',
    yes: false,
  },
  {
    name: 'other blocker, level never',
    finding: cand(),
    levels: levels({ other: 'never' }),
    kind: 'other',
    yes: false,
  },
  {
    name: 'intent major, level major',
    finding: cand({ lens: 'intent', severity: 'major' }),
    levels: levels({ intent: 'major' }),
    kind: 'intent',
    yes: true,
  },
  {
    name: 'other major, level major',
    finding: cand({ severity: 'major' }),
    levels: levels({ other: 'major' }),
    kind: 'other',
    yes: true,
  },
  {
    name: 'other minor, level major',
    finding: cand({ severity: 'minor' }),
    levels: levels({ other: 'major' }),
    kind: 'other',
    yes: false,
  },
  {
    name: 'a level of one kind does not change another kind',
    finding: cand({ category: 'security' }),
    levels: levels({ other: 'never', intent: 'never' }),
    kind: 'security',
    yes: true,
  },
  {
    name: 'an unknown severity',
    finding: cand({ severity: 'urgent' }),
    levels: levels({ other: 'major' }),
    kind: 'other',
    yes: false,
  },
  {
    name: 'an unknown category',
    finding: cand({ category: 'vibes' }),
    kind: 'other',
    yes: false,
  },
]

describe('one finding, under the default levels and a few others (both directions)', () => {
  for (const row of TABLE) {
    it(`${row.name}: ${row.yes ? 'requests' : 'does not request'}`, () => {
      assert.equal(kindOf(row.finding), row.kind)
      assert.equal(asksForChanges(row.finding, row.levels ?? DEFAULT_REQUEST_LEVELS), row.yes)
    })
  }

  it('the table has both answers for every verdict gate, so a loosened gate shows on a row', () => {
    assert.ok(TABLE.some((row) => row.yes))
    assert.ok(TABLE.some((row) => !row.yes && row.finding.verdict === 'unverified'))
  })

  it('a level accepts only major, blocker or never; below major no kind ever asks', () => {
    assert.deepEqual([...REQUEST_LEVEL_VALUES], ['major', 'blocker', 'never'])
    for (const severity of ['nit', 'minor']) {
      for (const level of REQUEST_LEVEL_VALUES) {
        for (const category of CATEGORIES) {
          const all = levels({ security: level, intent: level, other: level })
          assert.equal(asksForChanges(cand({ severity, category }), all), false)
        }
      }
    }
  })

  it('a level that is not one of the three never asks, whatever the severity', () => {
    for (const level of ['minor', 'nit', 'Major', '', 'always']) {
      const odd = { security: level, intent: level, other: level } as unknown as RequestLevels
      for (const severity of SEVERITIES) {
        assert.equal(asksForChanges(cand({ severity }), odd), false, `${level} ${severity}`)
      }
    }
    assert.equal(
      asksForChanges(cand(), levels()),
      true,
      'the control: a blocker at the default asks',
    )
  })

  it('every severity at every level: asks exactly from the level up, and never when the level is never', () => {
    for (const severity of SEVERITIES) {
      for (const level of REQUEST_LEVEL_VALUES) {
        const expected =
          level === 'never' ? false : SEVERITIES.indexOf(severity) >= SEVERITIES.indexOf(level)
        assert.equal(asksForChanges(cand({ severity }), levels({ other: level })), expected)
      }
    }
  })

  it('an entry that absorbed others asks when any member asks, each by its own kind and level', () => {
    const entry = cand({ id: 'F1', severity: 'minor' })
    const security = cand({ id: 'F2', severity: 'major', category: 'security' })
    const unverifiedSecurity = cand({
      id: 'F3',
      severity: 'major',
      category: 'security',
      verdict: 'unverified',
    })
    assert.equal(entryAsks([entry, security], DEFAULT_REQUEST_LEVELS), true)
    assert.equal(entryAsks([entry, unverifiedSecurity], DEFAULT_REQUEST_LEVELS), false)
    assert.equal(entryAsks([entry], DEFAULT_REQUEST_LEVELS), false)
    assert.equal(entryAsks([], DEFAULT_REQUEST_LEVELS), false)
    assert.equal(entryAsks([entry, security], levels({ security: 'never' })), false)
  })
})

describe('the kind and the weight the approval modes give a finding never drift apart', () => {
  const lenses = [undefined, 'correctness', 'intent', 'security', 'trace', 'scrutiny', 'top-up']
  const claims = [undefined, false, true]
  const cases = CATEGORIES.flatMap((category) =>
    lenses.flatMap((lens) => claims.map((claim) => ({ category, lens, claim }))),
  )

  it('agree over every category, lens and claim', () => {
    assert.ok(cases.length > 100, 'control: the combinations were built')
    for (const { category, lens, claim } of cases) {
      const base = finding('F1', {
        severity: 'major',
        category,
        ...(claim === undefined ? {} : { claim }),
      })
      const panel = panelRun({ kept: [base] }).panel
      const [only] = panel.blocking
      assert.ok(only)
      if (lens !== undefined) only.lens = lens as PanelFinding['lens']
      const v = panelVerdict(panel)
      assert.ok(v.ok)
      const seen: FindingKind =
        v.verdict.blockingSecurity === 1
          ? 'security'
          : v.verdict.blockingIntent === 1
            ? 'intent'
            : 'other'
      assert.equal(
        kindOf({ category, lens, claim: only.claim }),
        seen,
        `${category} / ${String(lens)} / ${String(claim)}`,
      )
      assert.equal(v.verdict.blockingMajors, seen === 'other' ? 1 : 0)
    }
  })
})

/** A finding of a panel as the panel keeps it, with the verdict and the lens the test wants. */
const kept = (id: string, over: Partial<Finding> = {}): Finding => finding(id, over)

describe('the verdict names the entries that may ask for changes', () => {
  const run = (spec: Parameters<typeof panelRun>[0], given: RequestLevels | undefined) => {
    const panel = panelRun(spec).panel
    return { panel, v: panelVerdict(panel, given === undefined ? {} : { requestLevels: given }) }
  }

  it('says nothing when no levels were given: nothing asks', () => {
    const { v } = run({ kept: [kept('F1')] }, undefined)
    assert.ok(v.ok)
    assert.equal(v.verdict.requesting, undefined)
    assert.equal(v.findings.requesting, undefined)
  })

  it('counts a confirmed blocker and not a minor, a major under the default, or an unverified one', () => {
    const panel = panelRun({
      kept: [
        kept('F1', { severity: 'blocker' }),
        kept('F2', { severity: 'major', line: 12 }),
        kept('F3', { severity: 'minor', line: 13 }),
        kept('F4', { severity: 'blocker', line: 14 }),
      ],
    }).panel
    const f4 = panel.blocking.find((f) => f.id === 'F4')
    assert.ok(f4)
    f4.verdict = 'unverified'
    const v = panelVerdict(panel, { requestLevels: DEFAULT_REQUEST_LEVELS })
    assert.ok(v.ok)
    assert.deepEqual(v.findings.requesting, ['F1'])
    assert.equal(v.verdict.requesting, 1)
    assert.equal(v.verdict.blocking, 4)
  })

  it('counts nothing for a repository that sets every kind to never', () => {
    const { v } = run(
      {
        kept: [
          kept('F1', { severity: 'blocker' }),
          kept('F2', { category: 'security', severity: 'blocker', line: 12 }),
        ],
      },
      { security: 'never', intent: 'never', other: 'never' },
    )
    assert.ok(v.ok)
    assert.deepEqual(v.findings.requesting, [])
    assert.equal(v.verdict.requesting, 0)
  })

  it('an unsure finding, a refuted one and a lowered one never ask', () => {
    const { v } = run(
      {
        kept: [kept('F1', { severity: 'minor' })],
        dropped: [kept('F2', { line: 12 })],
        disputed: [kept('F3', { line: 13 })],
        lowered: [kept('F4', { line: 14 })],
      },
      DEFAULT_REQUEST_LEVELS,
    )
    assert.ok(v.ok)
    assert.deepEqual(v.findings.requesting, [])
  })

  it('a finding the owner dismissed does not ask, and one the dismissal no longer reaches does', () => {
    const dismissed = run(
      {
        dismissed: [{ finding: kept('F1', { category: 'security', severity: 'blocker' }), at: 1 }],
      },
      DEFAULT_REQUEST_LEVELS,
    )
    assert.ok(dismissed.v.ok)
    assert.deepEqual(dismissed.v.findings.requesting, [])
    const raised = run(
      {
        kept: [kept('F1', { severity: 'blocker' })],
        raised: [
          { finding: kept('F1', { severity: 'blocker' }), at: 1, why: 'severity', was: 'major' },
        ],
      },
      DEFAULT_REQUEST_LEVELS,
    )
    assert.ok(raised.v.ok)
    assert.deepEqual(raised.v.findings.requesting, ['F1'])
  })

  it('a finding an owner note set aside does not ask', () => {
    const { v } = run(
      { noteAside: [{ finding: kept('F1', { severity: 'blocker' }), noteId: 'm-1' }] },
      DEFAULT_REQUEST_LEVELS,
    )
    assert.ok(v.ok)
    assert.deepEqual(v.findings.requesting, [])
  })

  const folded = (memberVerdict: PanelFinding['verdict'], memberSeverity = 'major' as const) => {
    const panel = panelRun({
      kept: [
        kept('F1', { severity: 'minor' }),
        kept('F2', { severity: memberSeverity, category: 'security', line: 12 }),
      ],
    }).panel
    const member = panel.blocking.find((f) => f.id === 'F2')
    assert.ok(member)
    member.verdict = memberVerdict
    const entry = panel.blocking.find((f) => f.id === 'F1')
    assert.ok(entry)
    entry.examiner = { stance: 'agree', severity: 'minor', reason: '', sameAs: 'F2' }
    return panelVerdict(panel, { requestLevels: DEFAULT_REQUEST_LEVELS })
  }

  it('an entry (a minor) that absorbed a confirmed security major asks, under whichever id is listed', () => {
    const v = folded('confirmed')
    assert.ok(v.ok)
    assert.equal(v.verdict.blocking, 1)
    assert.equal(v.findings.requesting?.length, 1)
    assert.deepEqual(v.findings.requesting, [v.findings.blocking[0]?.id])
  })

  it('an entry whose only absorbed security major is unverified does not ask', () => {
    const v = folded('unverified')
    assert.ok(v.ok)
    assert.equal(v.verdict.blocking, 1)
    assert.deepEqual(v.findings.requesting, [])
  })

  it('an unverified entry asks when a member folded into it was confirmed at the same level', () => {
    for (const [from, to] of [
      ['F1', 'F2'],
      ['F2', 'F1'],
    ] as const) {
      const panel = panelRun({
        kept: [
          kept('F1', { severity: 'major', category: 'security' }),
          kept('F2', { severity: 'major', category: 'security', line: 12 }),
        ],
      }).panel
      const first = panel.blocking.find((f) => f.id === 'F1')
      const linked = panel.blocking.find((f) => f.id === from)
      assert.ok(first && linked)
      first.verdict = 'unverified'
      linked.examiner = { stance: 'agree', severity: 'major', reason: '', sameAs: to }
      const v = panelVerdict(panel, { requestLevels: DEFAULT_REQUEST_LEVELS })
      assert.ok(v.ok)
      assert.equal(v.verdict.blocking, 1, `${from} into ${to}`)
      assert.deepEqual(v.findings.requesting, [v.findings.blocking[0]?.id], `${from} into ${to}`)
    }
  })

  it('an entry that is itself a confirmed major security finding asks when its only absorbed member is unverified', () => {
    const panel = panelRun({
      kept: [
        kept('F1', { severity: 'major', category: 'security' }),
        kept('F2', { severity: 'minor', line: 12 }),
      ],
    }).panel
    const absorbed = panel.blocking.find((f) => f.id === 'F2')
    assert.ok(absorbed)
    absorbed.verdict = 'unverified'
    absorbed.examiner = { stance: 'agree', severity: 'minor', reason: '', sameAs: 'F1' }
    const v = panelVerdict(panel, { requestLevels: DEFAULT_REQUEST_LEVELS })
    assert.ok(v.ok)
    assert.deepEqual(v.findings.requesting, ['F1'])
  })
})

describe('the last look at a folded entry', () => {
  const agreed = cand({ id: 'F2', confirmedTwice: true })
  const findings = new Map([cand(), agreed].map((one) => [one.id, one]))
  const look = (covered: string[]): boolean =>
    stillRequests({
      entries: ['F1'],
      members: () => ['F2'],
      findings,
      levels: DEFAULT_REQUEST_LEVELS,
      covered: (one) => covered.includes(one.id),
    })

  it('rests on the member both checks agreed on', () => {
    assert.equal(look([]), true)
    assert.equal(look(['F1']), true)
  })

  it('says no once that member is dismissed, though the entry still asks on one check', () => {
    assert.equal(look(['F2']), false)
  })
})
