import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { declarationsOf } from '../../src/core/bigDeclarations.js'
import { bigFacts } from '../../src/core/bigFacts.js'
import { GROUP_CHARS, planBig } from '../../src/core/bigPlan.js'
import { runPanel } from '../../src/core/panel.js'
import type { PanelOptions, PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { BIG_OPTIONS, WIDE, added, bigPanel, passOf, request, review } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'
import { HEAD, build } from '../publishStepRig.js'

const panelOf = (result: PanelReviewResult): PanelResult => {
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}
const passes = (calls: { prompt: string }[]): string[] => calls.map((c) => passOf(c.prompt))
const budgetOf = (call: { args: readonly string[] }): number =>
  Number(call.args[call.args.indexOf('--max-budget-usd') + 1])

const TWO: Sized[] = [
  ['api/a.ts', 1600, WIDE],
  ['web/b.ts', 1600, WIDE],
]
const many = (n: number): Sized[] =>
  Array.from({ length: n }, (_, i): Sized => [`area${i}/f.ts`, 1600, WIDE])
const isWeb = (prompt: string): boolean => /\+\+\+ b\/web\/b\.ts/.test(prompt)

const finding = {
  id: 'f1',
  severity: 'major',
  category: 'correctness',
  path: 'api/a.ts',
  line: 3,
  title: 'the old name is still sent',
  body: 'it was renamed',
}
const found: Answer = { text: JSON.stringify({ findings: [finding] }) }

/** A large file whose one removed line comes after more added text than a pass takes. */
const cutDiff = (removed: string): string => {
  const path = 'src/server.ts'
  return `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1,0 +1,1900 @@
${Array(1900)
  .fill(`+const filler = "${'y'.repeat(130)}"`)
  .join('\n')}
@@ -5000,2 +1950,1 @@
-${removed}
   handler()
`
}

const LOW_BAR: PanelOptions = {
  ...BIG_OPTIONS,
  big: { minLines: 100, minFiles: 100, budgetUsd: 30 },
}

async function reviewDiff(diff: string, paths: string[], options = LOW_BAR) {
  const rig = bigPanel(paths)
  return { ...rig, result: await runPanel(rig.deps, request(diff, paths), options) }
}

describe('every changed line of a big pull request reaches a pass, or it is not approved', () => {
  it('splits a diff too long for one pass, so a removed line past the cut is still shown', async () => {
    const diff = cutDiff('  requireAdmin(user) // REMOVED_GUARD')
    assert.ok(diff.length > GROUP_CHARS)
    const { calls, result } = await reviewDiff(diff, ['src/server.ts'])
    assert.ok(calls.some((c) => c.prompt.includes('REMOVED_GUARD')))
    assert.equal(panelOf(result).big?.hold, null)
  })

  it('is not approved when a line is too long to be shown whole', async () => {
    const { result } = await reviewDiff(cutDiff('z'.repeat(GROUP_CHARS + 10)), ['src/server.ts'])
    assert.equal(panelOf(result).big?.hold, 'big_lines')
  })
})

describe('a big pull request of tests only', () => {
  const files: Sized[] = [
    ['tests/a.test.ts', 1600, WIDE],
    ['tests/b.test.ts', 1600, WIDE],
    ['tests/c.test.ts', 5],
  ]
  it('traces them and checks their intent beside the lighter pass, and may be approved', async () => {
    const { calls, result } = await review(files)
    assert.ok(passes(calls).includes('trace'))
    assert.ok(passes(calls).includes('intent'))
    assert.ok(passes(calls).includes('lighter'))
    assert.equal(panelOf(result).big?.hold, null)
  })
})

describe('the reason a big pull request is not approved', () => {
  const holds: [string, string, PanelOptions, (pass: string, prompt: string) => Answer][] = [
    ['the trace is off', 'big_trace_off', { ...BIG_OPTIONS, trace: false }, () => ({})],
    [
      'the trace of a group failed',
      'big_pass_failed',
      BIG_OPTIONS,
      (pass, prompt) => (pass === 'trace' && isWeb(prompt) ? { over: { timedOut: true } } : {}),
    ],
    [
      'the pass across failed',
      'big_across',
      BIG_OPTIONS,
      (pass) => (pass === 'across' ? { over: { timedOut: true } } : {}),
    ],
    [
      'the cross-examination failed',
      'big_checks',
      BIG_OPTIONS,
      (pass) => (pass === 'across' ? found : pass === 'cross' ? { text: 'no' } : {}),
    ],
    [
      'the verifier failed',
      'big_checks',
      BIG_OPTIONS,
      (pass) => (pass === 'across' ? found : pass === 'verifier' ? { text: 'no' } : {}),
    ],
  ]
  for (const [when, why, options, reply] of holds) {
    it(`is its own when ${when}`, async () => {
      const { result } = await review(TWO, options, reply)
      assert.equal(panelOf(result).big?.hold, why)
    })
  }

  it('is that the recorded data was not looked at, when the glance fails', async () => {
    const { result } = await review([...TWO, ['tests/fixtures/d.json', 3]], BIG_OPTIONS, (pass) =>
      pass === 'skimmed' ? { over: { timedOut: true } } : {},
    )
    const big = panelOf(result).big!
    assert.equal(big.hold, 'big_skim')
    assert.match(
      big.lines[0]!,
      /1 file of recorded data, lock files or installed packages not looked at/,
    )
    assert.equal(big.partial, 2)
  })
})

describe('the money of a big pull request', () => {
  it('ends only the pass that spent its share: the group goes on', async () => {
    const { calls, result } = await review(TWO, BIG_OPTIONS, (pass) =>
      pass === 'trace' ? { subtype: 'error_max_budget_usd', cost: 1.9, reads: [] } : {},
    )
    assert.equal(passes(calls).filter((p) => p === 'correctness').length, 2)
    assert.equal(panelOf(result).big?.hold, 'big_pass_failed')
  })

  it('ends a group once its own money is gone', async () => {
    const { calls } = await review(TWO, BIG_OPTIONS, (pass, prompt) =>
      pass === 'trace' && !isWeb(prompt) ? { cost: 5 } : {},
    )
    const own = calls.filter((c) => !isWeb(c.prompt.split('This pull request is large')[0]!))
    assert.deepEqual(
      passes(own).filter((p) => p !== 'diagnosis' && p !== 'across' && p !== 'trace'),
      [],
    )
  })

  it('divides what is left over the parts still to run, with at least $6 each', async () => {
    const { calls } = await review(many(20), {
      ...BIG_OPTIONS,
      totalBudgetUsd: null,
      big: { ...BIG_OPTIONS.big!, budgetUsd: 30 },
    })
    const traces = calls.filter((c) => passOf(c.prompt) === 'trace')
    // $22.50 is for the parts; a twentieth is under the least share, so the trace has its weight of $6.
    assert.equal(budgetOf(traces[0]!), 2.18)
  })

  it('starts no new group with less than $6 left, and says why in the posted review', async () => {
    const { result } = await review(many(30), BIG_OPTIONS, (pass) =>
      pass === 'trace' ? { cost: 4.5 } : {},
    )
    const panel = panelOf(result)
    assert.equal(panel.big?.outOfMoney, true)
    assert.equal(panel.big?.hold, 'big_not_reached')
    // Four groups at $4.50 leave less than $6 for a fifth.
    assert.equal(panel.big?.notReached.length, 26)
    assert.ok(result.ok)
    const t = build({
      publish: 'post',
      outcome: { panel: { ...panel, head: HEAD }, diff: result.diff },
    })
    await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.match(body, /money set by `big_review_budget_usd` ran out:/)
    assert.match(body, /^and 14 more folders$/m)
  })

  it('gives the glance $0.30 from what is set aside when the parts used up theirs', async () => {
    const { calls, result } = await review(
      [...TWO, ['tests/fixtures/d.json', 3]],
      BIG_OPTIONS,
      (pass) => (pass === 'trace' ? { cost: 25 } : {}),
    )
    const glance = calls.find((c) => passOf(c.prompt) === 'skimmed')
    assert.ok(glance, passes(calls).join(' '))
    assert.equal(budgetOf(glance), 0.3)
    // Only the glance may: the group that had no money is still not started.
    assert.deepEqual(panelOf(result).big?.notReached, ['web/b.ts'])
  })

  it('says the money ran out when it was only the glance that could not run', async () => {
    const { result } = await review(
      [...TWO, ['tests/fixtures/d.json', 3]],
      BIG_OPTIONS,
      (pass, prompt) => (pass === 'trace' && isWeb(prompt) ? { cost: 29.8 } : {}),
    )
    const panel = panelOf(result)
    assert.deepEqual(panel.big?.notReached, [])
    assert.ok(result.ok)
    const t = build({
      publish: 'post',
      outcome: { panel: { ...panel, head: HEAD }, diff: result.diff },
    })
    await t.step()
    assert.match(t.w.commented()[0]?.body ?? '', /money set by `big_review_budget_usd` ran out/)
  })

  it('is a budget failure when no part finished for lack of money', async () => {
    const { result } = await review([...TWO, ['tests/fixtures/d.json', 3]], BIG_OPTIONS, (pass) =>
      pass === 'diagnosis' || pass === 'skimmed' || pass === 'across'
        ? {}
        : { subtype: 'error_max_budget_usd', reads: [] },
    )
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'budget')
  })
})

describe('a pass of a group that timed out and reported no cost', () => {
  it('is charged its own share of the group, never more', async () => {
    const { result } = await review(TWO, BIG_OPTIONS, (pass, prompt) =>
      pass === 'trace' && isWeb(prompt) ? { over: { timedOut: true, stdout: '' } } : {},
    )
    const traces = panelOf(result).passRecords.filter((r) => r.pass === 'trace')
    assert.equal(traces.length, 2)
    // The web group is capped at $5 and the trace's weight in it is 4 of 11.
    assert.equal(traces[1]!.costUsd, 1.82)
  })
})

describe('a second review of the same commit', () => {
  it('starts with what the first did not reach', async () => {
    const options: PanelOptions = {
      ...BIG_OPTIONS,
      big: { ...BIG_OPTIONS.big!, first: ['web/b.ts'] },
    }
    const { calls } = await review(TWO, options)
    assert.ok(isWeb(calls[1]!.prompt))
  })
})

describe('when Claude stops answering part way through', () => {
  const THREE: Sized[] = [...TWO, ['zed/c.ts', 1600, WIDE], ['tests/fixtures/d.json', 3]]
  const dead: Answer = { over: { exit: { code: 1, signal: null } } }
  const stops = (pass: string, prompt: string): Answer =>
    pass !== 'across' && pass !== 'diagnosis' && isWeb(prompt) ? dead : {}

  it('keeps what was read, runs the pass across and the checks, and never approves', async () => {
    const { calls, result } = await review(THREE, BIG_OPTIONS, (pass, prompt) =>
      pass === 'across' ? found : stops(pass, prompt),
    )
    const panel = panelOf(result)
    // One group of four, three failed passes, and no part or glance started after them.
    assert.deepEqual(passes(calls).slice(0, 8), [
      'diagnosis',
      'trace',
      'correctness',
      'intent',
      'security',
      'trace',
      'correctness',
      'intent',
    ])
    assert.deepEqual(passes(calls).slice(8, 10), ['across', 'cross'])
    assert.equal(panel.big?.hold, 'big_stopped')
    assert.deepEqual(panel.big?.notReached, ['web/b.ts', 'zed/c.ts'])
    assert.equal(panel.big?.outOfMoney, false)
    assert.match(panel.big!.lines.join(' '), /Claude stopped answering part way/)
    assert.ok(result.ok)
    const t = build({
      publish: 'post',
      approve: true,
      outcome: { panel: { ...panel, head: HEAD }, diff: result.diff },
    })
    await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.match(body, /Claude stopped answering part way/)
    assert.match(body, /^- `web\/`: 1 of 1 files not read\n- `zed\/`: 1 of 1 files not read$/m)
  })

  it('still ends the review for a usage limit', async () => {
    const limit: Answer = {
      over: { exit: { code: 1, signal: null } },
      subtype: 'error_during_execution',
      text: 'Claude AI usage limit reached|1900000000',
    }
    const { result } = await review(THREE, BIG_OPTIONS, (pass, prompt) =>
      pass !== 'diagnosis' && isWeb(prompt) ? limit : {},
    )
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'usage-limit')
  })
})

describe('the groups', () => {
  it('are never many more than folders would give, however the diagnosis cuts them', () => {
    const paths = Array.from({ length: 90 }, (_, i) => `src/f${i}.ts`)
    const files = bigFacts(`${paths.map((p) => added(p, 2)).join('\n')}\n`, paths)
    const groups = paths.map((p) => ({ name: p, files: [p] }))
    const plan = planBig(files, { shape: 'parts', groups, closer: [] })
    assert.ok(plan.groups.length <= 4, String(plan.groups.length))
    assert.equal(plan.groups.flatMap((g) => g.files).length, 90)
  })

  it('tells the diagnosis the size to aim for', async () => {
    const { calls } = await review(TWO)
    assert.match(calls[0]!.prompt, /Aim for groups of about 100000 to 200000 characters/)
  })
})

describe('what a big review says was read', () => {
  it('counts deleted files and binaries apart, and only groups that ran', async () => {
    const gone = `diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
--- a/src/old.ts
+++ /dev/null
@@ -1,1 +0,0 @@
-x
`
    const image = `diff --git a/assets/x.png b/assets/x.png
new file mode 100644
Binary files /dev/null and b/assets/x.png differ
`
    const diff = `${added('src/a.ts', 150)}\n${gone}${image}`
    const { result } = await reviewDiff(diff, ['src/a.ts', 'src/old.ts', 'assets/x.png'])
    const line = panelOf(result).big!.lines[0]!
    assert.match(
      line,
      /1 file read in full in 1 group, 1 deleted file, 1 image or other binary not opened\./,
    )
  })
})

describe('the passes of their own', () => {
  it('open what a group left unread', async () => {
    const { calls } = await review(TWO, BIG_OPTIONS, (pass) =>
      pass === 'top-up' ? {} : { reads: [] },
    )
    assert.equal(passes(calls).filter((p) => p === 'top-up').length, 2)
  })

  it('give the pass across the findings, the names each group changes, and an introduction of its own', async () => {
    const files: Sized[] = [
      ['api/a.ts', 1600, `export function sendOrder() {} // ${WIDE}`],
      ['web/b.ts', 1600, WIDE],
    ]
    const { calls } = await review(files, BIG_OPTIONS, (pass) =>
      pass === 'correctness' ? found : {},
    )
    const across = calls.find((c) => passOf(c.prompt) === 'across')!.prompt
    assert.match(across, /You are given no diff/)
    assert.doesNotMatch(across, /The diff above/)
    assert.match(across, /"added":\["sendOrder"\]/)
    assert.match(across, /the old name is still sent/)
  })

  it('give the lighter and across passes what a finder is given, and a judge none of it', async () => {
    const rig = bigPanel(['api/a.ts', 'tests/a.test.ts'])
    const diff = `${added('api/a.ts', 3000, WIDE)}\n${added('tests/a.test.ts', 3)}\n`
    await runPanel(
      rig.deps,
      {
        ...request(diff, ['api/a.ts', 'tests/a.test.ts']),
        reviewMd: { text: 'CHECK_TOTALS', truncated: false },
      },
      BIG_OPTIONS,
    )
    for (const pass of ['lighter', 'across']) {
      assert.match(rig.calls.find((c) => passOf(c.prompt) === pass)!.prompt, /CHECK_TOTALS/, pass)
    }
  })
})

describe('the names a part of a diff declares', () => {
  it('reads added, removed, edited and enclosing names and a rename', () => {
    const section = `diff --git a/src/a.ts b/src/b.ts
rename from src/a.ts
rename to src/b.ts
--- a/src/a.ts
+++ b/src/b.ts
@@ -1,4 +1,4 @@ export class Orders {
-export function total(a) {
+export function total(a, b) {
-export const RATE = 1
+export type Rate = number
+  const local = 1
`
    const [file] = bigFacts(section, ['src/b.ts'])
    assert.deepEqual(declarationsOf(file!), {
      file: 'src/b.ts',
      renamedFrom: 'src/a.ts',
      added: ['Rate'],
      removed: ['RATE'],
      changed: ['total', 'Orders'],
    })
  })
})
