// Taking PRowlet's own approval back: one dismissal with a fixed message, and a result that says
// DISMISSED or a fixed failure kind.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  REQUEST_WITHDRAW_MESSAGES,
  WITHDRAW_MESSAGES,
  withdrawApproval,
} from '../../src/core/withdraw.js'
import type { WithdrawReason } from '../../src/core/withdraw.js'
import type { DismissReview, WithdrawWriter } from '../../src/core/review-writer-types.js'

const target = (why: WithdrawReason) => ({ repo: 'acme/api', number: 3, reviewId: 55, why })

function writerOf(answer: ReturnType<WithdrawWriter['dismissReview']> | (() => never)) {
  const calls: DismissReview[] = []
  const writer: WithdrawWriter = {
    dismissReview: (input) => {
      calls.push(input)
      return typeof answer === 'function' ? answer() : answer
    },
  }
  return { writer, calls }
}

describe('withdrawing an approval', () => {
  it('sends one dismissal naming the review and a fixed message for each reason', async () => {
    for (const why of [
      'head_moved_approval_proven',
      'stopped_approval_proven',
      'closed_approval_proven',
    ] as const) {
      const { writer, calls } = writerOf(
        Promise.resolve({ ok: true, reviewId: 55, state: 'DISMISSED' }),
      )
      assert.deepEqual(await withdrawApproval(writer, target(why)), { ok: true })
      assert.deepEqual(calls, [
        { repo: 'acme/api', number: 3, reviewId: 55, message: WITHDRAW_MESSAGES[why] },
      ])
    }
  })

  it('the messages are three different fixed sentences that name no one and nothing from the pull request', () => {
    const messages = Object.values(WITHDRAW_MESSAGES)
    assert.equal(new Set(messages).size, 3)
    for (const message of messages) {
      assert.match(message, /^↩️ Approval taken back: /)
      assert.doesNotMatch(message, /\byou\b/i)
      assert.doesNotMatch(message, /\breviewer\b/i)
    }
  })

  it('takes a request for changes back in its own words, one sentence for each reason', () => {
    const messages = Object.values(REQUEST_WITHDRAW_MESSAGES)
    assert.equal(new Set(messages).size, 3)
    for (const message of messages) {
      assert.match(message, /^↩️ Request for changes taken back: /)
      assert.doesNotMatch(message, /\byou\b|\breviewer\b/i)
    }
  })

  it('is only ok when GitHub says DISMISSED', async () => {
    for (const state of ['APPROVED', 'COMMENTED', '', 'dismissed']) {
      const { writer } = writerOf(Promise.resolve({ ok: true, reviewId: 55, state }))
      assert.deepEqual(await withdrawApproval(writer, target('head_moved_approval_proven')), {
        ok: false,
        kind: 'not_dismissed',
      })
    }
  })

  it('hands back the writer’s failure kind, and turns a throw into one', async () => {
    const failed = writerOf(Promise.resolve({ ok: false, kind: 'forbidden', message: 'refused' }))
    assert.deepEqual(await withdrawApproval(failed.writer, target('stopped_approval_proven')), {
      ok: false,
      kind: 'forbidden',
    })
    const thrown = writerOf(() => {
      throw new Error('boom')
    })
    assert.deepEqual(await withdrawApproval(thrown.writer, target('closed_approval_proven')), {
      ok: false,
      kind: 'internal',
    })
    const rejected = writerOf(Promise.reject(new Error('boom')))
    assert.deepEqual(await withdrawApproval(rejected.writer, target('closed_approval_proven')), {
      ok: false,
      kind: 'internal',
    })
  })
})
