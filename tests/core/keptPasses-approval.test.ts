// What a review that takes kept passes must still do before it can approve, and what taking a pass must not change:
// the reading an approval needs, the files the kept plan was made without, the money and the stops.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { PanelOptions, PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { RECORDED_PRINT_LIMIT } from '../fixtures/usageLimit.js'
import { DAY, OTHER, ROOMY, THREE, keptStore, label, planFor, sha, turn } from '../keptRig.js'
import type { Kept, Turn } from '../keptRig.js'
import { WIDE, passOf } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'

const panelOf = (result: PanelReviewResult): PanelResult => {
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}
const failureOf = (result: PanelReviewResult) => {
  assert.ok(!result.ok, JSON.stringify(result))
  return result
}

const blocker = (path: string): string =>
  JSON.stringify({
    findings: [
      {
        id: 'f1',
        severity: 'blocker',
        category: 'correctness',
        path,
        line: 1,
        title: 'the caller breaks',
        body: 'it calls what the change removed',
      },
    ],
  })

const LIMIT: Answer = { over: RECORDED_PRINT_LIMIT }
const approving: PanelOptions = {
  ...ROOMY,
  wouldApprove: async ({ panel }) => panel.blocking.length === 0,
}
const DEEP: PanelOptions = { ...approving, traceEffort: 'xhigh' }
/** A search of the whole checkout, which is not compared between commits. */
const SEARCHED: Answer = { searches: [{ name: 'Grep', input: { pattern: 'gone' } }] }
const altered = (name: string): Sized[] =>
  THREE.map(([path, lines, text]): Sized =>
    path === name ? [path, lines, `${text}y`] : [path, lines, text ?? WIDE],
  )

let kept: Kept
beforeEach(async () => (kept = await keptStore()))
afterEach(() => kept.close())

describe('a trace taken from an earlier commit', () => {
  const first = () =>
    turn(kept, {
      options: DEEP,
      reply: (_pass, prompt) => (label(prompt) === 'trace c' ? LIMIT : SEARCHED),
    })

  it('is not the reading an approval needs: that part is read again before one', async () => {
    await first()
    const second = await turn(kept, {
      files: altered('c/f.ts'),
      commit: sha(2),
      messages: ['one', 'two'],
      changed: ['c/f.ts'],
      options: DEEP,
      reply: (_pass, prompt) =>
        // only a trace that reads part a at this commit sees what it now calls
        label(prompt) === 'trace a' ? { text: blocker('a/f.ts') } : {},
    })
    // the two taken traces are read again after the pass across; the third part's was run here
    assert.deepEqual(
      second.passes.filter((pass) => pass.startsWith('trace')),
      ['trace c', 'trace a', 'trace b'],
    )
    assert.equal(panelOf(second.result).blocking.length, 1)
  })

  it('is that reading when it ran on the commit under review', async () => {
    await first()
    const second = await turn(kept, { options: DEEP })
    assert.deepEqual(
      second.passes.filter((pass) => pass.startsWith('trace')),
      ['trace c'],
    )
  })
})

describe('the reading of a kept part before an approval', () => {
  const effortsOf = async (over: Partial<PanelOptions>): Promise<(string | undefined)[]> => {
    const options = { ...approving, ...over }
    await turn(kept, { options, reply: (pass) => (pass === 'across' ? LIMIT : {}) })
    const run = await turn(kept, {
      files: altered('c/f.ts'),
      commit: sha(2),
      messages: ['one', 'two'],
      changed: ['c/f.ts'],
      options,
    })
    return run.calls
      .filter((call) => label(call.prompt) === 'trace a')
      .map(({ args }) => args[args.indexOf('--effort') + 1])
  }

  it('is as deep as the first trace would have been, when that is deeper than an approval asks', async () => {
    assert.deepEqual(await effortsOf({ traceEffort: 'max', approvalTraceEffort: 'xhigh' }), ['max'])
  })

  it('is as deep as an approval asks otherwise', async () => {
    assert.deepEqual(await effortsOf({ traceEffort: 'medium', approvalTraceEffort: 'xhigh' }), [
      'xhigh',
    ])
  })
})

describe('files the kept plan was made without', () => {
  const RECORDED = 'tests/fixtures/customers.json'
  const BEFORE: Sized[] = [
    ['a/f.ts', 1600, WIDE],
    ['b/f.ts', 1600, WIDE],
    ['tests/fixtures/one.json', 50],
  ]
  const AFTER: Sized[] = [...BEFORE, [RECORDED, 40]]
  const plan = (closer: readonly string[]): string =>
    JSON.stringify({ ...JSON.parse(planFor(BEFORE.slice(0, 2))), closer })
  const stopped = () =>
    turn(kept, {
      files: BEFORE,
      reply: (pass) => (pass === 'diagnosis' ? { text: plan([]) } : pass === 'across' ? LIMIT : {}),
    })
  const second = (answer: Answer) =>
    turn(kept, {
      files: AFTER,
      commit: sha(2),
      changed: [RECORDED],
      reply: (pass) => (pass === 'diagnosis' ? answer : pass === 'across' ? LIMIT : {}),
    })

  it('asks the diagnosis again, and reads closer what it asks of those files only', async () => {
    await stopped()
    const run = await second({ text: plan([RECORDED, 'tests/fixtures/one.json']) })
    assert.equal(run.passes[0], 'diagnosis')
    const read = run.calls.filter((call) => passOf(call.prompt) === 'correctness')
    assert.ok(read.some((call) => call.prompt.includes(`+++ b/${RECORDED}`)))
    // the old file's level was said when the plan was made
    assert.ok(!read.some((call) => call.prompt.includes('+++ b/tests/fixtures/one.json')))
  })

  it('takes the order of the new answer when not every recording asked for has room', async () => {
    const old: Sized = ['tests/fixtures/z_old.json', 1400, WIDE]
    const added: Sized = ['tests/fixtures/a_new.json', 1400, WIDE]
    const files = [...BEFORE.slice(0, 2), old]
    const readOf = async (closer: string[], over: Partial<Turn>) => {
      const run = await turn(kept, {
        reply: (pass) =>
          pass === 'diagnosis' ? { text: plan(closer) } : pass === 'across' ? LIMIT : {},
        ...over,
      })
      return [old[0], added[0]].filter((path) =>
        run.calls.some(
          ({ prompt }) => passOf(prompt) === 'correctness' && prompt.includes(`+++ b/${path}`),
        ),
      )
    }
    assert.deepEqual(await readOf([old[0]], { files }), [old[0]])
    const next = { files: [...files, added], commit: sha(2), changed: [added[0]] }
    assert.deepEqual(await readOf([added[0], old[0]], next), [added[0]])
  })

  it('keeps the closer read of an old recording the new answer does not name', async () => {
    const old: Sized = ['tests/fixtures/z_old.json', 40]
    const files = [...BEFORE.slice(0, 2), old]
    const reply =
      (closer: string[]) =>
      (pass: string): Answer =>
        pass === 'diagnosis' ? { text: plan(closer) } : pass === 'across' ? LIMIT : {}
    await turn(kept, { files, reply: reply([old[0]]) })
    const run = await turn(kept, {
      files: [...files, [RECORDED, 40]],
      commit: sha(2),
      changed: [RECORDED],
      reply: reply([RECORDED]),
    })
    const read = run.calls.filter((call) => passOf(call.prompt) === 'correctness')
    for (const path of [old[0], RECORDED])
      assert.ok(
        read.some((call) => call.prompt.includes(`+++ b/${path}`)),
        path,
      )
  })

  it('keeps the answer with the plan, at the plan’s age, and does not ask twice', async () => {
    await stopped()
    kept.clock.now += DAY
    await second({ text: plan([RECORDED]) })
    const again = await second({})
    assert.ok(!again.passes.includes('diagnosis'), again.passes.join())
    // a day later the plan is two days old, counted from when it was made
    kept.clock.now += DAY
    const later = await second({})
    assert.equal(later.passes[0], 'diagnosis')
  })

  it('asks again the next time when the answer cannot be read', async () => {
    await stopped()
    await second({ text: 'no plan' })
    const again = await second({ text: 'no plan' })
    assert.equal(again.passes[0], 'diagnosis')
  })

  it('keeps the groups whatever the second answer proposes', async () => {
    await stopped()
    const one = JSON.stringify({
      shape: 'parts',
      groups: [{ name: 'all', files: ['a/f.ts', 'b/f.ts'] }],
      closer: [],
    })
    const run = await second({ text: one })
    assert.ok(!run.passes.includes('correctness a'), run.passes.join())
    assert.ok(!run.passes.includes('correctness b'), run.passes.join())
  })

  it('does not ask when the new file is code', async () => {
    await turn(kept, { reply: (pass) => (pass === 'across' ? LIMIT : {}) })
    const run = await turn(kept, {
      files: [...altered(''), ['a/g.ts', 5]],
      commit: sha(2),
      changed: ['a/g.ts'],
    })
    assert.ok(!run.passes.includes('diagnosis'), run.passes.join())
  })
})

const BUDGET = (budgetUsd: number | null): PanelOptions => ({
  ...ROOMY,
  big: { minLines: 3000, minFiles: 100, budgetUsd },
})

describe('a review that keeps its passes and a head that moved', () => {
  for (const [name, budget] of [
    ['most of the money is spent', 30],
    ['there is no big budget', null],
  ] as const) {
    it(`stops between two passes when ${name}`, async () => {
      let asked = 0
      const options: PanelOptions = {
        ...BUDGET(budget),
        headMoved: async () => (asked++ < 2 ? null : sha(9)),
      }
      // the plan alone costs more than half of the budget
      const run = await turn(kept, {
        options,
        reply: (pass) => ({ cost: pass === 'diagnosis' ? 16 : 0.1 }),
      })
      assert.equal(failureOf(run.result).failure.kind, 'head-moved')
      assert.equal(run.calls.length, 3)
    })
  }

  it('asks before the first pass it pays for, when the others were taken', async () => {
    await turn(kept, {
      reply: (_pass, prompt) => (label(prompt) === 'trace c' ? LIMIT : {}),
    })
    const run = await turn(kept, {
      options: { ...ROOMY, headMoved: async () => sha(9) },
    })
    assert.equal(failureOf(run.result).failure.kind, 'head-moved')
    assert.equal(run.calls.length, 0)
  })

  it('asks whether the pull request closed when every pass so far was taken', async () => {
    await turn(kept, { reply: (pass) => (pass === 'across' ? LIMIT : {}) })
    const run = await turn(kept, {
      options: { ...ROOMY, pullEnded: async () => 'closed' },
    })
    assert.equal(failureOf(run.result).failure.kind, 'pull-request-closed')
    assert.equal(run.calls.length, 0)
  })

  it('takes no pass once a stop was asked for', async () => {
    await turn(kept, { reply: (pass) => (pass === 'across' ? LIMIT : {}) })
    const stop = new AbortController()
    const run = await turn(kept, {
      files: altered('a/f.ts'),
      commit: sha(2),
      changed: ['a/f.ts'],
      signal: stop.signal,
      reply: (_pass, prompt) => {
        if (label(prompt) === 'security a') stop.abort()
        return {}
      },
    })
    // part b is kept: after the stop nothing more of it is taken, so its passes are asked of Claude
    assert.ok(run.passes.includes('trace b'), run.passes.join())
  })
})

describe('kept passes and the money', () => {
  const FIVE: Sized[] = ['a', 'b', 'c', 'd', 'e'].map((d) => [`${d}/f.ts`, 1600, WIDE])
  const stopAtTheLast = (reads: (pass: string, prompt: string) => Answer) =>
    turn(kept, {
      files: FIVE,
      options: BUDGET(30),
      reply: (pass, prompt) => (label(prompt) === 'security e' ? LIMIT : reads(pass, prompt)),
    })

  it('takes the kept passes of a part after a paid one took all its money', async () => {
    await stopAtTheLast((_pass, prompt) =>
      label(prompt) === 'trace a' ? { reads: ['a/f.ts', OTHER] } : {},
    )
    const run = await turn(kept, {
      files: FIVE,
      commit: sha(2),
      changed: [OTHER],
      options: BUDGET(30),
      reply: (_pass, prompt) => (label(prompt) === 'trace a' ? { cost: 20 } : { cost: 0.2 }),
    })
    const panel = panelOf(run.result)
    assert.deepEqual(panel.big?.inPart, [])
    assert.equal(panel.big?.reused, 19)
  })

  it('takes the kept passes of the parts there is no money left for', async () => {
    await stopAtTheLast(() => ({}))
    const files = FIVE.map(([path, lines, text]): Sized =>
      path < 'c' ? [path, lines, `${text}y`] : [path, lines, WIDE],
    )
    const run = await turn(kept, {
      files,
      commit: sha(2),
      changed: ['a/f.ts', 'b/f.ts'],
      options: BUDGET(30),
      reply: () => ({ cost: 3 }),
    })
    const panel = panelOf(run.result)
    assert.deepEqual(panel.big?.notReached, [])
    assert.equal(panel.big?.outOfMoney, true)
    // the plan, the four passes of two parts, and three of the last one
    assert.equal(panel.big?.reused, 12)
  })

  it('divides the money among the parts that still have something to pay', async () => {
    await stopAtTheLast(() => ({}))
    const run = await turn(kept, { files: FIVE, options: BUDGET(30) })
    const shares = run.calls[0]?.args
    const at = shares?.indexOf('--max-budget-usd') ?? -1
    // one part pays one pass: it is not held to a fifth of the money
    assert.ok(Number(shares?.[at + 1]) > 10, shares?.join(' '))
  })
})

describe('what tells a pass from another', () => {
  it('reads the trace and the intent pass again when the description changed', async () => {
    await turn(kept, { reply: (pass) => (pass === 'across' ? LIMIT : {}) })
    const run = await turn(kept, { body: 'another description' })
    assert.deepEqual(run.passes.slice(0, 6), [
      'trace a',
      'intent a',
      'trace b',
      'intent b',
      'trace c',
      'intent c',
    ])
  })

  it('counts the lookup tools a pass was given', async () => {
    const hashed: string[] = []
    await turn(kept, { lookups: true, hashed })
    const tools = hashed.map(
      (text) => (JSON.parse(text) as [string, string, null, string, string[]])[4],
    )
    assert.ok(
      tools.some((list) => list.includes('git_log')),
      JSON.stringify(tools.slice(0, 3)),
    )
  })

  it('keeps no pass that was refused a path outside the checkout', async () => {
    const refused: Answer = {
      searches: [{ name: 'Glob', input: { pattern: '{/etc/passwd,x}' }, refused: true }],
    }
    await turn(kept, {
      reply: (pass, prompt) =>
        label(prompt) === 'correctness a' ? refused : pass === 'across' ? LIMIT : {},
    })
    const run = await turn(kept)
    assert.equal(run.passes[0], 'correctness a')
  })
})

describe('a security pass that searched the whole checkout', () => {
  const stopped = (answer: Answer = SEARCHED) =>
    turn(kept, {
      options: approving,
      reply: (pass) => (pass === 'across' ? LIMIT : answer),
    })
  const securityRuns = async (over: Turn): Promise<string[]> => {
    const run = await turn(kept, {
      commit: sha(2),
      changed: [OTHER],
      options: approving,
      reply: (pass) => (pass === 'across' ? LIMIT : {}),
      ...over,
    })
    return run.passes.filter((pass) => /^(trace|correctness|security) /.test(pass))
  }

  it('is run again when any file changed, the change’s own or not', async () => {
    await stopped()
    assert.deepEqual(await securityRuns({}), ['security a', 'security b', 'security c'])
  })

  it('is run again when it opened nothing and git cannot say what changed', async () => {
    await stopped({ ...SEARCHED, reads: [] })
    assert.deepEqual(await securityRuns({ changed: null }), [
      'security a',
      'security b',
      'security c',
    ])
  })

  it('is taken when no file changed', async () => {
    await stopped()
    assert.deepEqual(await securityRuns({ changed: [] }), [])
  })

  it('is taken where the repository approves nothing', async () => {
    await stopped()
    const options = { ...approving, approvingRepository: false }
    assert.deepEqual(await securityRuns({ options }), [])
  })

  it('is taken when the search had a place that did not change', async () => {
    await stopped({ searches: [{ name: 'Grep', input: { pattern: 'gone', path: 'a' } }] })
    assert.deepEqual(await securityRuns({}), [])
  })
})

describe('the other passes after a search of the whole checkout', () => {
  const RISKY = 'a/password_reset.ts'
  const TESTS = 'tests/t.test.ts'
  const files: Sized[] = [[RISKY, 1600, WIDE], ...THREE.slice(1), [TESTS, 300]]
  const DATA = 'tests/fixtures/one.json'
  const named = (prompt: string): string =>
    prompt.includes('closer look to the risky files') ? 'scrutiny a' : label(prompt)
  const ranAgain = async (over: Partial<PanelOptions> = {}): Promise<string[]> => {
    const all: Sized[] = [...files, [DATA, 3]]
    const options = { ...approving, ...over }
    await turn(kept, {
      files: all,
      options,
      // the glance has no tools
      reply: (pass) => (pass === 'across' ? LIMIT : pass === 'skimmed' ? {} : SEARCHED),
    })
    const run = await turn(kept, {
      files: all,
      commit: sha(2),
      changed: [OTHER],
      options,
      reply: (pass) => (pass === 'across' ? LIMIT : {}),
    })
    return run.calls.map((call) => named(call.prompt)).filter((pass) => pass !== 'across')
  }

  it('run again where the repository approves, except the correctness pass and the trace', async () => {
    assert.deepEqual((await ranAgain()).sort(), [
      'intent a',
      'intent b',
      'intent c',
      'lighter tests',
      'scrutiny a',
      'security a',
      'security b',
      'security c',
    ])
  })

  it('are taken where it approves nothing', async () => {
    assert.deepEqual(await ranAgain({ approvingRepository: false }), [])
  })
})

describe('a test the plan has seen at another size', () => {
  const TEST = 'tests/helpers.test.ts'
  const sized = (lines: number): Sized[] => [
    ['a/f.ts', 1600, WIDE],
    ['b/f.ts', 1600, WIDE],
    [TEST, lines],
  ]
  /** Asks for a closer read once the table says the test is large. */
  const bySize = (pass: string, prompt: string): Answer => {
    if (pass === 'across') return LIMIT
    if (pass !== 'diagnosis') return {}
    const lines = Number(/helpers\.test\.ts"[^}]*"lines":"\+(\d+)/.exec(prompt)?.[1])
    const plan = JSON.parse(planFor(sized(1).slice(0, 2))) as object
    return { text: JSON.stringify({ ...plan, closer: lines > 1000 ? [TEST] : [] }) }
  }
  const at = (lines: number, commit: string) =>
    turn(kept, { files: sized(lines), commit, changed: [TEST], reply: bySize })

  it('asks the diagnosis once when it more than doubled, and gets the closer read', async () => {
    await at(3, sha(1))
    const run = await at(1900, sha(2))
    assert.equal(run.passes[0], 'diagnosis')
    const read = run.calls.filter((call) => passOf(call.prompt) === 'correctness')
    assert.ok(read.some((call) => call.prompt.includes(`+++ b/${TEST}`)))
    const again = await at(1900, sha(3))
    assert.ok(!again.passes.includes('diagnosis'), again.passes.join())
  })

  it('asks it again when less than half is left', async () => {
    await at(500, sha(1))
    assert.equal((await at(200, sha(2))).passes[0], 'diagnosis')
  })

  it('asks nothing for a small edit', async () => {
    await at(500, sha(1))
    const run = await at(700, sha(2))
    assert.ok(!run.passes.includes('diagnosis'), run.passes.join())
  })
})

describe('recorded data the plan has seen at another size', () => {
  const RECORDING = 'tests/fixtures/customers.json'
  const sized = (lines: number): Sized[] => [
    ['a/f.ts', 1600, WIDE],
    ['b/f.ts', 1600, WIDE],
    [RECORDING, lines],
  ]
  /** Asks for a closer read once the table says the recording is large. */
  const bySize = (pass: string, prompt: string): Answer => {
    if (pass === 'across') return LIMIT
    if (pass !== 'diagnosis') return {}
    const lines = Number(/customers\.json"[^}]*"lines":"\+(\d+)/.exec(prompt)?.[1])
    const plan = JSON.parse(planFor(sized(1).slice(0, 2))) as object
    return { text: JSON.stringify({ ...plan, closer: lines > 1000 ? [RECORDING] : [] }) }
  }
  const second = (lines: number) =>
    turn(kept, {
      files: sized(lines),
      commit: sha(2),
      changed: [RECORDING],
      reply: bySize,
    })

  it('asks the diagnosis again, and only once', async () => {
    await turn(kept, { files: sized(3), reply: bySize })
    const run = await second(4000)
    assert.equal(run.passes[0], 'diagnosis')
    const read = run.calls.filter((call) => passOf(call.prompt) === 'correctness')
    assert.ok(read.some((call) => call.prompt.includes(`+++ b/${RECORDING}`)))
    const again = await second(4000)
    assert.ok(!again.passes.includes('diagnosis'), again.passes.join())
  })
})

describe('what taking a pass must not change', () => {
  const budgetOf = (call: { args: readonly string[] } | undefined): number =>
    Number(call?.args[call.args.indexOf('--max-budget-usd') + 1])

  it('gives a taken pass no share of the money of a paid one', async () => {
    await turn(kept, {
      options: BUDGET(30),
      reply: (pass, prompt) =>
        label(prompt) === 'trace a' ? { reads: ['a/f.ts', OTHER] } : pass === 'across' ? LIMIT : {},
    })
    const run = await turn(kept, { commit: sha(2), changed: [OTHER], options: BUDGET(30) })
    assert.equal(run.passes[0], 'trace a')
    // the one pass of the one part that pays: all of what the parts may spend
    assert.ok(budgetOf(run.calls[0]) > 20, run.calls[0]?.args.join(' '))
  })

  it('bounds the top-up of a part taken whole', async () => {
    const options: PanelOptions = { ...BUDGET(30), topup: 'always' }
    const unopened = (pass: string, prompt: string): Answer =>
      pass === 'across' ? LIMIT : /^\+\+\+ b\/a\//m.test(prompt) ? { reads: [] } : {}
    await turn(kept, { options, reply: unopened })
    const run = await turn(kept, { options })
    // the pass across is never kept, and the lists come after it
    assert.deepEqual(run.passes.slice(0, 2), ['across', 'top-up a'])
    // the parts' share of the money, not the whole review's
    assert.ok(budgetOf(run.calls[1]) <= 22.5, run.calls[1]?.args.join(' '))
  })

  it('opens the files of parts all taken, after a list met the usage limit', async () => {
    const options: PanelOptions = { ...BUDGET(30), topup: 'always' }
    const first = await turn(kept, {
      options,
      reply: (pass) => (pass === 'top-up' ? LIMIT : pass === 'across' ? {} : { reads: [] }),
    })
    assert.ok(!first.result.ok)
    const run = await turn(kept, { options })
    assert.deepEqual(run.passes.slice(0, 4), ['across', 'top-up a', 'top-up b', 'top-up c'])
    assert.equal(panelOf(run.result).coverage.filesCovered.length, 3)
  })

  it('counts three failures in a row also with a taken pass between them', async () => {
    const failed: Answer = { over: { timedOut: true } }
    await turn(kept, {
      reply: (_pass, prompt) =>
        label(prompt) === 'trace a'
          ? { text: 'no answer' }
          : label(prompt) === 'intent a'
            ? LIMIT
            : {},
    })
    const run = await turn(kept, {
      reply: (_pass, prompt) =>
        ['trace a', 'intent a', 'security a'].includes(label(prompt)) ? failed : {},
    })
    assert.ok(!run.passes.includes('trace b'), run.passes.join())
    assert.equal(panelOf(run.result).big?.hold, 'big_stopped')
  })
})
