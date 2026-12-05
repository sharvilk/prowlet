import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { RETRY_SKIPPED_AFTER_MS, decisionFingerprint, needsCheck } from '../../src/core/recheck.js'
import { parseWatchConfig } from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'
import type { StoredCheck, Viewer } from '../../src/core/watch-types.js'

function config(raw: unknown): WatchConfig {
  const parsed = parseWatchConfig(raw)
  assert.ok(parsed.ok)
  return parsed.config
}
const viewer: Viewer = { login: 'Riley', teamIds: [2, 1] }
const NOW = 1_000_000_000

describe('the fingerprint of a decision', () => {
  const base = config({ watch: { allow: 'all' } })
  const fp = (c: WatchConfig, v: Viewer = viewer): string => decisionFingerprint(c, v, 'acme/api')

  it('does not change with ordering or case', () => {
    assert.equal(fp(base), fp(base, { login: 'riley', teamIds: [1, 2] }))
  })

  it('changes with what a decision depended on', () => {
    const was = fp(base)
    assert.notEqual(was, fp(base, { ...viewer, teamIds: null }))
    assert.notEqual(was, fp(base, { ...viewer, teamIds: [1] }))
    assert.notEqual(was, fp(base, { login: 'someone', teamIds: [1, 2] }))
    assert.notEqual(
      was,
      fp(config({ watch: { allow: 'all' }, repos: { 'acme/api': { teams: false } } })),
    )
    assert.notEqual(was, fp(config({ watch: { allow: 'all' }, skip: { labels: ['wip'] } })))
    assert.notEqual(was, fp(config({ repos: { 'globex/*': {} } })), 'no longer allowed')
  })

  it('ignores a setting for another repository', () => {
    const other = config({ watch: { allow: 'all' }, repos: { 'globex/docs': { teams: false } } })
    assert.equal(fp(base), fp(other))
  })
})

describe('when a decided pull request is read again', () => {
  const known = (over: Partial<StoredCheck> = {}): StoredCheck => ({
    repo: 'acme/api',
    number: 1,
    seenUpdatedAt: 't1',
    verdict: 'skipped',
    reason: 'draft',
    baseline: false,
    checkedAt: NOW,
    fingerprint: 'f1',
    detail: null,
    ...over,
  })

  it('reads one never seen, or still pending', () => {
    assert.equal(needsCheck(undefined, 't1', 'f1', NOW), true)
    assert.equal(needsCheck(known({ verdict: 'pending' }), 't1', 'f1', NOW), true)
  })

  it('leaves an unchanged hit with an unchanged basis alone', () => {
    assert.equal(needsCheck(known(), 't1', 'f1', NOW + RETRY_SKIPPED_AFTER_MS * 10), false)
  })

  it('reads again when the hit or the basis changed', () => {
    assert.equal(needsCheck(known(), 't2', 'f1', NOW), true)
    assert.equal(needsCheck(known(), 't1', 'f2', NOW), true)
    assert.equal(needsCheck(known({ fingerprint: null }), 't1', 'f1', NOW), true)
  })

  it('tries a refusal that may be temporary again after a long wait, and not before', () => {
    const forbidden = known({ reason: 'forbidden' })
    assert.equal(needsCheck(forbidden, 't1', 'f1', NOW + RETRY_SKIPPED_AFTER_MS - 1), false)
    assert.equal(needsCheck(forbidden, 't1', 'f1', NOW + RETRY_SKIPPED_AFTER_MS), true)
    assert.equal(
      needsCheck(known({ reason: 'unreadable' }), 't1', 'f1', NOW + RETRY_SKIPPED_AFTER_MS),
      true,
    )
  })
})
