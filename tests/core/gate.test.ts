import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { gate } from '../../src/core/gate.js'
import { parsePull } from '../../src/core/github-parse.js'
import { parseWatchConfig } from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import type { GateVerdict, Viewer } from '../../src/core/watch-types.js'
import { OWNER, TEAM_CORE, TEAM_OTHER, pullJson } from '../fixtures/github.js'
import type { PullOptions } from '../fixtures/github.js'

function config(raw: unknown): WatchConfig {
  const parsed = parseWatchConfig(raw)
  assert.ok(parsed.ok)
  return parsed.config
}
const ALL = config({ watch: { allow: 'all' } })
const viewer: Viewer = { login: OWNER, teamIds: [TEAM_CORE] }

function verdict(options: PullOptions, cfg = ALL, who = viewer): GateVerdict {
  return gate(parsePull(pullJson(options)), who, cfg)
}

describe('the gate', () => {
  it('accepts an open, ready pull request that asks the owner', () => {
    assert.deepEqual(verdict({}), { ok: true, via: 'user' })
  })

  it('refuses a repository that is not allowed', () => {
    assert.deepEqual(verdict({}, config({ repos: { 'acme/web': {} } })), {
      ok: false,
      reason: 'repo_not_allowed',
    })
    assert.deepEqual(verdict({}, config({})), { ok: false, reason: 'repo_not_allowed' })
  })

  it('refuses closed and merged pull requests', () => {
    assert.deepEqual(verdict({ state: 'closed' }), { ok: false, reason: 'not_open' })
    assert.deepEqual(verdict({ state: 'closed', merged: true }), { ok: false, reason: 'not_open' })
  })

  it("refuses the owner's own pull request, whatever the case of the login", () => {
    assert.deepEqual(verdict({ author: OWNER }), { ok: false, reason: 'own_pull_request' })
    assert.deepEqual(verdict({ author: OWNER.toUpperCase() }), {
      ok: false,
      reason: 'own_pull_request',
    })
  })

  it('refuses bots, by type and by the [bot] login', () => {
    assert.deepEqual(verdict({ author: 'dependabot', authorType: 'Bot' }), {
      ok: false,
      reason: 'bot_author',
    })
    assert.deepEqual(verdict({ author: 'renovate[bot]' }), { ok: false, reason: 'bot_author' })
  })

  it('refuses authors on the skip list', () => {
    const cfg = config({ watch: { allow: 'all' }, skip: { authors: ['Sam-Author'] } })
    assert.deepEqual(verdict({}, cfg), { ok: false, reason: 'author_skipped' })
  })

  it('refuses drafts', () => {
    assert.deepEqual(verdict({ draft: true }), { ok: false, reason: 'draft' })
  })

  it('refuses a pull request labelled no-ai-review, and any label the owner added', () => {
    assert.deepEqual(verdict({ labels: ['bug', 'No-AI-Review'] }), {
      ok: false,
      reason: 'skip_label',
    })
    const cfg = config({ watch: { allow: 'all' }, skip: { labels: ['wip'] } })
    assert.deepEqual(verdict({ labels: ['WIP'] }, cfg), { ok: false, reason: 'skip_label' })
    assert.deepEqual(verdict({ labels: ['no-ai-review'] }, cfg), {
      ok: false,
      reason: 'skip_label',
    })
  })

  it('refuses a pull request that no longer asks the owner or his teams', () => {
    assert.deepEqual(verdict({ users: ['someone-else'] }), { ok: false, reason: 'not_requested' })
    assert.deepEqual(verdict({ users: [], teams: [TEAM_OTHER] }), {
      ok: false,
      reason: 'not_requested',
    })
  })

  it('accepts a request to one of his teams, directly or both', () => {
    assert.deepEqual(verdict({ users: [], teams: [TEAM_CORE] }), { ok: true, via: 'team' })
    assert.deepEqual(verdict({ users: [OWNER], teams: [TEAM_CORE] }), { ok: true, via: 'both' })
  })

  it('refuses a team-only request where teams are off, but not a personal one', () => {
    const off = config({ watch: { allow: 'all' }, repos: { 'acme/api': { teams: false } } })
    assert.deepEqual(verdict({ users: [], teams: [TEAM_CORE] }, off), {
      ok: false,
      reason: 'teams_off',
    })
    assert.deepEqual(verdict({ users: [OWNER], teams: [TEAM_CORE] }, off), {
      ok: true,
      via: 'both',
    })
  })

  it('refuses a team-only request it cannot tell from a stranger team when teams are unreadable', () => {
    const blind: Viewer = { login: OWNER, teamIds: null }
    assert.deepEqual(verdict({ users: [], teams: [TEAM_CORE] }, ALL, blind), {
      ok: false,
      reason: 'teams_unreadable',
    })
    assert.deepEqual(verdict({ users: [OWNER], teams: [TEAM_CORE] }, ALL, blind), {
      ok: true,
      via: 'user',
    })
  })

  it('gives the first reason in a fixed order when several apply', () => {
    assert.deepEqual(verdict({ author: OWNER, draft: true, labels: ['no-ai-review'] }), {
      ok: false,
      reason: 'own_pull_request',
    })
    assert.deepEqual(verdict({ draft: true, labels: ['no-ai-review'], users: [] }), {
      ok: false,
      reason: 'draft',
    })
  })
})
