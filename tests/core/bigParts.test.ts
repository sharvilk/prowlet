import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PanelOptions, PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { BIG_OPTIONS, WIDE, passOf, review } from '../bigRig.js'
import type { Answer, Sized } from '../bigRig.js'

export const panelOf = (result: PanelReviewResult): PanelResult => {
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}
type Run = { args: readonly string[]; prompt: string }
const flag = (call: Run, name: string): string | undefined => call.args[call.args.indexOf(name) + 1]
const budgetOf = (call: Run): number => Number(flag(call, '--max-budget-usd'))
const many = (n: number): Sized[] =>
  Array.from({ length: n }, (_, i): Sized => [`area${i}/f.ts`, 1600, WIDE])
const ROOMY: PanelOptions = { ...BIG_OPTIONS, totalBudgetUsd: null }
const tracesOf = <T extends Run>(calls: T[]): T[] =>
  calls.filter((c) => passOf(c.prompt) === 'trace')
const spent: Answer = { subtype: 'error_max_budget_usd', reads: [] }
const partsOnly = (pass: string): boolean => !['diagnosis', 'skimmed', 'across'].includes(pass)

describe('a part of a big review gets the money of a real review', () => {
  it('has at least $6, so $30 buys about three parts and the rest is named', async () => {
    // Every pass spends all it is given.
    const rig = await review(many(20), ROOMY, (pass) => (pass === 'trace' ? { cost: 6 } : {}))
    const traces = tracesOf(rig.calls)
    assert.equal(traces.length, 3)
    // The trace's weight is 4 of the 11 of its part.
    assert.equal(budgetOf(traces[0]!), 2.18)
    assert.equal(panelOf(rig.result).big?.notReached.length, 17)
  })

  it('has `review_budget_usd` when that is lower', async () => {
    const { calls } = await review(many(20), { ...BIG_OPTIONS, totalBudgetUsd: 3 })
    assert.equal(budgetOf(tracesOf(calls)[0]!), 1.09)
  })

  it('traces a part at medium effort, or less when the trace is set lower', async () => {
    const usual = await review(many(2), { ...BIG_OPTIONS, traceEffort: 'xhigh' })
    assert.equal(flag(tracesOf(usual.calls)[0]!, '--effort'), 'medium')
    const low = await review(many(2), { ...BIG_OPTIONS, traceEffort: 'low' })
    assert.equal(flag(tracesOf(low.calls)[0]!, '--effort'), 'low')
  })
})

describe('when every pass of every part ran out of money', () => {
  const failureOf = async (options: PanelOptions, files = many(2)) => {
    const { result } = await review(files, options, (pass) => (partsOnly(pass) ? spent : {}))
    assert.ok(!result.ok)
    return result.failure
  }

  it('is a budget failure that names the setting and what it would take', async () => {
    const failure = await failureOf(ROOMY)
    assert.equal(failure.kind, 'budget')
    assert.equal(failure.big?.setting, 'big_review_budget_usd')
    assert.equal(failure.big.budgetUsd, 30)
    assert.ok(failure.big.needUsd > 30, JSON.stringify(failure.big))
  })

  it('names `review_budget_usd` when that is what held each part', async () => {
    const failure = await failureOf({ ...BIG_OPTIONS, totalBudgetUsd: 3 })
    assert.deepEqual(failure.big, {
      setting: 'review_budget_usd',
      budgetUsd: 3,
      partUsd: 3,
      needUsd: 10,
    })
  })

  it('is still a budget failure when another pass failed for another reason', async () => {
    const { result } = await review(many(2), ROOMY, (pass) =>
      pass === 'trace' ? { over: { timedOut: true } } : partsOnly(pass) ? spent : {},
    )
    assert.ok(!result.ok)
    assert.equal(result.failure.kind, 'budget')
  })
})
