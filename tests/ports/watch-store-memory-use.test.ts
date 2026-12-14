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
      { noteId: 'm-00000001', lastUsedAt: 250, timesShown: 2, timesSetAside: 0 },
      { noteId: 'm-00000002', lastUsedAt: 100, timesShown: 1, timesSetAside: 0 },
    ])
    store.close()
  })

  it('is read by the read-only reader, and a file from before the table reads as none', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    store.markNotesShown(['m-00000001'], 7)
    store.close()
    const reader = await openWatchStateReadOnly(path)
    assert.deepEqual(reader.listNoteUse(), [
      { noteId: 'm-00000001', lastUsedAt: 7, timesShown: 1, timesSetAside: 0 },
    ])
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

  it('counts each finding a note set aside, writes a row for a note never shown, and leaves the shown count alone', async () => {
    const store = await openWatchStore(':memory:')
    store.markNotesSetAside([], 5)
    assert.deepEqual(store.listNoteUse(), [])
    store.markNotesShown(['m-00000001'], 100)
    store.markNotesSetAside(['m-00000001', 'm-00000001', 'm-00000002'], 200)
    store.markNotesSetAside(['m-00000001'], 300)
    const rows = store.listNoteUse().sort((a, b) => a.noteId.localeCompare(b.noteId))
    assert.deepEqual(rows, [
      { noteId: 'm-00000001', lastUsedAt: 300, timesShown: 1, timesSetAside: 3 },
      { noteId: 'm-00000002', lastUsedAt: 200, timesShown: 0, timesSetAside: 1 },
    ])
    store.close()
  })

  it('reads a version 23 file, which has no count of findings set aside, as zero', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'v23.db')
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 23)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 23')
    raw.exec(
      "INSERT INTO memory_use (note_id, last_used_at, times_shown) VALUES ('m-00000001', 9, 2)",
    )
    raw.close()
    const reader = await openWatchStateReadOnly(path)
    assert.deepEqual(reader.listNoteUse(), [
      { noteId: 'm-00000001', lastUsedAt: 9, timesShown: 2, timesSetAside: 0 },
    ])
    reader.close()
    const store = await openWatchStore(path)
    store.markNotesSetAside(['m-00000001'], 10)
    assert.equal(store.listNoteUse()[0]?.timesSetAside, 1)
    store.close()
  })
})
