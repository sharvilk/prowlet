// What a run says it used: read from the real result line captured from claude (tests/fixtures/stream/result-line-real.json),
// from lines with missing or wrongly typed fields, through the stream and envelope readers, the panel (the model flag,
// the usage of failed passes) and the engine arguments.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { buildClaudeArgs } from '../../src/core/engineArgs.js'
import { parseEnvelope } from '../../src/core/envelope.js'
import { runPanelWithoutTrace as runPanel } from '../legacyPanel.js'
import type { Ran } from '../../src/core/ports.js'
import { resolveConfig } from '../../src/core/config.js'
import { parseStream } from '../../src/core/streamRun.js'
import {
  REVIEW_MODEL,
  attemptSentence,
  byPassName,
  formatCount,
  formatDuration,
  formatUsd,
  isEmptyUsage,
  readUsage,
  NO_USAGE,
  isMarked,
  isPartialUsage,
  sumUsage,
} from '../../src/core/usage.js'
import type { RunUsage } from '../../src/core/usage.js'
import { normal, request, scriptedPanel } from '../tripwireFixtures.js'

// The fixture is kept pretty-printed for the formatter; the stream is one line, as claude prints it.
const PIN = '[github]\naccount = "octo-owner"\n'
const REAL = JSON.stringify(
  JSON.parse(
    readFileSync(join(process.cwd(), 'tests/fixtures/stream/result-line-real.json'), 'utf8'),
  ),
)

const ran = (stdout: string, over: Partial<Ran> = {}): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
  ...over,
})

/** A result line with some fields replaced (a key set to undefined is left out). */
function resultWith(over: Record<string, unknown>): string {
  const base = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'hi',
    total_cost_usd: 0.1,
    ...over,
  }
  return JSON.stringify(base)
}

/** The panel fixture stream with its last line (the result) given usage fields. */
function withUsage(stream: string, extra: Record<string, unknown>): string {
  const lines = stream.trim().split('\n')
  const last = JSON.parse(lines.pop() as string) as Record<string, unknown>
  return [...lines, JSON.stringify({ ...last, ...extra })].join('\n')
}

const USED = {
  usage: {
    input_tokens: 10,
    output_tokens: 200,
    cache_creation_input_tokens: 3000,
    cache_read_input_tokens: 40000,
  },
  modelUsage: {
    'claude-sonnet-x': {
      inputTokens: 10,
      outputTokens: 200,
      cacheReadInputTokens: 40000,
      cacheCreationInputTokens: 3000,
      costUSD: 0.5,
    },
  },
  total_cost_usd: 0.5,
  num_turns: 4,
  duration_ms: 90_000,
  duration_api_ms: 80_000,
}

describe('readUsage on the line claude really printed', () => {
  const line = JSON.parse(REAL) as unknown

  it('takes all four token counts from `modelUsage` (every model), the same scope as the cost, not the main-thread `usage`', () => {
    const usage = readUsage(line)
    assert.equal(usage.inputTokens, 1174)
    assert.equal(usage.outputTokens, 19)
    assert.equal(usage.cacheWriteTokens, 207116)
    assert.equal(usage.cacheReadTokens, 0)
    assert.equal(usage.costUsd, 0.2072517)
    assert.equal(usage.turns, 1)
    assert.equal(usage.durationMs, 2248)
    assert.equal(usage.apiDurationMs, 2685)
  })

  it('keeps each model with its own tokens and cost, under the names claude printed', () => {
    const usage = readUsage(line)
    assert.deepEqual(usage.models, [
      {
        model: 'claude-haiku-5-5',
        inputTokens: 1174,
        outputTokens: 19,
        cacheReadTokens: 0,
        cacheWriteTokens: 207116,
        costUsd: 0.2072517,
      },
    ])
  })

  it('comes through the stream reader and the envelope reader, and has no id in it', () => {
    const streamed = parseStream(ran(REAL))
    assert.ok(streamed.ok)
    if (streamed.ok) {
      assert.equal(streamed.value.usage.cacheWriteTokens, 207116)
      assert.equal(streamed.value.costUsd, 0.2072517)
    }
    const alone = parseEnvelope(ran(REAL))
    assert.ok(alone.ok)
    if (alone.ok) assert.equal(alone.value.usage.outputTokens, 19)
    assert.ok(!/session|uuid/i.test(REAL), 'the fixture carries no session or request id')
  })
})

describe('readUsage never trusts a shape', () => {
  it('gives nulls for a line that says nothing, a non-object and an array', () => {
    for (const odd of [{}, null, 'x', 7, [], undefined]) {
      const usage = readUsage(odd)
      assert.ok(isEmptyUsage(usage), JSON.stringify(odd))
    }
  })

  it('drops a field of the wrong type and keeps the rest', () => {
    const usage = readUsage({
      usage: {
        input_tokens: '12',
        output_tokens: -5,
        cache_read_input_tokens: 1.5,
        cache_creation_input_tokens: 9,
      },
      total_cost_usd: '1.2',
      num_turns: null,
      duration_ms: Number.NaN,
      duration_api_ms: 5,
      modelUsage: {
        'm-1': { inputTokens: 'x', outputTokens: 3, costUSD: -1 },
        'bad name!': { outputTokens: 1 },
        'm-2': 5,
      },
    })
    assert.equal(usage.inputTokens, null)
    // modelUsage is not well formed (an entry lacks counts and others were dropped), so `usage` is used whole: the bad
    // counts stay unknown and are never filled from the per-model entry
    assert.equal(usage.outputTokens, null)
    assert.equal(usage.cacheReadTokens, null)
    assert.equal(usage.cacheWriteTokens, 9)
    assert.equal(usage.costUsd, null)
    assert.equal(usage.turns, null)
    assert.equal(usage.durationMs, null)
    assert.equal(usage.apiDurationMs, 5)
    assert.deepEqual(
      usage.models.map((m) => [m.model, m.outputTokens, m.inputTokens, m.costUsd]),
      [['m-1', 3, null, null]],
    )
  })

  it('falls back to the per-model sums when there is no usage object', () => {
    const usage = readUsage({
      modelUsage: {
        a: {
          inputTokens: 1,
          outputTokens: 2,
          cacheReadInputTokens: 3,
          cacheCreationInputTokens: 4,
        },
        b: {
          inputTokens: 10,
          outputTokens: 20,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 40,
        },
      },
    })
    assert.deepEqual(
      [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens],
      [11, 22, 33, 44],
    )
  })

  it('never mixes the two sources per column: a well formed modelUsage wins over a different usage', () => {
    const usage = readUsage({
      usage: {
        input_tokens: 2,
        output_tokens: 4,
        cache_creation_input_tokens: 6,
        cache_read_input_tokens: 8,
      },
      modelUsage: {
        a: {
          inputTokens: 100,
          outputTokens: 200,
          cacheReadInputTokens: 300,
          cacheCreationInputTokens: 400,
        },
        b: {
          inputTokens: 1,
          outputTokens: 2,
          cacheReadInputTokens: 3,
          cacheCreationInputTokens: 4,
        },
      },
    })
    assert.deepEqual(
      [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens],
      [101, 202, 303, 404],
    )
  })

  it('falls back to usage, all four counts, only when modelUsage is absent', () => {
    const usage = readUsage({
      usage: {
        input_tokens: 2,
        output_tokens: 4,
        cache_creation_input_tokens: 6,
        cache_read_input_tokens: 8,
      },
    })
    assert.deepEqual(
      [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens],
      [2, 4, 8, 6],
    )
  })

  it('does not make a review fail: a result line with junk usage is still a success', () => {
    const r = parseStream(ran(resultWith({ usage: 'lots', modelUsage: [1, 2], num_turns: 'x' })))
    assert.ok(r.ok)
    if (r.ok) {
      assert.equal(r.value.text, 'hi')
      assert.equal(r.value.usage.outputTokens, null)
      assert.equal(r.value.usage.turns, null)
      assert.deepEqual(r.value.usage.models, [])
    }
  })

  it('reads only the result line: an assistant line that claims usage is ignored', () => {
    const fake = JSON.stringify({
      type: 'assistant',
      usage: { output_tokens: 999999 },
      message: { content: [] },
    })
    const r = parseStream(ran(`${fake}\n${resultWith({ usage: { output_tokens: 7 } })}`))
    assert.ok(r.ok)
    if (r.ok) assert.equal(r.value.usage.outputTokens, 7)
  })

  it('keeps what a failed run reported', () => {
    const failed = parseStream(
      ran(resultWith({ subtype: 'error_during_execution', is_error: true, ...USED }), {
        exit: { code: 1, signal: null },
      }),
    )
    assert.ok(!failed.ok)
    if (!failed.ok) {
      assert.equal(failed.failure.spentUsd, 0.5)
      assert.equal(failed.failure.usage?.outputTokens, 200)
      assert.equal(failed.failure.usage?.models[0]?.model, 'claude-sonnet-x')
    }
  })
})

describe('sums and words', () => {
  it('adds runs, keeps a figure nobody reported unknown, and lists each model once', () => {
    const a = readUsage({ ...USED })
    const b = readUsage({
      ...USED,
      usage: undefined,
      modelUsage: {
        'claude-opus-x': {
          inputTokens: 1,
          outputTokens: 5,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
        'claude-sonnet-x': {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
    })
    const total = sumUsage([a, b])
    assert.equal(total.passes, 2)
    assert.equal(total.outputTokens, 200 + 6)
    assert.equal(total.costUsd, 1)
    assert.equal(total.durationMs, 180_000)
    assert.deepEqual(total.models, ['claude-sonnet-x', 'claude-opus-x'])
  })

  it('counts a pass as partial when it has tokens but no cost, or tokens from the main thread only', () => {
    const complete = readUsage(USED)
    const noCost = readUsage({ ...USED, total_cost_usd: undefined })
    const fallback = readUsage({ ...USED, modelUsage: undefined })
    assert.equal(isPartialUsage(complete), false)
    assert.equal(isPartialUsage(noCost), true)
    assert.equal(isPartialUsage(fallback), true)
    assert.equal(isPartialUsage(NO_USAGE), false)
    assert.equal(sumUsage([complete]).partialPasses, 0)
    const mixed = sumUsage([complete, noCost, fallback, NO_USAGE])
    assert.equal(mixed.partialPasses, 2)
    assert.equal(mixed.unreportedPasses, 1)
    assert.equal(isMarked(sumUsage([complete])), false)
    assert.equal(isMarked(sumUsage([complete, noCost])), true)
    assert.equal(isMarked(sumUsage([complete, NO_USAGE])), true)
  })

  it('shows unknown, not zero: a run with no cost sums to null and the sentence prints a dash', () => {
    const none = sumUsage([NO_USAGE, NO_USAGE])
    assert.equal(none.costUsd, null)
    assert.equal(none.outputTokens, null)
    assert.equal(none.unreportedPasses, 2)
    const some = sumUsage([readUsage(USED), NO_USAGE])
    assert.equal(some.costUsd, 0.5)
    assert.equal(some.unreportedPasses, 1)
    assert.equal(
      attemptSentence(1, none),
      'used Claude: cost not reported; 2 readings; output tokens not reported; 2 readings reported no figures',
    )
  })

  it('formats counts with separators, dollars to the cent (a third digit under a cent), and durations', () => {
    assert.equal(formatCount(34821), '34,821')
    assert.equal(formatCount(8093869), '8,093,869')
    assert.equal(formatUsd(2.974), '$2.97')
    assert.equal(formatUsd(1234.5), '$1,234.50')
    assert.equal(formatUsd(0), '$0.00')
    assert.equal(formatUsd(0.004), '$0.004')
    assert.equal(formatDuration(40_000), '40 s')
    assert.equal(formatDuration(6 * 60_000), '6 min')
    assert.equal(formatDuration(95 * 60_000), '1 h 35 min')
    assert.equal(
      attemptSentence(2, sumUsage([readUsage(USED)])),
      'used Claude on try 2: $0.50 at API prices; 1 reading; 200 output tokens',
    )
  })
})

describe('the review model setting', () => {
  it('accepts an alias or a full name and refuses anything else', () => {
    for (const ok of [
      'opus',
      'sonnet',
      'claude-sonnet-5-5',
      'claude-opus-5.5_x',
      'opus[1m]',
      'anthropic.claude-x:0',
      'a'.repeat(100),
    ]) {
      assert.ok(REVIEW_MODEL.test(ok), ok)
    }
    for (const bad of [
      '',
      'a b',
      'x;y',
      '--model',
      '-x',
      'a'.repeat(101),
      'é',
      'a\nb',
      '$(x)',
      'a/b',
      'a]b c',
    ]) {
      assert.ok(!REVIEW_MODEL.test(bad), JSON.stringify(bad))
    }
  })

  it('reaches the engine arguments as `--model <value>` and is absent when unset', () => {
    const base = { effort: 'medium' as const, maxBudgetUsd: null, readDeny: [] }
    assert.ok(!buildClaudeArgs(base).includes('--model'))
    assert.ok(!buildClaudeArgs({ ...base, model: null }).includes('--model'))
    const args = buildClaudeArgs({ ...base, model: 'sonnet' })
    assert.equal(args[args.indexOf('--model') + 1], 'sonnet')
    assert.equal(args.filter((a) => a === '--model').length, 1)
    assert.deepEqual(args.slice(-3), ['--output-format', 'stream-json', '--verbose'])
  })

  it('is refused by the engine arguments when it is not a plain name', () => {
    for (const bad of ['a b', '--dangerous', 'x;y', '']) {
      assert.throws(
        () => buildClaudeArgs({ effort: 'medium', maxBudgetUsd: null, readDeny: [], model: bad }),
        /model name/,
      )
    }
  })

  it('goes through the strict config reader: [schedule] review_model, a bad value is an issue naming the key', () => {
    const good = resolveConfig(`${PIN}[schedule]\nreview_model = "sonnet"\n`, 'America/Los_Angeles')
    assert.ok(good.ok)
    if (good.ok) assert.equal(good.config.schedule.reviewModel, 'sonnet')
    const unset = resolveConfig(PIN, 'America/Los_Angeles')
    assert.ok(unset.ok)
    if (unset.ok) assert.equal(unset.config.schedule.reviewModel, null)
    for (const text of [
      'review_model = "a b"',
      'review_model = 5',
      'review_model = ""',
      'review_model = "x;y"',
    ]) {
      const bad = resolveConfig(`[schedule]\n${text}\n`, 'America/Los_Angeles')
      assert.ok(!bad.ok, text)
      if (!bad.ok) assert.equal(bad.issues[0]?.key, 'schedule.review_model')
    }
  })
})

describe('the panel and usage', () => {
  it('passes --model to every pass and collects what each pass used', async () => {
    const a = withUsage(normal, USED)
    const b = withUsage(normal, {
      ...USED,
      total_cost_usd: 0.25,
      usage: { output_tokens: 50 },
      modelUsage: undefined,
    })
    const { deps, calls } = scriptedPanel([a, b])
    const result = await runPanel(deps, request, {
      totalBudgetUsd: null,
      lensTimeoutMs: 1000,
      topupTimeoutMs: 1000,
      crossTimeoutMs: 1000,
      verifyTimeoutMs: 1000,
      maxVerifiedFindings: null,
      model: 'sonnet',
    })
    assert.ok(result.ok, JSON.stringify(result))
    assert.ok(calls.length >= 2)
    for (const call of calls) {
      assert.equal(call.args[call.args.indexOf('--model') + 1], 'sonnet')
    }
    assert.deepEqual(
      result.passUsage?.map((p) => [p.pass, p.usage.outputTokens]),
      [
        ['correctness', 200],
        ['intent', 50],
        ['security', null],
      ],
    )
  })

  it('passes no --model when none is set', async () => {
    const { deps, calls } = scriptedPanel([normal, normal])
    await runPanel(deps, request)
    for (const call of calls) assert.ok(!call.args.includes('--model'))
  })

  it('keeps the usage of the passes that ran before a pass failed, and of the failed one', async () => {
    const good = withUsage(normal, USED)
    const failed = resultWith({
      subtype: 'error_during_execution',
      is_error: true,
      ...USED,
      total_cost_usd: 0.75,
    })
    const { deps } = scriptedPanel([
      good,
      { stdout: failed, over: { exit: { code: 1, signal: null } } },
    ])
    const result = await runPanel(deps, request)
    assert.ok(!result.ok)
    assert.deepEqual(
      result.passUsage?.map((p) => p.pass),
      ['correctness', 'intent'],
    )
    assert.equal(result.passUsage?.[1]?.usage.costUsd, 0.75)
    if (!result.ok) assert.equal(result.failure.spentUsd, 1.25)
  })

  it('records a pass that ended with no result line, with null figures, so every attempt shows', async () => {
    const good = withUsage(normal, USED)
    const { deps } = scriptedPanel([
      good,
      { stdout: '{"type":"system","subtype":"init"}', over: { exit: { code: 1, signal: null } } },
    ])
    const result = await runPanel(deps, request)
    assert.ok(!result.ok)
    assert.deepEqual(
      result.passUsage?.map((p) => [p.pass, p.usage.outputTokens, p.usage.costUsd]),
      [
        ['correctness', 200, 0.5],
        ['intent', null, null],
      ],
    )
  })
})

describe('the runs of one pass name in one attempt', () => {
  const full = readUsage(JSON.parse(REAL) as Record<string, unknown>)
  const twice = (a: RunUsage, b: RunUsage) =>
    byPassName([
      { pass: 'verifier', usage: a },
      { pass: 'cross', usage: full },
      { pass: 'verifier', usage: b },
    ])

  it('are one row with both added up, in the order first run', () => {
    const rows = twice(full, full)
    assert.deepEqual(
      rows.map((r) => r.pass),
      ['verifier', 'cross'],
    )
    assert.equal(rows[0]?.usage.costUsd, (full.costUsd ?? 0) * 2)
    assert.equal(rows[0]?.usage.outputTokens, (full.outputTokens ?? 0) * 2)
    assert.equal(isPartialUsage(rows[0]!.usage), false)
    assert.deepEqual(rows[1]?.usage, full)
  })

  const noCost: RunUsage = { ...full, costUsd: null }
  for (const [name, a, b] of [
    ['the second reported nothing', full, NO_USAGE],
    ['the first reported nothing', NO_USAGE, full],
    ['the second reported no cost', full, noCost],
  ] as const) {
    it(`keeps the figures there are, marked as incomplete, when ${name}`, () => {
      const row = twice(a, b)[0]!.usage
      assert.equal(row.costUsd, full.costUsd)
      assert.equal(isPartialUsage(row), true)
      assert.equal(isMarked(sumUsage([row])), true)
      assert.deepEqual(sumUsage([row]).models, sumUsage([full]).models)
    })
  }

  it('is a row that reported nothing when neither did', () => {
    assert.equal(isEmptyUsage(twice(NO_USAGE, NO_USAGE)[0]!.usage), true)
  })
})
