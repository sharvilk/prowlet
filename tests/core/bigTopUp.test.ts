import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { runPanel } from '../../src/core/panel.js'
import type { PanelOptions, PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { BIG_OPTIONS, WIDE, bigPanel, listedFiles, passOf, request, review } from '../bigRig.js'
import type { Answer, Call, Sized } from '../bigRig.js'

const panelOf = (result: PanelReviewResult): PanelResult => {
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}

/** `parts` folders of `files` files, each folder a group of its own. */
const folders = (parts: number, files: number, lines: number): Sized[] =>
  Array.from({ length: parts }, (_, p) =>
    Array.from({ length: files }, (_, f): Sized => [`g${p}/f${f + 10}.ts`, lines]),
  ).flat()
const planOf = (files: readonly Sized[]): string => {
  const names = [...new Set(files.map(([path]) => path.split('/')[0]!))]
  return JSON.stringify({
    shape: 'parts',
    groups: names.map((name) => ({
      name,
      files: files.map(([path]) => path).filter((path) => path.startsWith(`${name}/`)),
    })),
  })
}
const withBudget = (budgetUsd: number): PanelOptions => ({
  ...BIG_OPTIONS,
  totalBudgetUsd: null,
  big: { ...BIG_OPTIONS.big!, budgetUsd },
})
const listsIn = (calls: readonly Call[]): string[][] =>
  calls.filter((call) => passOf(call.prompt) === 'top-up').map((call) => listedFiles(call.prompt))
/** The passes of the parts open nothing and cost `partUsd`; a list opens all it is given. */
const priced =
  (files: readonly Sized[], partUsd: number, listUsd = 0.2) =>
  (pass: string): Answer => {
    if (pass === 'diagnosis') return { text: planOf(files) }
    if (pass === 'top-up') return { cost: listUsd }
    return pass === 'across' ? { reads: [] } : { reads: [], cost: partUsd }
  }

describe('the lists of a large review run after every part', () => {
  const files = folders(6, 40, 30)

  it('takes no money from a later part: every file is reached', async () => {
    const { calls, result } = await review(files, withBudget(30), priced(files, 0.7))
    assert.deepEqual(panelOf(result).big?.notReached, [])
    const passes = calls.map((call) => passOf(call.prompt))
    assert.ok(passes.includes('top-up'))
    assert.ok(passes.indexOf('top-up') > passes.lastIndexOf('correctness'), passes.join())
    assert.ok(passes.indexOf('top-up') > passes.indexOf('across'), passes.join())
  })

  it('runs none when a file was not reached, unless the top-up is set to always run', async () => {
    const short = await review(files, withBudget(10), priced(files, 0.7))
    assert.ok((panelOf(short.result).big?.notReached.length ?? 0) > 0)
    assert.equal(listsIn(short.calls).length, 0)
    const always = await review(files, { ...withBudget(10), topup: 'always' }, priced(files, 0.7))
    assert.ok(listsIn(always.calls).length > 0)
  })

  it('runs none for an approval that a pass that did not finish already rules out', async () => {
    const two = folders(2, 40, 80)
    const untraced = { ...withBudget(30), trace: false }
    const { calls: without } = await review(two, untraced, priced(two, 0.1))
    assert.equal(listsIn(without).length, 0)
    for (const failing of ['security', 'across']) {
      const lists = async (topup: 'for_approval' | 'always'): Promise<number> => {
        let failed = false
        const { calls } = await review(two, { ...withBudget(30), topup }, (pass) => {
          if (pass === 'diagnosis') return { text: planOf(two) }
          if (pass === failing && !failed) {
            failed = true
            return { text: 'not json' }
          }
          return pass === 'top-up' ? {} : { reads: [] }
        })
        assert.ok(failed, failing)
        return listsIn(calls).length
      }
      assert.equal(await lists('for_approval'), 0, failing)
      assert.ok((await lists('always')) > 0, failing)
    }
  })

  it('goes on to a later part that holds another piece of the file left unread', async () => {
    // one file of 300,000 characters in three hunks: a part for each piece
    const hunk = (at: number): string[] => [
      `@@ -${at},0 +${at},500 @@`,
      ...Array.from({ length: 500 }, (_, i) => `+${'x'.repeat(200)}${i}`),
    ]
    const files = ['g0/big.ts']
    const diff = [
      'diff --git a/g0/big.ts b/g0/big.ts',
      '--- a/g0/big.ts',
      '+++ b/g0/big.ts',
      ...[1, 600, 1200].flatMap(hunk),
      '',
    ].join('\n')
    const { deps, calls } = bigPanel(files, (pass, prompt) => {
      if (pass === 'diagnosis') return { text: planOf([['g0/big.ts', 1500]]) }
      if (pass === 'top-up') return {}
      // the first part spends all it may, so its own list has nothing left
      const first = pass !== 'across' && prompt.includes('@@ -1,0 +1,500')
      return { reads: [], cost: first ? 0.5 : 0.01 }
    })
    const result = await runPanel(deps, request(diff, files), {
      ...BIG_OPTIONS,
      totalBudgetUsd: 2,
      big: { ...BIG_OPTIONS.big!, budgetUsd: 30, minLines: 1000 },
    })
    assert.equal(listsIn(calls).length, 1)
    assert.equal(panelOf(result).big?.hold, null)
  })

  it('starts no other part once one stays unread, unless it is set to always run', async () => {
    const two = folders(2, 40, 80)
    const asked = async (topup: 'for_approval' | 'always'): Promise<Set<string | undefined>> => {
      const { calls } = await review(two, { ...withBudget(30), topup }, (pass, prompt) => {
        if (pass === 'diagnosis') return { text: planOf(two) }
        if (pass !== 'top-up') return { reads: [] }
        // the first part's lists fail, twice in a row
        return listedFiles(prompt)[0]?.startsWith('g0/') === true ? { text: 'not json' } : {}
      })
      return new Set(
        listsIn(calls)
          .flat()
          .map((path) => path.split('/')[0]),
      )
    }
    assert.deepEqual([...(await asked('for_approval'))], ['g0'])
    assert.deepEqual([...(await asked('always'))], ['g0', 'g1'])
  })

  it('gives each part its share of what the parts left, within the limit of one review', async () => {
    const two: Sized[] = [
      ['g0/a.ts', 1600, WIDE],
      ['g1/b.ts', 1600, WIDE],
    ]
    const capOfFirst = async (options: PanelOptions): Promise<number> => {
      const { calls } = await review(two, options, priced(two, 0.5))
      const args = calls.find((call) => passOf(call.prompt) === 'top-up')!.args
      return Number(args[args.indexOf('--max-budget-usd') + 1])
    }
    // 22.50 for the parts, less their eight passes: half for each part, and half of that for its one list
    assert.equal(await capOfFirst(withBudget(30)), 4.62)
    // `review_budget_usd` = 5: the part's passes spent 2.00 of it
    assert.equal(await capOfFirst({ ...BIG_OPTIONS, big: withBudget(30).big! }), 1.5)
  })

  it('starts no list after the first once the checks would be left too little', async () => {
    const one = folders(1, 40, 80)
    const { calls } = await review(one, withBudget(3), priced(one, 0.3))
    // 1.80 is left of 3: after one list, less than what the checks may need
    assert.equal(listsIn(calls).length, 1)
    const roomy = await review(one, withBudget(30), priced(one, 0.3))
    assert.equal(listsIn(roomy.calls).length, 5)
  })
})

describe('a list of a large review that fails', () => {
  const files = folders(1, 8, 400)

  it('does not rule out the approval once every file is read', async () => {
    let lists = 0
    const { result } = await review(files, withBudget(30), (pass) => {
      if (pass === 'diagnosis') return { text: planOf(files) }
      if (pass === 'top-up') return lists++ === 0 ? { over: { timedOut: true } } : {}
      return { reads: [] }
    })
    assert.equal(lists, 2)
    const panel = panelOf(result)
    assert.equal(panel.coverage.filesCovered.length, 8)
    assert.equal(panel.big?.hold, null)
  })

  it('leaves money to ask again when it was the last of its part and timed out', async () => {
    let lists = 0
    const { result } = await review(files, BIG_OPTIONS, (pass) => {
      if (pass === 'diagnosis') return { text: planOf(files) }
      // a pass that timed out reports no cost, so it is charged all it was given
      if (pass === 'top-up') {
        return lists++ === 0 ? { over: { timedOut: true, stdout: '' } } : {}
      }
      return { reads: [] }
    })
    assert.equal(lists, 2)
    assert.equal(panelOf(result).coverage.filesCovered.length, 8)
  })
})

describe('a list of a large review that lost a finding', () => {
  const files = folders(1, 8, 400)
  const lost = { id: 'f1', severity: 'blocker', category: 'security', title: 't', body: 'b' }
  const lossy = JSON.stringify({ findings: [{ ...lost, path: 'g0/f10.ts', line: 'two' }] })

  it('is the last one paid for, in a reading for an approval', async () => {
    const options = { ...withBudget(30), wouldApprove: async () => true }
    const { calls, result } = await review(files, options, (pass) => {
      if (pass === 'diagnosis') return { text: planOf(files) }
      return pass === 'top-up' ? { text: lossy } : { reads: [] }
    })
    assert.equal(listsIn(calls).length, 1)
    // the files it was to open stay unopened, which holds the approval
    assert.equal(panelOf(result).big?.hold, 'big_unopened')
  })
})

describe('a file of one part that a later part opens', () => {
  const files: Sized[] = [
    ['g0/f10.ts', 1600, WIDE],
    ['h/a.ts', 800, WIDE],
    ['h/b.ts', 800, WIDE],
  ]

  it('ends no reading of the others', async () => {
    const { calls, result } = await review(files, withBudget(30), (pass, prompt) => {
      if (pass === 'diagnosis') return { text: planOf(files) }
      if (pass === 'top-up') return {}
      // the second part's passes open the first part's file and nothing of their own
      return { reads: /^\+\+\+ b\/h\//m.test(prompt) ? ['g0/f10.ts'] : [] }
    })
    assert.deepEqual(listsIn(calls).flat().sort(), ['h/a.ts', 'h/b.ts'])
    assert.equal(panelOf(result).coverage.filesCovered.length, 3)
  })
})
