// The fixed one-line summaries the publish step and the restart raise: a desktop notice cuts anything past 140
// characters, so each must fit. Only the exported summaries are covered; the others are private constants.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { unrecordedSummary } from '../../src/core/command-turn.js'
import { LIMITS } from '../../src/core/notifyEvent.js'
import {
  APPROVAL_RESTART_SUMMARY,
  APPROVAL_UNCONFIRMED_SUMMARY,
  MAYBE_APPROVED_SUMMARY,
  MAYBE_POSTED_SUMMARY,
} from '../../src/core/publishStep.js'

describe('fixed notification summaries', () => {
  const summaries = {
    APPROVAL_RESTART_SUMMARY,
    APPROVAL_UNCONFIRMED_SUMMARY,
    MAYBE_APPROVED_SUMMARY,
    MAYBE_POSTED_SUMMARY,
  }
  it('the unwatched-approval summary keeps its instruction inside the desktop notice limit', () => {
    const text = unrecordedSummary('a'.repeat(40))
    assert.ok(text.length <= LIMITS.summary, `it is ${text.length} characters`)
    assert.ok(text.includes('dismiss PRowlet'), text)
  })
  for (const [name, text] of Object.entries(summaries)) {
    it(`${name} fits the desktop notice limit`, () => {
      assert.ok(text.length <= LIMITS.summary, `${name} is ${text.length} characters`)
    })
  }
})
