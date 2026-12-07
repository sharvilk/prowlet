// `stillRequested`: whether GitHub still lists the owner as a requested reviewer, the check the claim-time
// gate, the head-move pass and the last look before a Comment is posted share.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { stillRequested } from '../../src/core/gate.js'

const pull = (requestedUsers: string[], requestedTeamIds: number[]) => ({
  requestedUsers,
  requestedTeamIds,
})

describe('stillRequested', () => {
  it('a direct request counts, whatever the case of the login', () => {
    assert.equal(
      stillRequested(pull(['Riley-Owner'], []), { login: 'riley-owner', teamIds: [] }),
      true,
    )
    assert.equal(
      stillRequested(pull(['someone-else'], []), { login: 'riley-owner', teamIds: [] }),
      false,
    )
  })

  it('a request to a team the owner is on counts, and to another team does not', () => {
    assert.equal(stillRequested(pull([], [7]), { login: 'o', teamIds: [3, 7] }), true)
    assert.equal(stillRequested(pull([], [8]), { login: 'o', teamIds: [3, 7] }), false)
    assert.equal(stillRequested(pull([], [7]), { login: 'o', teamIds: [] }), false)
  })

  it('with teams that cannot be listed, any requested team counts, and no team does not', () => {
    assert.equal(stillRequested(pull([], [8]), { login: 'o', teamIds: null }), true)
    assert.equal(stillRequested(pull([], []), { login: 'o', teamIds: null }), false)
  })

  it('nobody asked is not a request', () => {
    assert.equal(stillRequested(pull([], []), { login: 'o', teamIds: [7] }), false)
  })
})
