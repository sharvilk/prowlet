// The store's part of dismissing a finding: one live dismissal per finding of a pull request, an undo that keeps the row,
// pull requests kept apart, bad input refused, and a database from before the table.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { loadSqlite } from '../../src/ports/sqlite.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { MIGRATIONS, StoreError, openWatchStore } from '../../src/ports/watch-store.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-dismissals-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const KEY = 'src/a.ts|correctness|the loop skips the last row'
const input = (over: Record<string, unknown> = {}): Parameters<WatchStore['dismissFinding']>[0] =>
  ({
    repo: 'acme/api',
    number: 7,
    fingerprint: KEY,
    title: 'The loop skips the last row',
    reason: 'the last row is a footer by design',
    severity: 'minor' as const,
    security: false,
    headSha: 'a'.repeat(40),
    now: 1000,
    ...over,
  }) as Parameters<WatchStore['dismissFinding']>[0]

describe('dismissed findings in the store', () => {
  it('records a dismissal once, and reads it back', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.dismissFinding(input()), 'dismissed')
    assert.equal(store.dismissFinding(input({ now: 2000, reason: 'again' })), 'already')
    assert.deepEqual(store.listDismissals('acme/api', 7), [
      {
        fingerprint: KEY,
        title: 'The loop skips the last row',
        reason: 'the last row is a footer by design',
        severity: 'minor',
        security: false,
        headSha: 'a'.repeat(40),
        dismissedAt: 1000,
        revokedAt: null,
      },
    ])
    store.close()
  })

  it('keeps pull requests and repositories apart', async () => {
    const store = await openWatchStore(':memory:')
    store.dismissFinding(input())
    assert.deepEqual(store.listDismissals('acme/api', 8), [])
    assert.deepEqual(store.listDismissals('acme/web', 7), [])
    assert.equal(store.dismissFinding(input({ number: 8 })), 'dismissed')
    store.close()
  })

  it('an undo sets revoked_at and keeps the row; the finding can be dismissed again as a new row', async () => {
    const store = await openWatchStore(':memory:')
    store.dismissFinding(input())
    assert.equal(store.revokeDismissal('acme/api', 7, KEY, 1500), true)
    assert.equal(store.revokeDismissal('acme/api', 7, KEY, 1600), false, 'nothing live to undo')
    assert.deepEqual(
      store.listDismissals('acme/api', 7).map((d) => [d.dismissedAt, d.revokedAt]),
      [[1000, 1500]],
    )
    assert.equal(
      store.dismissFinding(input({ now: 2000, reason: 'second thoughts undone' })),
      'dismissed',
    )
    assert.deepEqual(
      store.listDismissals('acme/api', 7).map((d) => [d.dismissedAt, d.revokedAt]),
      [
        [2000, null],
        [1000, 1500],
      ],
      'newest first, nothing deleted',
    )
    store.close()
  })

  it('an undo of one pull request does not touch the same finding on another', async () => {
    const store = await openWatchStore(':memory:')
    store.dismissFinding(input())
    store.dismissFinding(input({ number: 8 }))
    assert.equal(store.revokeDismissal('acme/api', 7, KEY, 5), true)
    assert.equal(store.listDismissals('acme/api', 8)[0]?.revokedAt, null)
    store.close()
  })

  it('refuses input that is not a repository, a number, a time, a fingerprint, a title or a reason', async () => {
    const store = await openWatchStore(':memory:')
    for (const bad of [
      { repo: '' },
      { number: 0 },
      { number: 1.5 },
      { now: -1 },
      { fingerprint: '' },
      { reason: '' },
      { title: 3 },
      { severity: 'huge' },
      { security: 'yes' },
      { headSha: '' },
    ]) {
      assert.throws(() => store.dismissFinding(input(bad)), StoreError, JSON.stringify(bad))
    }
    assert.deepEqual(store.listDismissals('acme/api', 7), [])
    store.close()
  })

  it('has one live row at most per finding, by an index of its own', async () => {
    const path = join(dir, 'live.db')
    const store = await openWatchStore(path)
    store.dismissFinding(input())
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    assert.throws(() =>
      raw.exec(
        `INSERT INTO dismissed_findings (repo, number, fingerprint, title, reason, severity, security, head_sha, dismissed_at)
         VALUES ('acme/api', 7, '${KEY}', 't', 'r', 'minor', 0, 'h', 5)`,
      ),
    )
    raw.close()
  })

  it('reads a severity this version does not know as the narrowest one, so the dismissal reaches the least', async () => {
    const path = join(dir, 'unknown.db')
    const store = await openWatchStore(path)
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    raw.exec(
      `INSERT INTO dismissed_findings (repo, number, fingerprint, title, reason, severity, security, head_sha, dismissed_at)
       VALUES ('acme/api', 7, '${KEY}', 't', 'r', 'catastrophic', 0, 'h', 5)`,
    )
    raw.close()
    const again = await openWatchStore(path)
    assert.equal(again.listDismissals('acme/api', 7)[0]?.severity, 'nit')
    again.close()
  })

  it('a database from before the table gets it empty, and keeps its other rows', async () => {
    const path = join(dir, 'v18.db')
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 18)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 18')
    raw.exec(
      `INSERT INTO head_seen (repo, number, head_sha, first_seen_at, last_read_at) VALUES ('acme/api', 1, '${'a'.repeat(40)}', 5, 6)`,
    )
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(store.listDismissals('acme/api', 1), [])
    assert.equal(store.headSeenAt('acme/api', 1, 'a'.repeat(40)), 5)
    assert.equal(store.dismissFinding(input({ number: 1 })), 'dismissed')
    store.close()
  })

  it('the migration holds the table alone', () => {
    assert.ok((MIGRATIONS[18] ?? '').includes('CREATE TABLE dismissed_findings'))
    assert.ok(!MIGRATIONS.slice(0, 18).join('\n').includes('dismissed_findings'))
  })
})
