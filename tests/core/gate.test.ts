// The gate: how the owner's own pull request passes it, and
// `stillRequested`: whether GitHub still lists the owner as a requested reviewer, the check the claim-time
// gate, the head-move pass and the last look before a Comment is posted share.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { gate, stillRequested } from '../../src/core/gate.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import type { PullFacts } from '../../src/core/watch-types.js'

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

describe('the owner’s own pull request at the gate', () => {
  const config = {
    allow: 'all',
    repos: [],
    skipAuthors: ['o'],
    skipLabels: ['no-ai-review'],
  } as unknown as WatchConfig
  const viewer = { login: 'o', teamIds: [] }
  const own = (over: Partial<PullFacts> = {}): PullFacts =>
    ({
      repo: 'acme/api',
      state: 'open',
      merged: false,
      draft: false,
      labels: [],
      author: { login: 'O', isBot: true },
      requestedUsers: [],
      requestedTeamIds: [],
      ...over,
    }) as unknown as PullFacts

  it('is refused unless the owner asked', () => {
    assert.deepEqual(gate(own(), viewer, config), { ok: false, reason: 'own_pull_request' })
  })

  it('passes when asked, past the bot, skip-author and requested rules', () => {
    assert.deepEqual(gate(own(), viewer, config, { ownAsked: true }), { ok: true, via: 'user' })
  })

  it('is still held by a draft and by a skip label', () => {
    const asked = { ownAsked: true }
    assert.deepEqual(gate(own({ draft: true }), viewer, config, asked), {
      ok: false,
      reason: 'draft',
    })
    assert.deepEqual(gate(own({ labels: ['no-ai-review'] }), viewer, config, asked), {
      ok: false,
      reason: 'skip_label',
    })
  })

  it('asking changes nothing for anybody else’s', () => {
    const other = own({ author: { login: 'sam', isBot: false } })
    assert.deepEqual(gate(other, viewer, config, { ownAsked: true }), {
      ok: false,
      reason: 'not_requested',
    })
  })
})
