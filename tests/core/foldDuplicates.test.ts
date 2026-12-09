// A group of findings that are the same issue is posted once; the verdict and every decision stay as they were.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding } from '../../src/core/findings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { foldDuplicates } from '../../src/core/foldDuplicates.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import type { FindingGroup, LensName, PanelResult } from '../../src/core/panelResult.js'
import { asCleanedFinding } from '../../src/core/publisher.js'
import type { PublishFindings } from '../../src/core/publisher.js'
import { finding } from '../findingFixtures.js'
import { build, outcomeOf } from '../publishStepRig.js'

/** The panel's own grouping, set by hand: the members of each group share its id. */
function grouped(panel: PanelResult, groups: string[][]): PanelResult {
  const all = [...panel.blocking, ...panel.nits, ...panel.dropped]
  const made: FindingGroup[] = groups.map((ids, i) => {
    const members = all.filter((f) => ids.includes(f.id))
    for (const member of members) member.group = `G${i + 1}`
    return {
      id: `G${i + 1}`,
      path: members[0]?.path ?? '',
      members: ids,
      status: members.some((m) => panel.blocking.includes(m)) ? 'blocking' : 'clear',
      split: false,
    }
  })
  return { ...panel, groups: made }
}

const onLens = (f: Finding, lens: LensName) => ({
  ...f,
  source: { pass: 'reviewer' as const, lens },
})
const trace = (id: string, over: Partial<Finding> = {}) => onLens(finding(id, over), 'trace')

function cleaned(list: Finding[]) {
  return list.map((f) => {
    const c = asCleanedFinding(f)
    assert.ok(c)
    return c
  })
}
const none: PublishFindings = { blocking: [], questions: [], dropped: [], nits: [] }
const group = (members: string[]): FindingGroup => ({
  id: 'G1',
  path: 'src/a.ts',
  members,
  status: 'blocking',
  split: false,
})

describe('foldDuplicates', () => {
  it('keeps the highest severity member of a group and nothing else of it', () => {
    const lists = {
      ...none,
      blocking: cleaned([
        finding('F1', { severity: 'minor', line: 11 }),
        finding('F2', { severity: 'major', line: 12, title: 'the real one' }),
      ]),
    }
    const out = foldDuplicates(lists, [group(['F1', 'F2'])])
    assert.deepEqual(
      out.blocking.map((f) => f.id),
      ['F2'],
    )
    assert.equal(out.blocking[0]?.title, 'the real one')
    assert.equal(out.blocking[0]?.severity, 'major')
  })

  it('ranks by section, then severity, then an inline line over a general one, then the lowest number', () => {
    const f = (id: string, over: Partial<Finding> = {}) => cleaned([finding(id, over)])[0] as never
    const pick = (lists: Partial<PublishFindings>, ids: string[]) =>
      foldDuplicates({ ...none, ...lists }, [group(ids)])
    const sectionWins = pick(
      { blocking: [f('F5', { severity: 'minor' })], nits: [f('F1', { severity: 'nit' })] },
      ['F1', 'F5'],
    )
    assert.deepEqual([sectionWins.blocking.length, sectionWins.nits.length], [1, 0])
    const questionBeatsNit = pick({ questions: [f('F5')], nits: [f('F1', { severity: 'nit' })] }, [
      'F1',
      'F5',
    ])
    assert.deepEqual([questionBeatsNit.questions.length, questionBeatsNit.nits.length], [1, 0])
    const nitBeatsRefuted = pick({ dropped: [f('F1')], nits: [f('F5', { severity: 'nit' })] }, [
      'F1',
      'F5',
    ])
    assert.deepEqual([nitBeatsRefuted.dropped.length, nitBeatsRefuted.nits.length], [0, 1])
    const inline = pick(
      { blocking: [f('F1', { anchor: 'general', line: null }), f('F2', { line: 11 })] },
      ['F1', 'F2'],
    )
    assert.deepEqual(
      inline.blocking.map((x) => x.id),
      ['F2'],
    )
    const lowest = pick({ blocking: [f('F9', { line: 12 }), f('F3', { line: 12 })] }, ['F9', 'F3'])
    assert.deepEqual(
      lowest.blocking.map((x) => x.id),
      ['F3'],
    )
  })

  it('names each other location once, at most three, and counts the rest', () => {
    const members = [
      finding('F1', { line: 11 }),
      finding('F2', { line: 40 }),
      finding('F3', { line: 40 }),
      finding('F4', { line: 41 }),
    ]
    const out = foldDuplicates({ ...none, blocking: cleaned(members) }, [
      group(['F1', 'F2', 'F3', 'F4']),
    ])
    const body = out.blocking[0]?.body ?? ''
    assert.ok(body.startsWith('body F1\n\nThe same problem also shows at '), body)
    assert.equal((body.match(/src\/a\.ts:40/g) ?? []).length, 1)
    assert.ok(body.includes('src/a.ts:41'))
    const many = foldDuplicates(
      {
        ...none,
        blocking: cleaned(
          [11, 20, 21, 22, 23, 24].map((line, i) => finding(`F${i + 1}`, { line })),
        ),
      },
      [group(['F1', 'F2', 'F3', 'F4', 'F5', 'F6'])],
    )
    const text = many.blocking[0]?.body ?? ''
    assert.ok(text.endsWith('and 2 more places.'), text)
    assert.equal((text.match(/src\/a\.ts:\d+/g) ?? []).length, 3)
    assert.ok(!/trace|correctness|intent|lens|pass/i.test(text.replace('body F1', '')), text)
  })

  it('adds nothing for a member on the same lines', () => {
    const out = foldDuplicates(
      {
        ...none,
        blocking: cleaned([finding('F1', { line: 10, endLine: 15 }), finding('F2', { line: 12 })]),
      },
      [group(['F1', 'F2'])],
    )
    assert.equal(out.blocking[0]?.body, 'body F1')
    assert.equal(out.blocking.length, 1)
  })

  it('leaves findings in no group, and groups of one, as they are', () => {
    const lists = { ...none, blocking: cleaned([finding('F1'), finding('F2', { line: 12 })]) }
    assert.deepEqual(foldDuplicates(lists, []), lists)
    assert.deepEqual(foldDuplicates(lists, [group(['F1'])]), lists)
  })

  it('posts two groups and a lone finding as three entries', () => {
    const lists = {
      ...none,
      blocking: cleaned(
        ['F1', 'F2', 'F3', 'F4', 'F5'].map((id, i) =>
          finding(id, {
            line: i < 2 ? 11 : i < 4 ? 40 : 3,
            path: i === 4 ? 'src/b.ts' : 'src/a.ts',
          }),
        ),
      ),
    }
    const out = foldDuplicates(lists, [group(['F1', 'F2']), { ...group(['F3', 'F4']), id: 'G2' }])
    assert.deepEqual(
      out.blocking.map((f) => f.id),
      ['F1', 'F3', 'F5'],
    )
  })
})

describe('folding through the panel verdict', () => {
  const overlapping = () => {
    const a = onLens(finding('F1', { severity: 'minor', line: 11 }), 'correctness')
    const b = trace('F2', { severity: 'major', line: 12 })
    return grouped(outcomeOf({ kept: [a, b] }).panel, [['F1', 'F2']])
  }

  it('posts a trace finding and a correctness finding on the same lines once, and counts one', () => {
    const v = panelVerdict(overlapping())
    assert.ok(v.ok)
    assert.deepEqual(
      v.findings.blocking.map((f) => f.id),
      ['F2'],
    )
    assert.equal(v.verdict.blocking, 2)
    const off = panelVerdict(overlapping(), { foldDuplicates: false })
    assert.ok(off.ok)
    assert.equal(off.findings.blocking.length, 2)
  })

  it('writes one entry and one inline comment, or two with the setting off', async () => {
    const posted = async (foldDuplicates: boolean) => {
      const t = build({
        outcome: { ...outcomeOf(), panel: overlapping(), diff: outcomeOf().diff },
        foldDuplicates,
      })
      await t.step()
      const call = t.w.created()[0]
      assert.ok(call)
      return call
    }
    const one = await posted(true)
    assert.equal(one.comments.length, 1)
    assert.match(one.body, /1 major finding/)
    assert.doesNotMatch(one.body, /minor finding/)
    const two = await posted(false)
    assert.equal(two.comments.length, 2)
    assert.match(two.body, /1 major finding and 1 minor finding|1 major finding, 1 minor finding/)
  })

  it('folds a draft the same way, and refuted members are not listed beside a kept one', () => {
    const kept = trace('F2', { severity: 'major', line: 12 })
    const refuted = onLens(finding('F1', { severity: 'major', line: 11 }), 'correctness')
    const panel = grouped(outcomeOf({ kept: [kept], dropped: [refuted] }).panel, [['F1', 'F2']])
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual([v.findings.blocking.length, v.findings.dropped.length], [1, 0])
    assert.deepEqual([v.verdict.blocking, v.verdict.dropped], [1, 1])
  })

  it('takes a question and a blocking finding of one group as the blocking entry', () => {
    const panel = grouped(
      outcomeOf({
        kept: [trace('F1', { severity: 'minor' })],
        agreed: [finding('F2', { severity: 'blocker', line: 12 })],
      }).panel,
      [['F1', 'F2']],
    )
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual([v.findings.blocking.length, v.findings.questions.length], [1, 0])
    assert.deepEqual([v.verdict.blocking, v.verdict.questions], [1, 1])
  })

  it('takes a blocking minor and an unverified nit of one group as the blocking entry', () => {
    const panel = grouped(
      outcomeOf({
        kept: [finding('F1', { severity: 'minor' }), trace('F2', { severity: 'nit', line: 12 })],
      }).panel,
      [['F1', 'F2']],
    )
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual([v.findings.blocking.length, v.findings.nits.length], [1, 0])
    assert.deepEqual([v.verdict.blocking, v.verdict.nits], [1, 1])
  })

  it('keeps the record whole: every finding with its group', () => {
    const panel = overlapping()
    const rec = buildReviewRecord({
      job: {
        jobId: 1,
        repo: { owner: 'a', name: 'b' },
        number: 1,
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        baseRef: 'main',
        title: 't',
        author: 's',
        via: 'user',
        defaultBranch: 'main',
      },
      panel,
      passUsage: [],
      step: {
        outcome: { kind: 'draft', reviewId: 1, postedHead: 'a'.repeat(40), repositoryId: '1' },
        draftText: 'x',
      },
      now: 1,
    })
    assert.deepEqual(
      rec.findings.map((f) => [f.id, f.group]),
      [
        ['F1', 'G1'],
        ['F2', 'G1'],
      ],
    )
  })

  it('decides publication the same with folding on and off, over many panels', async () => {
    let seed = 7
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor(seed / 65536) % n
    }
    const severities = ['nit', 'minor', 'major', 'blocker'] as const
    const total = (f: PublishFindings): number =>
      f.blocking.length + f.questions.length + f.dropped.length + f.nits.length
    let folded = 0
    for (let round = 0; round < 150; round++) {
      const spec: Parameters<typeof outcomeOf>[0] = {
        kept: [],
        dropped: [],
        agreed: [],
        disputed: [],
      }
      const ids: string[] = []
      for (let i = 0; i < 1 + next(6); i++) {
        const id = `F${i + 1}`
        ids.push(id)
        const f = onLens(
          finding(id, { severity: severities[next(4)] ?? 'minor', line: 10 + next(3) }),
          next(2) === 0 ? 'trace' : 'correctness',
        )
        const where = next(4)
        if (f.severity === 'nit' || where < 2) spec.kept?.push(f)
        else if (where === 2) spec.dropped?.push(f)
        else spec.agreed?.push(f)
      }
      const members = ids.filter(() => next(3) > 0)
      const make = () => grouped(outcomeOf(spec).panel, members.length > 1 ? [members] : [])
      const on = panelVerdict(make())
      const off = panelVerdict(make(), { foldDuplicates: false })
      assert.ok(on.ok && off.ok)
      assert.deepEqual(on.verdict, off.verdict, `round ${round}`)
      assert.ok(total(on.findings) <= total(off.findings))
      assert.equal(total(on.findings) === 0, total(off.findings) === 0)
      if (total(on.findings) < total(off.findings)) folded++
      for (const publish of ['draft', 'post'] as const) {
        const run = async (foldDuplicates: boolean) => {
          const t = build({ publish, foldDuplicates, outcome: { ...outcomeOf(), panel: make() } })
          const step = await t.step()
          return {
            outcome: step.outcome?.kind,
            notification: step.notification?.kind,
            reason: step.note,
            written: t.w.calls.map((c) => c.method),
          }
        }
        assert.deepEqual(await run(true), await run(false), `round ${round} ${publish}`)
      }
    }
    assert.ok(folded > 20, `the panels folded something in ${folded} rounds`)
  })
})
