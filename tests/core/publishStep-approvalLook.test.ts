// The publisher's last look before an approval is written reads the hidden-character fact again: a plan that adds an
// invisible character to code is held back there too, not only by the decision before it.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { approvalLook } from '../../src/core/publishStep.js'
import { HEAD, build, outcomeOf } from '../publishStepRig.js'

const SETTINGS = {
  publish: 'post',
  approve: true,
  acceptStaleApproval: false,
  holdForOthers: true,
  approveRequiresFullRead: true,
  loweredHoldsApproval: false,
  noteAsideHoldsApproval: true,
  refutedHoldsApproval: 'lens',
  skipLabels: [],
  skipAuthors: [],
}

const lookOf = async (hidden: unknown) => {
  const t = build({ publish: 'post', approve: true, outcome: outcomeOf() })
  const plan = { sensitiveKind: null, hidden, notOpened: [] }
  const look = {
    readable: true,
    paused: false,
    ownerSwitch: true,
    settings: SETTINGS,
    requested: true,
    standsIn: false,
  }
  const live = {
    headSha: HEAD,
    labels: [],
    author: { login: 'someone' },
    repositoryId: t.input.approval.pinNow() ?? null,
    state: 'open',
    merged: false,
  }
  return approvalLook(t.input, plan as never, look as never, live as never)
}

describe('the approval last look and a hidden character in added code', () => {
  it('holds the approval back when the plan lists a hidden character', async () => {
    const held = await lookOf({ places: [{ path: 'a.ts', line: 1, cp: 0xfeff }], more: 0 })
    assert.equal(held?.why, 'hidden_in_code')
  })

  it('the same look without the fact is not held for it', async () => {
    const held = await lookOf(null)
    assert.notEqual(held?.why, 'hidden_in_code')
  })
})
