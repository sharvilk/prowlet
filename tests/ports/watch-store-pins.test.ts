// Recording a repository id again: only where the stored id cannot be read.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { StoreError, openWatchStateReadOnly, openWatchStore } from '../../src/ports/watch-store.js'

let dir: string
let path: string
let store: WatchStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-pins-'))
  path = join(dir, 'state.db')
  store = await openWatchStore(path)
})
afterEach(async () => {
  store.close()
  await rm(dir, { recursive: true, force: true })
})

/** Edits a recorded id by hand, as a damaged or hand-edited file would hold it. */
async function damage(repo: string, value: string | number): Promise<void> {
  const { DatabaseSync } = await loadSqlite()
  const raw = new DatabaseSync(path)
  raw.prepare('UPDATE repo_pins SET repository_id = ? WHERE repo = ?').run(value, repo)
  raw.close()
}

describe('rerecordUnreadablePin', () => {
  it('records the id for a pin whose stored value is not digits, and keeps the repository name', async () => {
    store.pinRepository('acme/api', '5001', 1)
    store.pinRepository('acme/web', '77', 1)
    await damage('acme/api', 'not-a-number')
    assert.equal(store.getPin('acme/api'), null)
    assert.equal(store.rerecordUnreadablePin('acme/api', '9001', 5), 'recorded')
    assert.equal(store.getPin('acme/api'), '9001')
    assert.equal(store.getPin('acme/web'), '77')
    assert.deepEqual(
      store.listPins().find((p) => p.repo === 'acme/api'),
      { repo: 'acme/api', repositoryId: '9001', pinnedAt: 5 },
    )
  })

  it('treats an empty, a too long and a non-text stored value as unreadable', async () => {
    for (const [i, bad] of ['', '1'.repeat(21), 42.5].entries()) {
      const repo = `acme/r${i}`
      store.pinRepository(repo, '5', 1)
      await damage(repo, bad)
      assert.equal(store.getPin(repo), null)
      assert.equal(store.rerecordUnreadablePin(repo, '8', 2), 'recorded', `value ${String(bad)}`)
      assert.equal(store.getPin(repo), '8')
    }
  })

  it('never replaces an id that reads fine, whatever the new id is', () => {
    store.pinRepository('acme/api', '5001', 1)
    assert.equal(store.rerecordUnreadablePin('acme/api', '9999', 5), 'readable')
    assert.equal(store.getPin('acme/api'), '5001')
    assert.equal(store.listPins()[0]?.pinnedAt, 1)
  })

  it('changes nothing for a repository that has no pin', () => {
    assert.equal(store.rerecordUnreadablePin('acme/api', '9', 5), 'absent')
    assert.deepEqual(store.listPins(), [])
  })

  it('refuses an id that is not 1 to 20 digits', async () => {
    store.pinRepository('acme/api', '5', 1)
    await damage('acme/api', 'x')
    for (const bad of ['', 'abc', '1'.repeat(21), '-4']) {
      assert.throws(() => store.rerecordUnreadablePin('acme/api', bad, 5), StoreError)
    }
    assert.equal(store.getPin('acme/api'), null)
  })
})

describe('listRecordedRepositoryIds', () => {
  const A = 'a'.repeat(40)

  async function record(repo: string, number: number, id: string): Promise<void> {
    store.saveCheck(
      {
        repo,
        number,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: 1,
        fingerprint: null,
        detail: null,
      },
      {
        repo,
        number,
        headSha: A,
        baseSha: 'c'.repeat(40),
        baseRef: 'main',
        title: 't',
        author: 'sam',
        via: 'user',
        state: 'queued',
        source: 'search',
      },
    )
    const { DatabaseSync } = await loadSqlite()
    const db = new DatabaseSync(path)
    db.prepare('UPDATE jobs SET repository_id = ? WHERE repo = ? AND number = ?').run(
      id,
      repo,
      number,
    )
    db.close()
  }

  async function outcome(repo: string, number: number, id: string, kind: string): Promise<void> {
    await record(repo, number, id)
    const { DatabaseSync } = await loadSqlite()
    const db = new DatabaseSync(path)
    db.prepare('UPDATE jobs SET outcome = ? WHERE repo = ? AND number = ?').run(kind, repo, number)
    db.close()
  }

  it('gives the distinct ids of one repository’s outcomes and approval holds, and nothing of another', async () => {
    await record('acme/api', 1, '9001')
    await record('acme/api', 2, '9001')
    await record('acme/web', 1, '77')
    const { DatabaseSync } = await loadSqlite()
    const db = new DatabaseSync(path)
    db.exec(
      `INSERT INTO approval_holds (job_id, kind, repo, number, head_sha, base_ref, repository_id, held_at, next_check_at)
       VALUES (50, 'held', 'acme/api', 3, '${A}', 'main', '123', 1, 1)`,
    )
    db.close()
    assert.deepEqual(store.listRecordedRepositoryIds('acme/api'), {
      all: ['123', '9001'],
      approvalBacked: ['123'],
    })
    assert.deepEqual(store.listRecordedRepositoryIds('acme/web'), {
      all: ['77'],
      approvalBacked: [],
    })
    assert.deepEqual(store.listRecordedRepositoryIds('acme/none'), { all: [], approvalBacked: [] })
    const reader = await openWatchStateReadOnly(path)
    assert.deepEqual(reader.listRecordedRepositoryIds('acme/api'), {
      all: ['123', '9001'],
      approvalBacked: ['123'],
    })
    reader.close()
  })

  it('counts only approval holds and approved outcomes as approval-backed', async () => {
    await outcome('acme/api', 1, '11', 'needs_you')
    await outcome('acme/api', 2, '22', 'draft')
    await outcome('acme/api', 3, '33', 'posted')
    assert.deepEqual(store.listRecordedRepositoryIds('acme/api'), {
      all: ['11', '22', '33'],
      approvalBacked: [],
    })
    await outcome('acme/api', 4, '44', 'approved')
    assert.deepEqual(store.listRecordedRepositoryIds('acme/api').approvalBacked, ['44'])
  })

  it('on a file from before approval holds still reads the outcome rows, through the read-only reader', async () => {
    await outcome('acme/api', 1, '9001', 'approved')
    await outcome('acme/api', 2, '5', 'needs_you')
    const { DatabaseSync } = await loadSqlite()
    const db = new DatabaseSync(path)
    db.exec('DROP TABLE approval_holds')
    db.close()
    const reader = await openWatchStateReadOnly(path)
    assert.deepEqual(reader.listRecordedRepositoryIds('acme/api'), {
      all: ['5', '9001'],
      approvalBacked: ['9001'],
    })
    reader.close()
  })
})
