// When the owner's notes were last given to a review: one row per note, the time and how many reviews, written in
// one transaction, read back by the read-only reader, and the migration that adds the table.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, openWatchStateReadOnly, openWatchStore } from '../../src/ports/watch-store.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-memory-use-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('the use of the owner’s notes', () => {
  it('starts empty, and a call with no ids writes nothing', async () => {
    const store = await openWatchStore(':memory:')
    assert.deepEqual(store.listNoteUse(), [])
    store.markNotesShown([], 5)
    assert.deepEqual(store.listNoteUse(), [])
    store.close()
  })

  it('sets last used to the time and counts one review each, a note named twice counting once', async () => {
    const store = await openWatchStore(':memory:')
    store.markNotesShown(['m-00000001', 'm-00000002', 'm-00000001'], 100)
    store.markNotesShown(['m-00000001'], 250)
    const rows = store.listNoteUse().sort((a, b) => a.noteId.localeCompare(b.noteId))
    assert.deepEqual(rows, [
      { noteId: 'm-00000001', lastUsedAt: 250, timesShown: 2 },
      { noteId: 'm-00000002', lastUsedAt: 100, timesShown: 1 },
    ])
    store.close()
  })

  it('is read by the read-only reader, and a file from before the table reads as none', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.markNotesShown(['m-00000001'], 7)
    store.close()
    const reader = await openWatchStateReadOnly(path)
    assert.deepEqual(reader.listNoteUse(), [{ noteId: 'm-00000001', lastUsedAt: 7, timesShown: 1 }])
    reader.close()

    const { DatabaseSync } = await loadSqlite()
    const oldPath = join(dir, 'v22.db')
    const raw = new DatabaseSync(oldPath)
    for (const migration of MIGRATIONS.slice(0, 22)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 22')
    raw.close()
    const old = await openWatchStateReadOnly(oldPath)
    assert.deepEqual(old.listNoteUse(), [])
    old.close()
  })

  it('migrates a version 22 file to 23 with the table in place and its rows intact', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'v22.db')
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 22)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 22')
    raw.exec("INSERT INTO pull_retention (repo, number, closed_at) VALUES ('acme/api', 7, 99)")
    raw.close()
    const store = await openWatchStore(path)
    assert.deepEqual(
      store.listPullRetention().map((r) => r.closedAt),
      [99],
    )
    store.markNotesShown(['m-00000001'], 1)
    assert.equal(store.listNoteUse().length, 1)
    store.close()
    assert.equal(MIGRATIONS.length >= 23, true)
  })
})
