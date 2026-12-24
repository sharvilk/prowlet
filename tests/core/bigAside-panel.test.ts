// Where a big review lets ordinary ones pass, what that leaves unchanged, and what it looks at again afterwards.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { runPanel } from '../../src/core/panel.js'
import type { PanelOptions } from '../../src/core/panel.js'
import { BIG_OPTIONS, WIDE, bigPanel, diffOfFiles, passOf, request } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'

const FILES: Sized[] = [
  ['api/a.ts', 1600, WIDE],
  ['web/b.ts', 1600, WIDE],
  ['tests/a.test.ts', 5],
  ['tests/fixtures/d.json', 5],
]
const plan = JSON.stringify({
  shape: 'parts',
  groups: [
    { name: 'api', files: ['api/a.ts'] },
    { name: 'web', files: ['web/b.ts'] },
  ],
})
const planned = (pass: string): Answer => (pass === 'diagnosis' ? { text: plan } : {})

const effortOf = (args: readonly string[]): string => args[args.indexOf('--effort') + 1] ?? ''

/** Runs the panel; `gaps` holds, for each time the hook was called, the passes run before it. */
async function run(
  options: PanelOptions,
  during: (at: number) => void = () => undefined,
  files: readonly Sized[] = FILES,
  signal?: AbortSignal,
  hook = true,
  answers = planned,
) {
  const names = files.map(([path]) => path)
  const rig = bigPanel(names, answers)
  const gaps: number[] = []
  const result = await runPanel(
    rig.deps,
    { ...request(diffOfFiles(files), names), ...(signal === undefined ? {} : { signal }) },
    {
      ...options,
      ...(hook
        ? {
            standAside: async () => {
              gaps.push(rig.calls.length)
              during(gaps.length - 1)
            },
          }
        : {}),
    },
  )
  return { ...rig, result, gaps, passes: rig.calls.map((c) => passOf(c.prompt)) }
}

describe('where a big review gives way', () => {
  it('between two parts and before the pass across, and nowhere else', async () => {
    const { gaps, passes } = await run(BIG_OPTIONS)
    const group = ['trace', 'correctness', 'intent', 'security']
    assert.deepEqual(passes, ['diagnosis', ...group, ...group, 'lighter', 'skimmed', 'across'])
    assert.deepEqual(
      gaps.map((at) => passes[at]),
      ['trace', 'lighter', 'skimmed', 'across'],
    )
  })

  it('before each deep reading an approval needs', async () => {
    const { gaps, calls } = await run({ ...BIG_OPTIONS, wouldApprove: async () => true })
    const deep = calls.flatMap((call, at) => (effortOf(call.args) === 'xhigh' ? [at] : []))
    // the tie-break runs deep too, but not on these findings; every deep reading has a gap right before it
    const readings = deep.filter((at) => passOf(calls[at]!.prompt) === 'trace')
    assert.ok(readings.length >= 2, String(readings.length))
    for (const at of readings) assert.ok(gaps.includes(at), `no gap before pass ${at}`)
    assert.equal(gaps.length, 4 + readings.length)
  })

  it('gives no gap for a part there is no money to run', async () => {
    const many: Sized[] = Array.from({ length: 12 }, (_, i) => [`m${i}/a.ts`, 1600, WIDE])
    const names = many.map(([path]) => path)
    const groups = names.map((path, i) => ({ name: `g${i}`, files: [path] }))
    const rig = bigPanel(names, (pass) =>
      pass === 'diagnosis'
        ? { text: JSON.stringify({ shape: 'parts', groups }), cost: 0.1 }
        : { cost: 2 },
    )
    const gaps: number[] = []
    const result = await runPanel(rig.deps, request(diffOfFiles(many), names), {
      ...BIG_OPTIONS,
      totalBudgetUsd: 10,
      big: { ...BIG_OPTIONS.big!, budgetUsd: 25 },
      standAside: async () => void gaps.push(rig.calls.length),
    })
    assert.ok(result.ok)
    assert.ok(gaps.length >= 2 && gaps.length < 12, String(gaps))
    for (const [i, at] of gaps.entries()) {
      assert.ok((gaps[i + 1] ?? rig.calls.length) > at, `no pass after the gap at ${at}: ${gaps}`)
    }
  })

  it('never in an ordinary review', async () => {
    const { gaps, result } = await run(BIG_OPTIONS, undefined, [['src/a.ts', 10]])
    assert.ok(result.ok)
    assert.deepEqual(gaps, [])
  })

  it('leaves every pass, its money and the result as they are without it', async () => {
    const options = { ...BIG_OPTIONS, wouldApprove: async () => true }
    const given = await run(options)
    const without = await run(options, undefined, FILES, undefined, false)
    assert.deepEqual(given.calls, without.calls)
    assert.deepEqual(given.result, without.result)
  })

  it('looks at the head again after a gap', async () => {
    let moved = false
    const { result, passes, gaps } = await run(
      { ...BIG_OPTIONS, headMoved: async () => (moved ? 'f'.repeat(40) : null) },
      () => {
        moved = true
      },
    )
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'head-moved')
    assert.equal(passes.length, gaps[0], 'no pass after the gap')
  })

  it('pays for no deep reading when the head moved in the gap before it', async () => {
    let moved = false
    const { result, calls, gaps } = await run(
      {
        ...BIG_OPTIONS,
        wouldApprove: async () => true,
        headMoved: async () => (moved ? 'f'.repeat(40) : null),
      },
      (at) => {
        if (at === 4) moved = true
      },
      FILES,
      undefined,
      true,
      // past half of the money the head is no longer asked about between passes, so only the gap's own look can see it
      (pass) => ({ cost: 2, ...planned(pass) }),
    )
    assert.ok(result.ok)
    assert.equal(result.panel.deepTrace, 'failed')
    assert.equal(gaps.length, 5, 'no further reading, so no further gap')
    const deep = calls.slice(gaps[4]).filter((c) => effortOf(c.args) === 'xhigh')
    assert.deepEqual(deep, [])
  })

  const stops: [string, Partial<PanelOptions>, number][] = [
    ['between parts', {}, 0],
    ['before the pass across', {}, 3],
    ['before a deep reading', { wouldApprove: async () => true }, 4],
  ]
  for (const [name, options, gap] of stops) {
    it(`ends as stopped when a stop came in a gap ${name}`, async () => {
      const stop = new AbortController()
      const names = FILES.map(([path]) => path)
      const rig = bigPanel(names, planned)
      // as the process port does: a run started under a stop that was asked for ends as aborted
      const processes: typeof rig.deps.processes = {
        async run(file, args, started) {
          const ran = await rig.deps.processes.run(file, args, started)
          return stop.signal.aborted ? { ...ran, aborted: true } : ran
        },
      }
      let gaps = 0
      let after = 0
      const result = await runPanel(
        { ...rig.deps, processes },
        { ...request(diffOfFiles(FILES), names), signal: stop.signal },
        {
          ...BIG_OPTIONS,
          ...options,
          standAside: async () => {
            if (gaps++ === gap) {
              after = rig.calls.length
              stop.abort()
            }
          },
        },
      )
      assert.ok(!result.ok, name)
      assert.equal(result.failure.kind, 'aborted')
      assert.ok(rig.calls.length <= after + 1)
    })
  }
})

describe('a big review of a pull request merged meanwhile', () => {
  it('pays for no deep reading when it was merged in the gap before it', async () => {
    let merged = false
    const { result, calls, gaps } = await run(
      {
        ...BIG_OPTIONS,
        wouldApprove: async () => true,
        pullEnded: async () => (merged ? 'merged' : null),
      },
      (at) => {
        if (at === 4) merged = true
      },
    )
    assert.ok(result.ok)
    assert.equal(gaps.length, 5)
    assert.deepEqual(
      calls.slice(gaps[4]).filter((c) => effortOf(c.args) === 'xhigh'),
      [],
    )
  })

  it('opens nothing with a top-up that only an approval needs, and keeps one set to always run', async () => {
    const unread = (pass: string): Answer =>
      pass === 'lighter' || pass === 'top-up' ? { reads: [] } : planned(pass)
    for (const [topup, merged, expected] of [
      ['for_approval', false, true],
      ['for_approval', true, false],
      ['always', true, true],
    ] as const) {
      const { passes } = await run(
        { ...BIG_OPTIONS, topup, pullEnded: async () => (merged ? 'merged' : null) },
        undefined,
        FILES,
        undefined,
        false,
        unread,
      )
      assert.equal(passes.includes('top-up'), expected, `${topup}, merged ${merged}`)
    }
  })
})
