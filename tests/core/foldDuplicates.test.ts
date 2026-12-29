// Findings the cross-examiner linked as one root cause, in one file or several, are posted once; distinct issues on
// overlapping lines are posted separately; the verdict and every decision stay as they were.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding, Severity } from '../../src/core/findings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { foldDuplicates } from '../../src/core/foldDuplicates.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { approvesWithMinors } from '../../src/core/publication-policy.js'
import type { FindingGroup, LensName, PanelResult } from '../../src/core/panelResult.js'
import { asCleanedFinding } from '../../src/core/publisher.js'
import type { PublishFindings } from '../../src/core/publisher.js'
import { FOLLOWS, finding } from '../findingFixtures.js'
import { renderingProblems } from '../gfm.js'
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

/** The examiner's claim, in the panel, that the first finding reports the same problem as the second. */
function link(panel: PanelResult, from: string, to: string): PanelResult {
  const all = [...panel.blocking, ...panel.nits, ...panel.dropped]
  const found = all.find((f) => f.id === from)
  assert.ok(found, from)
  found.examiner = { stance: 'agree', severity: found.severity, reason: '', sameAs: to }
  return panel
}

/** What the review shows of the findings: its body and every inline comment, as one text. */
async function posted(
  panel: PanelResult,
  over: { publish?: 'draft' | 'post' } = {},
): Promise<string> {
  const t = build({ outcome: { ...outcomeOf(), panel }, ...over })
  await t.step()
  const call = t.w.created()[0] ?? t.w.commented()[0]
  assert.ok(call)
  return [call.body, ...call.comments.map((c) => c.body)].join('\n=====\n')
}

const pairs = (...list: [string, string][]): [string, string][] => list

describe('foldDuplicates', () => {
  it('keeps the highest severity member of a linked pair and nothing else of it', () => {
    const lists = {
      ...none,
      blocking: cleaned([
        finding('F1', { severity: 'minor', line: 11 }),
        finding('F2', { severity: 'major', line: 12, title: 'the real one' }),
      ]),
    }
    const out = foldDuplicates(lists, pairs(['F1', 'F2']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F2'],
    )
    assert.equal(out.lists.blocking[0]?.title, 'the real one')
    assert.equal(out.lists.blocking[0]?.severity, 'major')
    assert.deepEqual(
      out.folded['F2']?.map((f) => f.id),
      ['F1'],
    )
  })

  it('posts a nit entry with its own severity and a blocking minor never absorbs a question', () => {
    const lists = {
      ...none,
      blocking: cleaned([finding('F1', { severity: 'minor', line: 11 })]),
      questions: cleaned([finding('F2', { severity: 'major', line: 12, path: 'src/b.ts' })]),
    }
    const out = foldDuplicates(lists, pairs(['F2', 'F1']))
    assert.deepEqual(
      out.lists.blocking.map((f) => [f.id, f.severity]),
      [['F1', 'minor']],
    )
    assert.deepEqual(
      out.lists.questions.map((f) => f.id),
      ['F2'],
    )
    assert.deepEqual(out.folded, {})
    const nits = {
      ...none,
      nits: cleaned([
        finding('F3', { severity: 'nit' }),
        finding('F4', { severity: 'minor', line: 30 }),
      ]),
    }
    const nitOut = foldDuplicates(nits, pairs(['F3', 'F4']))
    assert.deepEqual(
      nitOut.lists.nits.map((f) => [f.id, f.severity]),
      [['F4', 'minor']],
    )
    assert.deepEqual(
      foldDuplicates(
        {
          ...none,
          nits: cleaned([
            finding('F5', { severity: 'nit' }),
            finding('F6', { severity: 'nit', line: 30 }),
          ]),
        },
        pairs(['F5', 'F6']),
      ).lists.nits.map((f) => f.severity),
      ['nit'],
    )
  })

  it('folds nothing by overlap alone: two lenses on overlapping lines with no link give two entries', () => {
    const lists = { ...none, blocking: cleaned([finding('F1'), finding('F2', { line: 12 })]) }
    const out = foldDuplicates(lists, [])
    assert.deepEqual(out.lists, lists)
    assert.deepEqual(out.folded, {})
  })

  it('folds only the linked pair of a chain: A and B fold, C stays', () => {
    const lists = {
      ...none,
      blocking: cleaned([finding('F1'), finding('F2', { line: 12 }), finding('F3', { line: 13 })]),
    }
    const out = foldDuplicates(lists, pairs(['F2', 'F1']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F1', 'F3'],
    )
    assert.deepEqual(Object.keys(out.folded), ['F1'])
  })

  it('joins links transitively, in either direction', () => {
    const lists = {
      ...none,
      blocking: cleaned([finding('F1'), finding('F2', { line: 40 }), finding('F3', { line: 77 })]),
    }
    const out = foldDuplicates(lists, pairs(['F2', 'F1'], ['F2', 'F3']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F1'],
    )
    assert.deepEqual(
      out.folded['F1']?.map((f) => f.id),
      ['F2', 'F3'],
    )
  })

  it('ignores a link to an absent id or to itself', () => {
    const lists = { ...none, blocking: cleaned([finding('F1'), finding('F2', { line: 12 })]) }
    const out = foldDuplicates(lists, pairs(['F2', 'F9'], ['F1', 'F1']))
    assert.deepEqual(out.lists, lists)
    assert.deepEqual(out.folded, {})
  })

  it('folds three findings in three files linked by one root cause into one entry with three places', () => {
    const lists = {
      ...none,
      blocking: cleaned([
        finding('F1', { severity: 'minor', path: 'src/a.ts', line: 10 }),
        finding('F2', { severity: 'major', path: 'src/b.ts', line: 20 }),
        finding('F3', { severity: 'minor', path: 'src/c.ts', line: 30 }),
      ]),
    }
    const out = foldDuplicates(lists, pairs(['F1', 'F2'], ['F3', 'F2']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F2'],
    )
    assert.equal(out.lists.blocking[0]?.severity, 'major')
    assert.deepEqual(
      out.folded['F2']?.map((f) => f.path),
      ['src/a.ts', 'src/c.ts'],
    )
  })

  it('keeps two different problems in one file as two entries when only one is linked elsewhere', () => {
    const lists = {
      ...none,
      blocking: cleaned([
        finding('F1', { path: 'src/a.ts', line: 10 }),
        finding('F2', { path: 'src/a.ts', line: 11 }),
        finding('F3', { path: 'src/b.ts', line: 5 }),
      ]),
    }
    const out = foldDuplicates(lists, pairs(['F3', 'F1']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F1', 'F2'],
    )
    assert.deepEqual(Object.keys(out.folded), ['F1'])
  })

  it('ranks by section, then severity, then an inline line over a general one, then the lowest number', () => {
    const f = (id: string, over: Partial<Finding> = {}) => cleaned([finding(id, over)])[0] as never
    const pick = (lists: Partial<PublishFindings>, ids: string[]) =>
      foldDuplicates(
        { ...none, ...lists },
        ids.slice(1).map((id) => [ids[0] as string, id] as [string, string]),
      ).lists
    const sectionWins = pick(
      { blocking: [f('F5', { severity: 'minor' })], nits: [f('F1', { severity: 'nit' })] },
      ['F1', 'F5'],
    )
    assert.deepEqual([sectionWins.blocking.length, sectionWins.nits.length], [1, 0])
    const questionAndNit = pick({ questions: [f('F5')], nits: [f('F1', { severity: 'nit' })] }, [
      'F1',
      'F5',
    ])
    assert.deepEqual([questionAndNit.questions.length, questionAndNit.nits.length], [1, 1])
    const questionAndBlocking = pick({ questions: [f('F1')], blocking: [f('F5')] }, ['F1', 'F5'])
    assert.deepEqual(
      [questionAndBlocking.questions.length, questionAndBlocking.blocking.length],
      [1, 1],
    )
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

  it('never names a refuted member, and a set that is all refuted is one refuted entry', () => {
    const mixed = foldDuplicates(
      {
        ...none,
        blocking: cleaned([finding('F1', { line: 11 })]),
        dropped: cleaned([finding('F2', { line: 40 })]),
      },
      pairs(['F2', 'F1']),
    )
    assert.deepEqual(mixed.lists.dropped, [])
    assert.deepEqual(mixed.folded, {})
    const allRefuted = foldDuplicates(
      { ...none, dropped: cleaned([finding('F1', { line: 11 }), finding('F2', { line: 40 })]) },
      pairs(['F1', 'F2']),
    )
    assert.deepEqual(
      allRefuted.lists.dropped.map((x) => x.id),
      ['F1'],
    )
    assert.deepEqual(allRefuted.folded, {})
  })

  it('does not let a refuted finding join two confirmed ones: both are posted, the refuted one is not', () => {
    const lists = {
      ...none,
      blocking: cleaned([
        finding('F1', { severity: 'major', line: 11, endLine: 15 }),
        finding('F3', { severity: 'minor', line: 40 }),
      ]),
      dropped: cleaned([finding('F2', { severity: 'major', line: 10, endLine: 60 })]),
    }
    const out = foldDuplicates(lists, pairs(['F1', 'F2'], ['F3', 'F2']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F1', 'F3'],
    )
    assert.deepEqual(out.lists.dropped, [])
    assert.deepEqual(out.folded, {})
  })

  it('attaches a refuted member linked to two sets to the set of its first link, never merging them', () => {
    const lists = {
      ...none,
      blocking: cleaned([finding('F3', { line: 11 }), finding('F5', { line: 40 })]),
      dropped: cleaned([finding('F1', { line: 20 }), finding('F2', { line: 21 })]),
    }
    const out = foldDuplicates(lists, pairs(['F1', 'F5'], ['F1', 'F3'], ['F2', 'F1']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F3', 'F5'],
    )
    assert.deepEqual(out.lists.dropped, [])
    assert.deepEqual(out.folded, {})
  })

  it('posts two groups and a lone finding as three entries when each pair is linked', () => {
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
    const out = foldDuplicates(lists, pairs(['F1', 'F2'], ['F4', 'F3']))
    assert.deepEqual(
      out.lists.blocking.map((f) => f.id),
      ['F1', 'F3', 'F5'],
    )
  })
})

describe('folding through the panel verdict', () => {
  const overlapping = (linked = true) => {
    const a = onLens(finding('F1', { severity: 'minor', line: 11 }), 'correctness')
    const b = trace('F2', { severity: 'major', line: 12 })
    const panel = grouped(outcomeOf({ kept: [a, b] }).panel, [['F1', 'F2']])
    return linked ? link(panel, 'F1', 'F2') : panel
  }

  it('posts a linked trace finding and correctness finding once, and counts both in the verdict', () => {
    const v = panelVerdict(overlapping())
    assert.ok(v.ok)
    assert.deepEqual(
      v.findings.blocking.map((f) => f.id),
      ['F2'],
    )
    // `blocking` and its parts count the entries that are posted, so one problem is one finding
    assert.equal(v.verdict.blocking, 1)
    const off = panelVerdict(overlapping(), { foldDuplicates: false })
    assert.ok(off.ok)
    assert.equal(off.findings.blocking.length, 2)
    assert.equal(off.verdict.blocking, 2)
  })

  it('counts a finding the security lens reported as a security finding in any category, alone or folded', () => {
    const alone = outcomeOf({
      kept: [onLens(finding('F1', { severity: 'minor', category: 'concurrency' }), 'security')],
    }).panel
    const v = panelVerdict(alone)
    assert.ok(v.ok)
    assert.equal(v.verdict.blockingSecurity, 1)
    assert.equal(v.verdict.blockingMinors, 0)
    assert.equal(approvesWithMinors(v.verdict, null), false, 'a balanced approval stops')

    const joined = link(
      grouped(
        outcomeOf({
          kept: [
            onLens(finding('F1', { severity: 'minor', line: 11 }), 'correctness'),
            onLens(
              finding('F2', { severity: 'minor', line: 12, category: 'reliability' }),
              'security',
            ),
          ],
        }).panel,
        [['F1', 'F2']],
      ),
      'F1',
      'F2',
    )
    const folded = panelVerdict(joined)
    assert.ok(folded.ok)
    assert.equal(folded.verdict.blocking, 1)
    assert.equal(folded.verdict.blockingSecurity, 1)
    assert.equal(folded.verdict.blockingMinors, 0)
  })

  it('counts a correctness minor tagged as an unmet claim as a minor: a balanced approval still goes ahead', () => {
    const tagged = panelVerdict(
      outcomeOf({
        kept: [
          onLens(
            finding('F1', { severity: 'minor', claim: true, mustFix: FOLLOWS }),
            'correctness',
          ),
        ],
      }).panel,
    )
    assert.ok(tagged.ok)
    assert.equal(tagged.verdict.blockingIntent, 0)
    assert.equal(tagged.verdict.blockingMinors, 1)
    assert.equal(approvesWithMinors(tagged.verdict, null), true)
  })

  it('counts a major of the intent lens as intent whether or not it is tagged, and its minor as a minor', () => {
    for (const claim of [true, false]) {
      for (const [severity, counts] of [
        ['major', [1, 0]],
        ['minor', [0, 1]],
      ] as const) {
        const v = panelVerdict(
          outcomeOf({ kept: [onLens(finding('F1', { severity, claim }), 'intent')] }).panel,
        )
        assert.ok(v.ok)
        assert.deepEqual([v.verdict.blockingIntent, v.verdict.blockingMinors], counts, severity)
      }
    }
  })

  it('counts a folded entry as an intent finding when any member is a tagged major', () => {
    const joined = link(
      grouped(
        outcomeOf({
          kept: [
            onLens(finding('F1', { severity: 'minor', line: 11 }), 'correctness'),
            onLens(finding('F2', { severity: 'major', line: 12, claim: true }), 'trace'),
          ],
        }).panel,
        [['F1', 'F2']],
      ),
      'F1',
      'F2',
    )
    const v = panelVerdict(joined)
    assert.ok(v.ok)
    assert.equal(v.verdict.blocking, 1)
    assert.equal(v.verdict.blockingIntent, 1)
    assert.equal(v.verdict.blockingMinors, 0)
  })

  it('leaves a nit tagged as an unmet claim a nit: it holds nothing, like an intent-lens nit', () => {
    for (const lens of ['correctness', 'intent'] as const) {
      const v = panelVerdict(
        outcomeOf({ kept: [onLens(finding('N1', { severity: 'nit', claim: true }), lens)] }).panel,
      )
      assert.ok(v.ok, lens)
      assert.equal(v.verdict.blocking, 0, lens)
      assert.equal(v.verdict.blockingIntent, 0, lens)
    }
  })

  it('counts a tagged major of the security category, or any tagged finding of the security lens, as security, not intent', () => {
    const byCategory = panelVerdict(
      outcomeOf({
        kept: [
          onLens(
            finding('F1', { severity: 'major', category: 'security', claim: true }),
            'correctness',
          ),
        ],
      }).panel,
    )
    assert.ok(byCategory.ok)
    assert.equal(byCategory.verdict.blockingSecurity, 1)
    assert.equal(byCategory.verdict.blockingIntent, 0)
    const byLens = panelVerdict(
      outcomeOf({
        kept: [
          onLens(
            finding('F1', { severity: 'minor', category: 'correctness', claim: true }),
            'security',
          ),
        ],
      }).panel,
    )
    assert.ok(byLens.ok)
    assert.equal(byLens.verdict.blockingSecurity, 1)
    assert.equal(byLens.verdict.blockingIntent, 0)
  })

  it('counts a minor of the security category as security only when the security lens reported it', () => {
    const weigh = (lens: LensName, severity: Severity) => {
      const v = panelVerdict(
        outcomeOf({
          kept: [onLens(finding('F1', { severity, category: 'security', mustFix: FOLLOWS }), lens)],
        }).panel,
      )
      assert.ok(v.ok, lens)
      return {
        security: v.verdict.blockingSecurity,
        minors: v.verdict.blockingMinors,
        approves: approvesWithMinors(v.verdict, null),
      }
    }
    for (const lens of ['trace', 'correctness', 'scrutiny'] as const) {
      assert.deepEqual(weigh(lens, 'minor'), { security: 0, minors: 1, approves: true }, lens)
      for (const severity of ['major', 'blocker'] as const) {
        assert.deepEqual(weigh(lens, severity), { security: 1, minors: 0, approves: false }, lens)
      }
    }
    for (const severity of ['minor', 'major', 'blocker'] as const) {
      const held = { security: 1, minors: 0, approves: false }
      assert.deepEqual(weigh('security', severity), held, severity)
    }
  })

  it('counts a security-lens minor folded with one of another pass as security', () => {
    const joined = link(
      grouped(
        outcomeOf({
          kept: [
            onLens(finding('F1', { severity: 'minor', line: 11 }), 'correctness'),
            onLens(finding('F2', { severity: 'minor', line: 12 }), 'security'),
          ],
        }).panel,
        [['F1', 'F2']],
      ),
      'F1',
      'F2',
    )
    const v = panelVerdict(joined)
    assert.ok(v.ok)
    assert.deepEqual([v.verdict.blocking, v.verdict.blockingSecurity], [1, 1])
  })

  it('moves a tagged major or blocker from the major count to the intent count, keeping the total', () => {
    for (const severity of ['major', 'blocker'] as const) {
      const v = panelVerdict(
        outcomeOf({ kept: [onLens(finding('F1', { severity, claim: true }), 'correctness')] })
          .panel,
      )
      assert.ok(v.ok, severity)
      assert.equal(v.verdict.blocking, 1, severity)
      assert.equal(v.verdict.blockingIntent, 1, severity)
      assert.equal(v.verdict.blockingMajors, 0, severity)
    }
  })

  it('posts both when the examiner linked nothing, even on overlapping lines', () => {
    const v = panelVerdict(overlapping(false))
    assert.ok(v.ok)
    assert.equal(v.findings.blocking.length, 2)
    assert.equal(v.findings.folded, undefined)
  })

  it('folds nothing in a panel of nits, where no examiner ran', () => {
    const panel = grouped(
      outcomeOf({
        kept: [finding('F1', { severity: 'nit' }), trace('F2', { severity: 'nit', line: 12 })],
      }).panel,
      [['F1', 'F2']],
    )
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.equal(v.findings.nits.length, 2)
  })

  it('writes one entry and one inline comment, or two with the setting off', async () => {
    const write = async (foldDuplicates: boolean) => {
      const t = build({ outcome: { ...outcomeOf(), panel: overlapping() }, foldDuplicates })
      await t.step()
      const call = t.w.created()[0]
      assert.ok(call)
      return call
    }
    const one = await write(true)
    assert.equal(one.comments.length, 1)
    assert.ok(one.body.startsWith('### 🛠️ One fix before this merges\n'), one.body)
    assert.doesNotMatch(one.body, /title F1|Can wait/)
    assert.equal(
      one.comments[0]?.body,
      '**major, fix before merging: title F2**\n\nbody F2\n\nThe same problem also shows at `src/a.ts:11`.',
    )
    const two = await write(false)
    assert.equal(two.comments.length, 2)
    assert.match(two.body, /^\d\. title F2: /m)
    assert.match(two.body, /title F1: /)
  })

  it('keeps a distinct bug in the same range: no link, two entries and both in the review', async () => {
    const a = onLens(finding('F1', { severity: 'minor', line: 12, title: 'off by one' }), 'trace')
    const b = onLens(
      finding('F2', { severity: 'major', line: 11, endLine: 14, title: 'other' }),
      'security',
    )
    const panel = grouped(outcomeOf({ kept: [a, b] }).panel, [['F1', 'F2']])
    const text = await posted(panel)
    assert.match(text, /off by one/)
    assert.match(text, /\*\*major, fix before merging: other/)
    assert.doesNotMatch(text, SAME_ELSEWHERE)
  })

  it('names a linked member outside the kept lines, with a code span and no escaped backtick', async () => {
    const a = onLens(finding('F1', { severity: 'major', line: 11 }), 'trace')
    const b = onLens(finding('F2', { severity: 'minor', line: 40 }), 'security')
    const panel = link(grouped(outcomeOf({ kept: [a, b] }).panel, [['F1', 'F2']]), 'F2', 'F1')
    const text = await posted(panel)
    assert.ok(text.includes('The same problem also shows at `src/a.ts:40`.'), text)
    assert.ok(!text.includes('\\`'), text)
    assert.equal((text.match(/The same problem also shows/g) ?? []).length, 1)
    assert.deepEqual(renderingProblems(sentenceIn(text)), [])
    assert.match(
      text,
      /\*\*major, fix before merging: title F1\*\*\n\nbody F1\n\nThe same problem also shows at `src\/a\.ts:40`\./,
    )
  })

  it('posts a nit linked to a question as a nit and the question as its own, with no "also shows" sentence', async () => {
    const q = onLens(finding('F1', { severity: 'major', line: 11, anchor: 'general' }), 'trace')
    const n = onLens(finding('F2', { severity: 'nit', line: 40 }), 'security')
    const panel = link(
      grouped(outcomeOf({ agreed: [q], kept: [n] }).panel, [['F1', 'F2']]),
      'F2',
      'F1',
    )
    const text = await posted(panel)
    assert.match(text, /This one could not be settled from the code\.\n\n {3}body F1/)
    assert.match(text, /title F2/)
    assert.doesNotMatch(text, SAME_ELSEWHERE)
  })

  it('posts a question linked to a blocking finding on its own, and the verdict counts both', async () => {
    const panel = link(
      grouped(
        outcomeOf({
          kept: [trace('F1', { severity: 'minor' })],
          agreed: [finding('F2', { severity: 'blocker', line: 12 })],
        }).panel,
        [['F1', 'F2']],
      ),
      'F1',
      'F2',
    )
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual([v.findings.blocking.length, v.findings.questions.length], [1, 1])
    assert.deepEqual([v.verdict.blocking, v.verdict.questions], [1, 1])
    const text = await posted(panel)
    assert.match(text, /title F1/)
    assert.match(text, /title F2/)
    assert.match(text, /title F2: [^\n]*\n {3}This one could not be settled from the code\./)
    assert.doesNotMatch(text, SAME_ELSEWHERE)
  })

  it('leaves the question when it is not linked', () => {
    const panel = grouped(
      outcomeOf({
        kept: [trace('F1', { severity: 'minor' })],
        agreed: [finding('F2', { severity: 'blocker', line: 12 })],
      }).panel,
      [['F1', 'F2']],
    )
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual([v.findings.blocking.length, v.findings.questions.length], [1, 1])
  })

  it('takes a linked blocking minor and unverified nit as the blocking entry', () => {
    const panel = link(
      grouped(
        outcomeOf({
          kept: [finding('F1', { severity: 'minor' }), trace('F2', { severity: 'nit', line: 12 })],
        }).panel,
        [['F1', 'F2']],
      ),
      'F2',
      'F1',
    )
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.deepEqual([v.findings.blocking.length, v.findings.nits.length], [1, 0])
    assert.deepEqual([v.verdict.blocking, v.verdict.nits], [1, 1])
  })

  it('drops a linked refuted member from a draft without naming it; an unlinked one stays listed', async () => {
    const kept = trace('F2', { severity: 'major', line: 12 })
    const refuted = onLens(
      finding('F1', { severity: 'major', line: 90, title: 'refuted one' }),
      'correctness',
    )
    const make = () =>
      grouped(outcomeOf({ kept: [kept], dropped: [refuted] }).panel, [['F1', 'F2']])
    const linked = link(make(), 'F1', 'F2')
    const v = panelVerdict(linked)
    assert.ok(v.ok)
    assert.deepEqual([v.findings.blocking.length, v.findings.dropped.length], [1, 0])
    assert.deepEqual([v.verdict.blocking, v.verdict.dropped], [1, 1])
    const text = await posted(link(make(), 'F1', 'F2'))
    assert.doesNotMatch(text, /a\.ts:90|refuted one|ruled out/)
    assert.doesNotMatch(text, SAME_ELSEWHERE)
    const unlinked = await posted(make())
    assert.match(
      unlinked,
      /<summary>1 looked at and ruled out<\/summary>\n\n- refuted one: \[`a\.ts:90`\]/,
    )
  })

  it('folds an all-refuted linked set to one refuted entry in a draft, with no sentence', async () => {
    const a = onLens(finding('F1', { line: 11, title: 'first refuted' }), 'correctness')
    const b = onLens(finding('F2', { line: 40, title: 'second refuted' }), 'trace')
    const panel = link(grouped(outcomeOf({ dropped: [a, b] }).panel, [['F1', 'F2']]), 'F2', 'F1')
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.equal(v.findings.dropped.length, 1)
    assert.equal(v.verdict.dropped, 2)
    const text = await posted(panel)
    assert.match(text, /first refuted/)
    assert.doesNotMatch(text, /second refuted|The same problem|The same goes for/)
  })

  it('keeps the record whole: every finding with its group and its link', () => {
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
        asked: 0,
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
      rec.findings.map((f) => [f.id, f.group, f.sameAs]),
      [
        ['F1', 'G1', 'F2'],
        ['F2', 'G1', undefined],
      ],
    )
  })

  it('lists the kept entries by title and counts them in a review long enough for title-only', async () => {
    const long = 'word '.repeat(1100).trim()
    const many = Array.from({ length: 24 }, (_, i) =>
      trace(`F${i + 1}`, {
        anchor: 'general',
        line: null,
        title: `t${i + 1}`,
        body: `b${i + 1} ${long}`,
      }),
    )
    const ids = many.map((m) => m.id)
    let panel = grouped(
      outcomeOf({ kept: many }).panel,
      Array.from({ length: 12 }, (_, i) => [ids[2 * i] as string, ids[2 * i + 1] as string]),
    )
    for (let i = 0; i < 12; i++) panel = link(panel, ids[2 * i + 1] as string, ids[2 * i] as string)
    const text = await posted(panel)
    assert.match(text, /^### 🛠️ 12 fixes before this merges$/m)
    const notice = /(\d+) findings are shown by title only/.exec(text)
    assert.ok(notice, text.slice(0, 400))
    assert.ok(Number(notice[1]) <= 12)
    assert.equal((text.match(/^\d+\. t\d+: \[a\.ts\]/gm) ?? []).length, 12)
    // the other finding of each pair is about the same file as a whole, so no other place is named
    assert.doesNotMatch(text, SAME_ELSEWHERE)
  })
})

const SAME_ELSEWHERE = /also shows at|The same goes for/

/** The same places as the review's own text names them: two by their short name, then how many more. */
function bodySentence(places: string[]): string {
  const quoted = places.map((p) => `\`${p.slice(p.lastIndexOf('/') + 1)}\``)
  const more = quoted.length - 2
  if (more <= 0) return `The same goes for ${quoted.join(' and ')}.`
  const counted = more === 1 ? 'one more place' : `${more} more places`
  return `The same goes for ${quoted.slice(0, 2).join(', ')} and ${counted}.`
}

const unlinkedText = (text: string): string => text.replace(/\[(`[^`\n]*`)\]\([^)\n]*\)/g, '$1')

/** The sentence in a review's text, alone. */
const sentenceIn = (text: string): string =>
  /The same problem also shows at .*\./.exec(text)?.[0] ?? ''

/** The expected sentence, written independently of the publisher. */
function sentence(places: string[]): string | null {
  if (places.length === 0) return null
  const quoted = places.map((p) => `\`${p}\``)
  if (quoted.length === 1) return `The same problem also shows at ${quoted[0]}.`
  if (quoted.length === 2) return `The same problem also shows at ${quoted[0]} and ${quoted[1]}.`
  if (quoted.length === 3)
    return `The same problem also shows at ${quoted[0]}, ${quoted[1]} and ${quoted[2]}.`
  const more = quoted.length - 3
  const files = [...new Set(places.slice(3).map((p) => `\`${p.replace(/:\d.*$/, '')}\``))]
  const inFiles = files.length <= 3 ? ` in ${files.join(', ')}` : ''
  return `The same problem also shows at ${quoted.slice(0, 3).join(', ')} and ${more} more ${more === 1 ? 'place' : 'places'}${inFiles}.`
}

describe('the review text of folded findings', () => {
  const others = (lines: number[], over: Partial<Finding> = {}) =>
    lines.map((line, i) => finding(`F${i + 2}`, { line, ...over }))
  const render = async (kept: Finding, rest: Finding[]): Promise<string> => {
    const members = [kept, ...rest].map((f) => onLens(f, 'trace'))
    let panel = grouped(outcomeOf({ kept: members }).panel, [members.map((m) => m.id)])
    for (const m of rest) panel = link(panel, m.id, kept.id)
    return posted(panel)
  }
  const kept = finding('F1', { line: 11, endLine: 15 })

  it('words one, two, three and five places exactly, in line order, without repeats', async () => {
    const cases: [number[], string][] = [
      [[40], 'The same problem also shows at `src/a.ts:40`.'],
      [[77, 40], 'The same problem also shows at `src/a.ts:40` and `src/a.ts:77`.'],
      [
        [77, 40, 40, 90],
        'The same problem also shows at `src/a.ts:40`, `src/a.ts:77` and `src/a.ts:90`.',
      ],
      [
        [90, 77, 60, 50, 40],
        'The same problem also shows at `src/a.ts:40`, `src/a.ts:50`, `src/a.ts:60` and 2 more places in `src/a.ts`.',
      ],
      [
        [90, 77, 60, 40],
        'The same problem also shows at `src/a.ts:40`, `src/a.ts:60`, `src/a.ts:77` and 1 more place in `src/a.ts`.',
      ],
    ]
    for (const [lines, expected] of cases) {
      const text = await render(kept, others(lines))
      assert.ok(
        text.includes(`body F1\n\n${expected}\n`) ||
          text.endsWith(`${expected}`) ||
          text.includes(expected),
        expected,
      )
      assert.equal((text.match(/The same problem also shows/g) ?? []).length, 1)
      assert.ok(!text.includes('\\`'))
      assert.ok(text.includes(expected), `${expected}\n${text}`)
    }
  })

  it('orders places by path then line, and names the files of the places it only counts', async () => {
    const rest = [
      finding('F2', { path: 'src/c.ts', line: 5 }),
      finding('F3', { path: 'src/b.ts', line: 90 }),
      finding('F4', { path: 'src/b.ts', line: 20 }),
      finding('F5', { path: 'src/d.ts', line: 1 }),
      finding('F6', { path: 'src/c.ts', line: 2 }),
    ]
    const text = await render(kept, rest)
    assert.ok(
      text.includes(
        'The same problem also shows at `src/b.ts:20`, `src/b.ts:90`, `src/c.ts:2` and 2 more places in `src/c.ts`, `src/d.ts`.',
      ),
      text,
    )
  })

  it('adds nothing for a member inside the kept range, and names a partial overlap in full', async () => {
    const inside = await render(kept, others([12, 15]))
    assert.doesNotMatch(inside, SAME_ELSEWHERE)
    const partial = await render(kept, others([14], { endLine: 20 }))
    assert.ok(partial.includes('The same problem also shows at `src/a.ts:14-20`.'), partial)
  })

  it('matches the independent wording for varied place counts', async () => {
    for (let n = 1; n <= 7; n++) {
      const lines = Array.from({ length: n }, (_, i) => 100 + i * 3)
      const text = await render(kept, others(lines))
      assert.ok(text.includes(sentence(lines.map((l) => `src/a.ts:${l}`)) as string), String(n))
    }
  })

  it('shows an awkward path as place() does: one code span, no link, no escapes', async () => {
    const path = 'src/@scope/www.site/x_y#12.ts'
    const text = await render(kept, others([12 + 28], { path }))
    assert.ok(text.includes(`The same problem also shows at \`${path}:40\`.`), text)
    assert.deepEqual(renderingProblems(sentenceIn(text)), [])
    assert.ok(!text.includes('\\'))
  })

  it('renders a path with a backtick, a "<" or 300 characters as place() does, and still posts', async () => {
    const long = `${'x'.repeat(300)}.ts`
    const cases: [string, string][] = [
      ['src/a`b.ts', "src/a'b.ts:40"],
      ['src/<x>.ts', 'src/&lt;x>.ts:40'],
      [long, `${`${long}:40`.slice(0, 200)}...`],
    ]
    for (const [path, expected] of cases) {
      const text = await render(kept, others([40], { path }))
      assert.ok(
        text.includes(`The same problem also shows at \`${expected}\`.`),
        `${path}\n${text}`,
      )
    }
  })
})

/** The places of folded members that lie outside the kept lines, ordered by path then line, each once. */
function outside(
  keeper: { path: string; line: number | null; endLine: number | null },
  members: readonly { path: string; line: number | null; endLine: number | null }[],
): string[] {
  const end = (m: { line: number | null; endLine: number | null }) => m.endLine ?? m.line ?? 0
  const places = members
    .filter(
      (m) =>
        keeper.path !== m.path ||
        keeper.line === null ||
        m.line === null ||
        !(m.line >= keeper.line && end(m) <= end(keeper)),
    )
    .sort(
      (a, b) =>
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        (a.line ?? 0) - (b.line ?? 0) ||
        end(a) - end(b),
    )
    .map((m) => {
      if (m.line === null) return m.path
      return `${m.path}:${m.line}${m.endLine !== null && m.endLine > m.line ? `-${m.endLine}` : ''}`
    })
  return [...new Set(places)]
}

describe('the same decisions with folding on and off, over many panels', () => {
  const paths = ['src/a.ts', 'src/b.ts']
  const names: Record<string, number> = { blocking: 0, questions: 1, nits: 2, dropped: 3 }

  it('decides, writes and notifies the same, and no folded finding goes unaccounted for', async () => {
    let seed = 11
    const next = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor(seed / 65536) % n
    }
    const severities = ['nit', 'minor', 'major', 'blocker'] as const
    const total = (f: PublishFindings): number =>
      f.blocking.length + f.questions.length + f.dropped.length + f.nits.length
    let folded = 0
    let checked = 0
    let renderedChecks = 0
    let approvals = 0
    for (let round = 0; round < 240; round++) {
      const eligible = round % 3 === 0
      const spec: Parameters<typeof outcomeOf>[0] = {
        kept: [],
        dropped: [],
        agreed: [],
        lowered: [],
      }
      const count = 2 + next(7)
      const ids: string[] = []
      const onPath = new Map<string, string>()
      for (let i = 0; i < count; i++) {
        const id = `F${i + 1}`
        ids.push(id)
        const path = paths[next(2)] as string
        onPath.set(id, path)
        const line = 10 + next(4)
        const severity = eligible ? 'nit' : (severities[next(4)] ?? 'minor')
        const f = onLens(
          finding(id, {
            severity,
            line,
            path,
            ...(next(4) === 0 ? { endLine: line + next(3) } : {}),
          }),
          next(2) === 0 ? 'trace' : 'correctness',
        )
        const where = next(5)
        if (eligible && where === 0) spec.lowered?.push({ ...f, severity: 'minor' })
        else if (severity === 'nit' || where < 2) spec.kept?.push(f)
        else if (where === 2) spec.dropped?.push(f)
        else if (where === 3) spec.agreed?.push(f)
        else spec.kept?.push(f)
      }
      const groupsOf = paths
        .map((p) => ids.filter((id) => onPath.get(id) === p && next(4) > 0))
        .filter((members) => members.length > 1)
      const edges: [string, string][] = []
      if (round % 5 !== 4) {
        for (const id of ids) if (next(3) === 0) edges.push([id, ids[next(ids.length)] as string])
      }
      const make = (): PanelResult => {
        let panel = grouped(outcomeOf(spec).panel, groupsOf)
        const all = [...panel.blocking, ...panel.nits, ...panel.dropped]
        for (const f of all) {
          if (f.lowered) f.tiebreak = { severity: 'nit', reason: 'settled' }
        }
        for (const [from, to] of edges) if (from !== to) panel = link(panel, from, to)
        return panel
      }
      const panels = [make(), make(), make(), make()]
      const on = panelVerdict(panels[0] as PanelResult)
      const off = panelVerdict(panels[1] as PanelResult, { foldDuplicates: false })
      assert.ok(on.ok && off.ok, `round ${round}`)
      // the counts of the blocking findings are of the entries posted, so folding may lower them; nothing else moves
      const apart = ({
        blocking,
        blockingMinors,
        blockingMajors,
        blockingSecurity,
        blockingIntent,
        minorsCleared,
        minorsUnanswered,
        ...rest
      }: typeof on.verdict) => ({
        rest,
        blocking,
        blockingMinors,
        blockingMajors,
        blockingSecurity,
        blockingIntent,
        minorsCleared,
        minorsUnanswered,
      })
      assert.deepEqual(apart(on.verdict).rest, apart(off.verdict).rest, `round ${round}`)
      assert.equal(on.verdict.blocking, on.findings.blocking.length, `round ${round}`)
      assert.equal(off.verdict.blocking, off.findings.blocking.length, `round ${round}`)
      assert.ok(on.verdict.blocking <= off.verdict.blocking, `round ${round}`)
      assert.equal(on.verdict.blocking > 0, off.verdict.blocking > 0, `round ${round}`)
      assert.ok(total(on.findings) <= total(off.findings))
      assert.equal(total(on.findings) === 0, total(off.findings) === 0)
      if (total(on.findings) < total(off.findings)) folded++

      const listed = new Map<string, { section: number; f: PublishFindings['blocking'][number] }>()
      for (const [name, section] of Object.entries(names)) {
        for (const f of off.findings[
          name as keyof typeof names & keyof PublishFindings
        ] as PublishFindings['blocking']) {
          listed.set(f.id, { section, f })
        }
      }
      const postedIds = new Map<string, number>()
      for (const [name, section] of Object.entries(names)) {
        for (const f of on.findings[name as 'blocking'] ?? []) postedIds.set(f.id, section)
      }
      const linked = (a: string, b: string): boolean => {
        const seen = new Set([a])
        const queue = [a]
        while (queue.length > 0) {
          const at = queue.pop() as string
          for (const [x, y] of edges) {
            for (const [p, q] of [
              [x, y],
              [y, x],
            ] as const) {
              if (p === at && !seen.has(q)) {
                seen.add(q)
                queue.push(q)
              }
            }
          }
        }
        return seen.has(b)
      }
      for (const [id, { section, f }] of listed) {
        if (postedIds.has(id)) continue
        checked++
        const keeper = [...postedIds].find(
          ([other, otherSection]) => otherSection <= section && linked(id, other),
        )
        assert.ok(keeper, `round ${round}: ${id} was folded into nothing`)
        if (section !== names['dropped']) {
          // Several posted entries can be linked to one id through a refuted bridge; the one that absorbed it names it.
          const owner = Object.entries(on.findings.folded ?? {}).find(([, members]) =>
            members.some((m) => m.id === f.id),
          )
          assert.ok(owner, `round ${round}: ${id} is not named under any entry`)
          assert.ok(
            postedIds.has(owner[0]) && linked(id, owner[0]),
            `round ${round}: ${id} is named under ${owner[0]}, which is not linked to it`,
          )
        }
      }

      for (const publish of ['draft', 'post'] as const) {
        const run = async (
          foldDuplicates: boolean,
          panel: PanelResult,
          dry: boolean,
          approvalMode: 'strict' | 'lenient',
        ) => {
          const t = build({
            publish,
            foldDuplicates,
            // balanced caps the minors it counts after folding, so only the modes without a cap decide the same
            approvalMode,
            nitDetail: 'full',
            dry,
            approve: eligible,
            outcome: { ...outcomeOf(), panel },
          })
          const step = await t.step()
          const call = t.w.created()[0] ?? t.w.commented()[0]
          if (foldDuplicates && !dry && panel === panels[2]) {
            const text =
              call === undefined ? '' : [call.body, ...call.comments.map((c) => c.body)].join('\n')
            for (const [keeperId, members] of Object.entries(on.findings.folded ?? {})) {
              const keeper = [
                ...on.findings.blocking,
                ...on.findings.nits,
                ...on.findings.questions,
              ].find((f) => f.id === keeperId)
              if (keeper === undefined || call === undefined) continue
              const expected = sentence(outside(keeper, members))
              if (expected !== null) {
                renderedChecks++
                // a comment on the line says it, or the review's text where there is none
                assert.ok(
                  text.includes(expected) ||
                    unlinkedText(text).includes(bodySentence(outside(keeper, members))),
                  `round ${round} ${publish}: ${expected}`,
                )
              }
            }
          }
          if (!dry && step.outcome?.kind === 'approved') approvals++
          return {
            outcome: step.outcome?.kind,
            notification: step.notification && { ...step.notification, counts: null },
            reason: step.note,
            written: t.w.calls.map((c) => c.method),
          }
        }
        for (const mode of ['strict', 'lenient'] as const) {
          assert.deepEqual(
            await run(true, panels[2] as PanelResult, false, mode),
            await run(false, panels[3] as PanelResult, false, mode),
            `round ${round} ${publish} ${mode}`,
          )
          assert.deepEqual(
            await run(true, make(), true, mode),
            await run(false, make(), true, mode),
            `round ${round} ${publish} ${mode} dry`,
          )
        }
      }
    }
    assert.ok(folded > 20, `the panels folded something in ${folded} rounds`)
    assert.ok(renderedChecks > 30, `${renderedChecks} sentences were compared`)
    assert.ok(approvals > 0, 'no approval-eligible round reached an approval')
    assert.ok(checked > 30, `${checked} folded findings were accounted for`)
  })
})

describe('sets of three, six and twelve linked as one problem', () => {
  const files = (n: number) =>
    cleaned(Array.from({ length: n }, (_, i) => finding(`F${i + 1}`, { path: `src/p${i + 1}.ts` })))
  const ids = (list: readonly { id: string }[]) => list.map((f) => f.id)

  for (const n of [3, 6, 12]) {
    it(`folds a star of ${n} (all point at the lowest) into one entry naming the other ${n - 1} places`, () => {
      const star = Array.from({ length: n - 1 }, (_, i): [string, string] => [`F${i + 2}`, 'F1'])
      const out = foldDuplicates({ ...none, blocking: files(n) }, star)
      assert.deepEqual(ids(out.lists.blocking), ['F1'])
      assert.equal(out.folded['F1']?.length, n - 1)
    })

    it(`folds a chain of ${n} (each points at the one before) into one entry`, () => {
      const chain = Array.from({ length: n - 1 }, (_, i): [string, string] => [
        `F${i + 2}`,
        `F${i + 1}`,
      ])
      const out = foldDuplicates({ ...none, blocking: files(n) }, chain)
      assert.deepEqual(ids(out.lists.blocking), ['F1'])
      assert.equal(out.folded['F1']?.length, n - 1)
    })

    it(`leaves a member of ${n} alone when its pointer names a finding that is not there`, () => {
      const star = Array.from({ length: n - 2 }, (_, i): [string, string] => [`F${i + 2}`, 'F1'])
      const out = foldDuplicates({ ...none, blocking: files(n) }, [...star, [`F${n}`, 'F99']])
      assert.deepEqual(ids(out.lists.blocking), ['F1', `F${n}`])
      assert.equal(out.folded['F1']?.length, n - 2)
    })
  }

  it('keeps a major member visible when the lowest-numbered member is a minor', () => {
    const list = cleaned([
      finding('F1', { severity: 'minor', path: 'src/p1.ts' }),
      finding('F2', { severity: 'minor', path: 'src/p2.ts' }),
      finding('F3', { severity: 'major', path: 'src/p3.ts', title: 'the worst place' }),
    ])
    const out = foldDuplicates({ ...none, blocking: list }, pairs(['F2', 'F1'], ['F3', 'F1']))
    assert.deepEqual(ids(out.lists.blocking), ['F3'])
    assert.equal(out.lists.blocking[0]?.severity, 'major')
    assert.deepEqual(ids(out.folded['F3'] ?? []), ['F1', 'F2'])
  })

  it('weighs a set of six as its most serious member: a security member and a major member still count', () => {
    const members = [
      ...Array.from({ length: 4 }, (_, i) =>
        onLens(finding(`F${i + 1}`, { severity: 'minor', path: `src/p${i + 1}.ts` }), 'trace'),
      ),
      onLens(finding('F5', { severity: 'minor', path: 'src/p5.ts' }), 'security'),
      onLens(finding('F6', { severity: 'major', path: 'src/p6.ts' }), 'trace'),
    ]
    let panel = outcomeOf({ kept: members }).panel
    for (let i = 2; i <= 6; i++) panel = link(panel, `F${i}`, 'F1')
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.equal(v.verdict.blocking, 1)
    assert.equal(v.verdict.blockingSecurity, 1)
    assert.equal(v.verdict.blockingMajors, 0)
    assert.equal(v.verdict.blockingMinors, 0)
    assert.deepEqual(
      v.findings.blocking.map((f) => [f.id, f.severity]),
      [['F6', 'major']],
    )
    assert.equal(approvesWithMinors(v.verdict, null), false)

    const withoutSecurity = outcomeOf({
      kept: members.map((m) =>
        m.id === 'F5' ? onLens(finding('F5', { severity: 'minor' }), 'trace') : m,
      ),
    }).panel
    let linked = withoutSecurity
    for (let i = 2; i <= 6; i++) linked = link(linked, `F${i}`, 'F1')
    const w = panelVerdict(linked)
    assert.ok(w.ok)
    assert.equal(w.verdict.blockingMajors, 1, 'the major member holds the entry at major')
    assert.equal(w.verdict.blockingMinors, 0)
  })
})

describe('foldDuplicates: a question is asked on its own', () => {
  const standing = (id: string, over: Partial<Finding> = {}) =>
    cleaned([finding(id, { severity: 'major', line: 11, ...over })])[0]!
  const ids = (list: readonly { id: string }[]) => list.map((f) => f.id)

  it('keeps a question apart from a finding that stands, whichever way the link points', () => {
    for (const link of [pairs(['F1', 'F2']), pairs(['F2', 'F1'])]) {
      const out = foldDuplicates(
        { ...none, blocking: [standing('F2')], questions: [standing('F1', { path: 'src/b.ts' })] },
        link,
      )
      assert.deepEqual(ids(out.lists.blocking), ['F2'])
      assert.deepEqual(ids(out.lists.questions), ['F1'])
      assert.deepEqual(out.folded, {})
    }
    const nit = foldDuplicates(
      { ...none, nits: [standing('F2', { severity: 'nit' })], questions: [standing('F1')] },
      pairs(['F2', 'F1']),
    )
    assert.deepEqual(ids(nit.lists.nits), ['F2'])
    assert.deepEqual(ids(nit.lists.questions), ['F1'])
  })

  it('does not fold a chain question - finding - question: all three stay', () => {
    const out = foldDuplicates(
      {
        ...none,
        blocking: [standing('F2', { path: 'src/b.ts' })],
        questions: [standing('F1'), standing('F3', { path: 'src/c.ts' })],
      },
      pairs(['F1', 'F2'], ['F3', 'F2']),
    )
    assert.deepEqual(ids(out.lists.blocking), ['F2'])
    assert.deepEqual(ids(out.lists.questions), ['F1', 'F3'])
    assert.deepEqual(out.folded, {})
  })

  it('does not fold a question that is the lowest-numbered member of a set into the findings', () => {
    const out = foldDuplicates(
      {
        ...none,
        blocking: [standing('F2', { path: 'src/b.ts' }), standing('F3', { path: 'src/c.ts' })],
        questions: [standing('F1')],
      },
      pairs(['F2', 'F1'], ['F3', 'F1']),
    )
    assert.deepEqual(ids(out.lists.questions), ['F1'])
    assert.deepEqual(
      ids(out.lists.blocking),
      ['F2', 'F3'],
      'the two findings are not linked to each other',
    )
    assert.deepEqual(out.folded, {})
    const together = foldDuplicates(
      {
        ...none,
        blocking: [standing('F2', { path: 'src/b.ts' }), standing('F3', { path: 'src/c.ts' })],
        questions: [standing('F1')],
      },
      pairs(['F2', 'F1'], ['F3', 'F1'], ['F3', 'F2']),
    )
    assert.deepEqual(ids(together.lists.questions), ['F1'])
    assert.deepEqual(ids(together.lists.blocking), ['F2'])
    assert.deepEqual(
      together.folded['F2']?.map((f) => f.id),
      ['F3'],
    )
  })

  it('in a set of six with one question, the five findings fold and the question stays', () => {
    const files = [1, 2, 3, 4, 5].map((n) => standing(`F${n + 1}`, { path: `src/f${n}.ts` }))
    const star = [2, 3, 4, 5, 6].map((n): [string, string] => [`F${n}`, 'F1'])
    const out = foldDuplicates(
      { ...none, blocking: files, questions: [standing('F1', { path: 'src/q.ts' })] },
      [...star, ['F3', 'F2'], ['F4', 'F2'], ['F5', 'F2'], ['F6', 'F2']],
    )
    assert.deepEqual(ids(out.lists.blocking), ['F2'])
    assert.deepEqual(ids(out.lists.questions), ['F1'])
    assert.deepEqual(
      out.folded['F2']?.map((f) => f.id),
      ['F3', 'F4', 'F5', 'F6'],
    )
    assert.equal(out.folded['F1'], undefined)
  })

  it('still folds questions with each other, and a refuted finding follows silently', () => {
    const out = foldDuplicates(
      {
        ...none,
        questions: [standing('F1'), standing('F2', { path: 'src/b.ts' })],
        dropped: [standing('F3', { path: 'src/c.ts' })],
      },
      pairs(['F2', 'F1'], ['F3', 'F1']),
    )
    assert.deepEqual(ids(out.lists.questions), ['F1'])
    assert.deepEqual(ids(out.lists.dropped), [])
    assert.deepEqual(
      out.folded['F1']?.map((f) => f.id),
      ['F2'],
    )
  })

  it('gives the verdict and the Comment the same lists, and the window the same entries', () => {
    const members = [
      finding('F1', { severity: 'major', line: 11 }),
      finding('F2', { severity: 'minor', line: 40, path: 'src/b.ts' }),
    ]
    const made = outcomeOf({
      kept: members,
      agreed: [finding('F3', { severity: 'major', line: 70 })],
    }).panel
    const panel = link(link(made, 'F2', 'F3'), 'F3', 'F1')
    const v = panelVerdict(panel)
    assert.ok(v.ok)
    assert.equal(v.verdict.questions, 1)
    assert.equal(v.verdict.blocking, 2)
    assert.deepEqual(ids(v.findings.questions), ['F3'])
    assert.deepEqual(ids(v.findings.blocking), ['F1', 'F2'])
    assert.equal(v.findings.folded, undefined)
  })
})
