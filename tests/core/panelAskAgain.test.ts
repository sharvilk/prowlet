import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../../src/core/panel.js'
import type { PanelOptions } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { askedAgainLimitMs, DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import { attemptSentence, byPassName, sumUsage } from '../../src/core/usage.js'
import { added, BIG_OPTIONS, bigPanel, diffOfFiles, request, review } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'

/** A marker planted in every unreadable answer: it must turn up in no prompt and in no record of a recovered review. */
const MARKER = 'ZEBRAWORD'
const BAD = `${MARKER}: everything looks fine to me`
const ADDED =
  '\n\nThis is a second run: the answer of the first could not be read, and nothing of it is kept. Do all of the work above again, the reading included, then answer with the one JSON object described above and nothing else.'

/** A run whose prompt `claude` found too long to send, so that it was saved to a file. */
const TOO_LARGE = [
  { type: 'system', tag: 'prompt_as_file' },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '{"findings":[]}',
    total_cost_usd: 0.01,
  },
]
  .map((line) => JSON.stringify(line))
  .join('\n')

const FILES = ['src/a.ts', 'package.json']
const DIFF = `${added('src/a.ts', 3)}\n${added('package.json', 3)}\n`
const STAGES = ['correctness', 'intent', 'security', 'scrutiny', 'cross', 'verifier'] as const
type Stage = (typeof STAGES)[number]

const OPTIONS: PanelOptions = {
  ...DEFAULT_PANEL_OPTIONS,
  trace: false,
  topup: 'never',
  readDocsAndTests: false,
  lensesDisagree: 'hold',
}

const MAJOR = JSON.stringify({
  findings: [
    {
      id: 'x',
      severity: 'major',
      category: 'correctness',
      path: 'src/a.ts',
      line: 1,
      title: 'a fault',
      body: 'it breaks',
    },
  ],
})

/** The stage a prompt belongs to; with the trace off, what bigRig cannot name is the scrutiny lens. */
const stageOf = (pass: string, prompt: string): string =>
  prompt.startsWith('You are giving a closer look') ? 'scrutiny' : pass

const shownIds = (prompt: string): string[] => [
  ...new Set([...prompt.matchAll(/"id":\s*"(F\d+)"/g)].map((m) => m[1] as string)),
]

function good(stage: string, prompt: string): Answer {
  if (stage === 'correctness') return { text: MAJOR }
  if (stage === 'cross') {
    const assessments = shownIds(prompt).map((id) => ({
      id,
      stance: 'agree',
      severity: 'major',
      reason: '',
    }))
    return { text: JSON.stringify({ assessments }) }
  }
  if (stage === 'verifier') {
    const verdicts = shownIds(prompt).map((id) => ({
      id,
      verdict: 'confirmed',
      rests_on: 'code',
      reason: 'looked',
    }))
    return { text: JSON.stringify({ verdicts }), reads: ['src/a.ts'] }
  }
  return {}
}

type Setup = {
  options?: Partial<PanelOptions>
  /** What the `n`th run (from 1) of a stage answers instead of a good answer. */
  answer?: (stage: string, n: number) => Answer | undefined
  signal?: AbortSignal
}

async function panel(setup: Setup = {}) {
  const runs = new Map<string, number>()
  const stages: string[] = []
  const rig = bigPanel(FILES, (pass, prompt) => {
    const stage = stageOf(pass, prompt)
    const n = (runs.get(stage) ?? 0) + 1
    runs.set(stage, n)
    stages.push(stage)
    return { ...good(stage, prompt), ...setup.answer?.(stage, n) }
  })
  const inner = rig.deps.processes
  rig.deps.processes = {
    async run(file, args, options) {
      const ran = await inner.run(file, args, options)
      return options.signal?.aborted === true ? { ...ran, aborted: true } : ran
    },
  }
  const result = await runPanel(
    rig.deps,
    {
      ...request(DIFF, FILES),
      ...(setup.signal === undefined ? {} : { signal: setup.signal }),
    },
    { ...OPTIONS, ...setup.options },
  )
  const prompts = rig.calls.map((call) => call.prompt)
  return { result, prompts, stages, calls: rig.calls }
}

/** Unreadable for the first `times` runs of each of the named stages. */
const unreadable =
  (stages: readonly Stage[], times = 1) =>
  (stage: string, n: number): Answer | undefined =>
    stages.includes(stage as Stage) && n <= times ? { text: BAD, cost: 0.02 } : undefined

function okPanel(result: Awaited<ReturnType<typeof panel>>['result']): PanelResult {
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.failure))
  return result.panel
}

const KIND: Record<Stage, string> = {
  correctness: 'bad-findings',
  intent: 'bad-findings',
  security: 'bad-findings',
  scrutiny: 'bad-findings',
  cross: 'bad-cross',
  verifier: 'bad-verdicts',
}

describe('a pass whose answer cannot be read is asked once more', () => {
  it('changes nothing when every answer can be read', async () => {
    const { result, prompts, stages } = await panel()
    okPanel(result)
    assert.deepEqual(stages, [...STAGES])
    assert.ok(prompts.every((prompt) => !prompt.includes('could not be read')))
    assert.ok(result.passUsage?.every((used) => used.askedAgain === undefined))
  })

  for (const stage of STAGES) {
    it(`goes on when the ${stage} pass answers well the second time`, async () => {
      const clean = await panel()
      const { result, prompts, stages, calls } = await panel({ answer: unreadable([stage]) })
      const done = okPanel(result)
      assert.equal(stages.filter((one) => one === stage).length, 2)
      assert.equal(stages.length, STAGES.length + 1)
      const at = stages.indexOf(stage)
      assert.equal(prompts[at + 1], `${prompts[at]}${ADDED}`)
      // the same arguments as the first run, but for the money left
      const args = (i: number): string[] =>
        (calls[i]?.args ?? []).filter((_, j, all) => all[j - 1] !== '--max-budget-usd')
      assert.deepEqual(args(at + 1), args(at))
      assert.ok(prompts.every((prompt) => !prompt.includes(MARKER)))
      assert.ok(!JSON.stringify(result).includes(MARKER))
      const first = okPanel(clean.result)
      assert.deepEqual(
        [done.gate, done.reasons, done.blocking.length],
        [first.gate, first.reasons, first.blocking.length],
      )
      // both runs are counted, in the usage and in the money
      assert.deepEqual(
        result.passUsage?.filter((used) => used.pass === stage).map((used) => used.askedAgain),
        [undefined, true],
      )
      assert.ok(Math.abs(done.costUsd - (first.costUsd + 0.02)) < 1e-9)
      assert.equal(done.passes, first.passes + 1)
      const row = byPassName(result.passUsage ?? []).find((used) => used.pass === stage)
      assert.ok(Math.abs((row?.usage.costUsd ?? 0) - 0.03) < 1e-9)
      const lens = done.lenses.find((one) => one.lens === stage)
      if (lens?.ran === true) {
        const before = first.lenses.find((one) => one.lens === stage)
        assert.ok(before?.ran === true)
        assert.ok(Math.abs(lens.costUsd - 0.03) < 1e-9)
        assert.equal(lens.readCalls, before.readCalls * 2)
      }
    })

    it(`fails as before when the ${stage} pass is unreadable twice`, async () => {
      const { result, stages } = await panel({ answer: unreadable([stage], 2) })
      assert.ok(!result.ok)
      assert.deepEqual([result.stage, result.failure.kind], [stage, KIND[stage]])
      assert.equal(stages.filter((one) => one === stage).length, 2)
      assert.equal(stages.at(-1), stage)
      assert.match(
        result.failure.detail,
        /answer could not be read \(\d+ characters: no JSON object\)$/,
      )
      assert.ok(!result.failure.detail.includes(MARKER))
    })
  }

  it('asks two different passes again', async () => {
    const { result, stages } = await panel({ answer: unreadable(['intent', 'verifier']) })
    okPanel(result)
    assert.equal(stages.length, STAGES.length + 2)
  })

  it('asks no third pass again', async () => {
    const { result, stages } = await panel({
      answer: unreadable(['correctness', 'intent', 'security']),
    })
    assert.ok(!result.ok)
    assert.deepEqual([result.stage, result.failure.kind], ['security', 'bad-findings'])
    assert.deepEqual(stages, ['correctness', 'correctness', 'intent', 'intent', 'security'])
  })

  it('asks again when the answer is read but not valid', async () => {
    const { result, stages } = await panel({
      answer: (stage, n) =>
        stage === 'verifier' && n === 1 ? { text: '{"verdicts":5}' } : undefined,
    })
    okPanel(result)
    assert.equal(stages.filter((one) => one === 'verifier').length, 2)
  })

  it('judges by the second answer and its Reads alone', async () => {
    const { result } = await panel({
      answer: (stage, n) => {
        if (stage === 'verifier' || stage === 'cross') return undefined
        if (stage === 'correctness' && n === 1) return { text: BAD }
        return { text: '{"findings":[]}', reads: [] }
      },
    })
    assert.deepEqual(okPanel(result).coverage.filesCovered, [])
  })

  const unsafe: [string, Answer, string][] = [
    ['read outside the checkout', { text: BAD, reads: ['../../etc/hosts'] }, 'outside-read'],
    ['ran out of time', { text: BAD, over: { timedOut: true } }, 'timeout'],
    ['hit its spending cap', { text: BAD, subtype: 'error_max_budget_usd' }, 'budget'],
  ]
  for (const [name, answer, kind] of unsafe) {
    it(`asks nothing again of a pass that ${name}`, async () => {
      const { result, stages } = await panel({
        answer: (stage) => (stage === 'correctness' ? answer : undefined),
      })
      assert.ok(!result.ok)
      assert.equal(result.failure.kind, kind)
      assert.deepEqual(stages, ['correctness'])
    })
  }

  it('returns what ended the second run, a safety failure included', async () => {
    const { result } = await panel({
      answer: (stage, n) =>
        stage === 'correctness'
          ? n === 1
            ? { text: BAD }
            : { reads: ['../../etc/hosts'] }
          : undefined,
    })
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'outside-read')
    assert.ok(!JSON.stringify(result).includes(MARKER))
  })

  it('fails on the first answer when the second prompt is too large, so that the review is tried again', async () => {
    const { result, stages } = await panel({
      answer: (stage, n) =>
        stage === 'correctness'
          ? n === 1
            ? { text: BAD }
            : { over: { stdout: TOO_LARGE } }
          : undefined,
    })
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'bad-findings')
    assert.deepEqual(stages, ['correctness', 'correctness'])
  })

  it('fails as before when no money is left for a second run', async () => {
    const { result, stages } = await panel({
      options: { totalBudgetUsd: 0.5 },
      answer: (stage) => (stage === 'correctness' ? { text: BAD, cost: 0.5 } : undefined),
    })
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'bad-findings')
    assert.deepEqual(stages, ['correctness'])
  })

  it('fails as before when the second run stops at its cap', async () => {
    const { result, stages } = await panel({
      options: { totalBudgetUsd: 5 },
      answer: (stage, n) =>
        stage === 'correctness'
          ? n === 1
            ? { text: BAD }
            : { subtype: 'error_max_budget_usd' }
          : undefined,
    })
    assert.ok(!result.ok)
    assert.deepEqual([result.stage, result.failure.kind], ['correctness', 'bad-findings'])
    assert.deepEqual(stages, ['correctness', 'correctness'])
    assert.equal(result.passUsage?.length, 2)
  })

  it('stops between the two runs when the head moved', async () => {
    const { result, stages } = await panel({
      options: { headMoved: async () => 'e'.repeat(40) },
      answer: unreadable(['correctness']),
    })
    assert.ok(!result.ok)
    assert.deepEqual([result.stage, result.failure.kind], ['correctness', 'head-moved'])
    assert.deepEqual(stages, ['correctness'])
    assert.equal(result.passUsage?.length, 1)
    assert.ok(result.passUsage?.[0]?.askedAgain === undefined)
  })

  it('stops between the two runs when asked to stop', async () => {
    const stop = new AbortController()
    const { result } = await panel({
      signal: stop.signal,
      answer: (stage, n) => {
        if (stage !== 'correctness' || n !== 1) return undefined
        // after the first run has ended, before the second starts
        queueMicrotask(() => queueMicrotask(() => stop.abort()))
        return { text: BAD }
      },
    })
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'aborted')
  })
})

describe('where an unreadable answer is not asked again', () => {
  const big: Sized[] = Array.from({ length: 4 }, (_, i) => [`src/m${i}/a.ts`, 900])

  it('leaves a big review as it was: its parts and checks go on without the pass', async () => {
    const { calls, result } = await review(big, BIG_OPTIONS, (pass) =>
      pass === 'correctness'
        ? { text: MAJOR.replace('src/a.ts', 'src/m0/a.ts') }
        : pass === 'cross' || pass === 'intent'
          ? { text: BAD }
          : {},
    )
    assert.ok(result.ok)
    assert.ok(calls.every((call) => !call.prompt.endsWith(ADDED)))
    assert.equal(calls.filter((call) => call.prompt.startsWith('Below are findings')).length, 1)
  })

  it('leaves the second reading before an approval as it was', async () => {
    const names = ['src/a.ts']
    const quiet = bigPanel(names, (pass) =>
      pass === 'trace' ? { text: MAJOR } : pass === 'cross' ? { text: BAD } : {},
    )
    const result = await runPanel(quiet.deps, request(diffOfFiles([['src/a.ts', 3]]), names), {
      ...OPTIONS,
      wouldApprove: async () => true,
    })
    assert.ok(result.ok)
    assert.equal(result.panel.deepTrace, 'failed')
    assert.equal(
      quiet.calls.filter((call) => call.prompt.startsWith('Below are findings')).length,
      1,
    )
  })
})

describe('the words and the limits', () => {
  it('names a pass that was asked again at the end of the usage line', () => {
    const line = attemptSentence(1, sumUsage([]), ['correctness'])
    assert.ok(
      line.endsWith('output tokens not reported; the correctness reading was asked again'),
      line,
    )
  })

  it('leaves room for two more runs of the longest pass that may get one', () => {
    assert.equal(askedAgainLimitMs(DEFAULT_TIMEOUTS), 30 * 60_000)
    assert.equal(askedAgainLimitMs({ ...DEFAULT_TIMEOUTS, crossMs: 60 * 60_000 }), 120 * 60_000)
    assert.equal(askedAgainLimitMs({ ...DEFAULT_TIMEOUTS, verifyMs: 60 * 60_000 }), 120 * 60_000)
  })
})
