import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_REPO_SETTINGS,
  DEFAULT_WATCH_CONFIG,
  parseWatchConfig,
  resolveRepo,
  scopeOf,
  scopesOf,
  watchesNothing,
} from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'

function ok(raw: unknown): WatchConfig {
  const parsed = parseWatchConfig(raw)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error)
  return parsed.config
}

function error(raw: unknown): string {
  const parsed = parseWatchConfig(raw)
  assert.ok(!parsed.ok, 'expected the configuration to be refused')
  return parsed.error
}

describe('the allow-list', () => {
  it('is empty by default: nothing is watched, for any repository', () => {
    for (const config of [DEFAULT_WATCH_CONFIG, ok(undefined), ok({})]) {
      assert.equal(watchesNothing(config), true)
      assert.equal(resolveRepo(config, 'acme/api').allowed, false)
      assert.equal(resolveRepo(config, 'sharvilk/anything').allowed, false)
    }
  })

  it('in list mode watches exactly the listed repositories and owner wildcards, in any case', () => {
    const config = ok({ repos: { 'Acme/API': {}, 'globex/*': {} } })
    assert.equal(watchesNothing(config), false)
    assert.equal(resolveRepo(config, 'acme/api').allowed, true)
    assert.equal(resolveRepo(config, 'globex/docs').allowed, true)
    assert.equal(resolveRepo(config, 'acme/web').allowed, false)
    assert.equal(resolveRepo(config, 'globex2/docs').allowed, false)
  })

  it('in all mode watches every repository where a review is requested, and keeps per-repository settings', () => {
    const config = ok({ watch: { allow: 'all' }, repos: { 'acme/api': { teams: false } } })
    assert.equal(watchesNothing(config), false)
    assert.equal(resolveRepo(config, 'anything/goes').allowed, true)
    assert.deepEqual(resolveRepo(config, 'anything/goes').settings, DEFAULT_REPO_SETTINGS)
    assert.equal(resolveRepo(config, 'acme/api').settings.teams, false)
  })

  it('lets an exact entry override its owner wildcard, and leaves approval off unless a repository turns it on', () => {
    const config = ok({
      repos: { 'acme/*': { teams: false }, 'acme/api': { teams: true, approve: true } },
    })
    assert.deepEqual(resolveRepo(config, 'acme/api').settings, { teams: true, approve: true })
    assert.deepEqual(resolveRepo(config, 'acme/web').settings, { teams: false, approve: false })
    assert.equal(DEFAULT_REPO_SETTINGS.approve, false)
  })

  it('always skips the no-ai-review label, whatever labels are added', () => {
    assert.deepEqual(ok({ skip: { labels: ['WIP'] } }).skipLabels, ['no-ai-review', 'wip'])
    assert.deepEqual(DEFAULT_WATCH_CONFIG.skipLabels, ['no-ai-review'])
  })

  it('names the entry that covers a repository, as the scope a first listing can cover', () => {
    const list = ok({ repos: { 'acme/api': {}, 'globex/*': {} } })
    assert.equal(scopeOf(list, 'acme/api'), 'acme/api')
    assert.equal(scopeOf(list, 'globex/docs'), 'globex/*')
    assert.equal(scopeOf(list, 'initech/x'), null)
    assert.deepEqual(scopesOf(list), ['acme/api', 'globex/*'])
    const all = ok({ watch: { allow: 'all' } })
    assert.equal(scopeOf(all, 'anything/at-all'), '*')
    assert.deepEqual(scopesOf(all), ['*'])
  })

  it('refuses what it does not understand instead of guessing', () => {
    assert.match(error('all'), /table/)
    assert.match(error({ watchh: {} }), /unknown setting 'watchh'/)
    assert.match(error({ watch: { allow: 'everything' } }), /allow/)
    assert.match(error({ watch: { allow: 'all', extra: 1 } }), /watch\.extra/)
    assert.match(error({ watch: { safety_net_search_minutes: 0 } }), /1 to 1440/)
    assert.match(error({ watch: { safety_net_search_minutes: 2.5 } }), /whole number/)
    assert.match(error({ repos: { '*/*': {} } }), /not a repository/)
    assert.match(error({ repos: { acme: {} } }), /not a repository/)
    assert.match(error({ repos: { 'acme/api': { approve: 'yes' } } }), /true or false/)
    assert.match(error({ repos: { 'acme/api': { lane: 'draft' } } }), /repos\.acme\/api\.lane/)
    assert.match(error({ skip: { labels: 'wip' } }), /list/)
  })
})
