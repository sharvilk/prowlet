// Recording a repository id again: only where the stored id cannot be read.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { StoreError, openWatchStore } from '../../src/ports/watch-store.js'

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
