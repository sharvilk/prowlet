import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { passBudgetUsd } from '../../src/core/budget.js'
import type { PassName } from '../../src/core/budget.js'

describe('passBudgetUsd', () => {
  it('gives a pass its weight over the weights of the passes that can still run', () => {
    const ahead: PassName[] = ['correctness', 'intent', 'scrutiny', 'cross', 'verifier']
    // 3 / 10.5 of 10.5 dollars
    assert.equal(passBudgetUsd({ totalUsd: 10.5, spentUsd: 0, ahead }), 3)
    assert.equal(passBudgetUsd({ totalUsd: 10.5, spentUsd: 0, ahead: ['verifier'] }), 10.5)
  })

  it('weighs the tie-break pass at 2, as the refuter, and gives it all that is left when it runs last', () => {
    assert.equal(passBudgetUsd({ totalUsd: 4, spentUsd: 1, ahead: ['tiebreak'] }), 3)
    assert.equal(passBudgetUsd({ totalUsd: 6, spentUsd: 0, ahead: ['tiebreak', 'verifier'] }), 3)
  })

  it('rolls what a pass did not spend into the passes after it', () => {
    const total = 8.5
    const first = passBudgetUsd({
      totalUsd: total,
      spentUsd: 0,
      ahead: ['correctness', 'intent', 'cross', 'verifier'],
    })
    assert.equal(first, 3)
    const frugal = passBudgetUsd({
      totalUsd: total,
      spentUsd: 0.5,
      ahead: ['intent', 'cross', 'verifier'],
    })
    const spendthrift = passBudgetUsd({
      totalUsd: total,
      spentUsd: 3,
      ahead: ['intent', 'cross', 'verifier'],
    })
    assert.ok(frugal > spendthrift)
    // 2 / 5.5 of 8 and of 5.5
    assert.equal(frugal, 2.91)
    assert.equal(spendthrift, 2)
  })

  it('gives a pass more when fewer passes can still run', () => {
    const all = passBudgetUsd({
      totalUsd: 3,
      spentUsd: 0,
      ahead: ['intent', 'scrutiny', 'cross', 'verifier'],
    })
    const fewer = passBudgetUsd({
      totalUsd: 3,
      spentUsd: 0,
      ahead: ['intent', 'cross', 'verifier'],
    })
    assert.ok(fewer > all)
  })

  it('never hands out more than is left across a whole run', () => {
    const order: PassName[] = ['correctness', 'intent', 'scrutiny', 'cross', 'verifier']
    for (const total of [0.5, 1.5, 3, 20]) {
      let spent = 0
      let granted = 0
      for (let i = 0; i < order.length; i++) {
        const cap = passBudgetUsd({ totalUsd: total, spentUsd: spent, ahead: order.slice(i) })
        // a pass that spends its whole cap is the worst case
        spent += cap
        granted += cap
      }
      assert.ok(granted <= total + 0.05, `${total}: ${granted}`)
    }
  })

  it('floors at one cent, also when the budget is spent', () => {
    assert.equal(
      passBudgetUsd({ totalUsd: 1.5, spentUsd: 1.5, ahead: ['cross', 'verifier'] }),
      0.01,
    )
    assert.equal(passBudgetUsd({ totalUsd: 1.5, spentUsd: 9, ahead: ['verifier'] }), 0.01)
    assert.equal(
      passBudgetUsd({ totalUsd: 0.02, spentUsd: 0, ahead: ['correctness', 'intent'] }),
      0.01,
    )
  })

  it('refuses an empty list of passes', () => {
    assert.throws(() => passBudgetUsd({ totalUsd: 1, spentUsd: 0, ahead: [] }))
  })
})
