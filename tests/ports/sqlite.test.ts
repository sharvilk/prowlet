import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isSqliteWarning, loadSqlite } from '../../src/ports/sqlite.js'

describe('loading node:sqlite', () => {
  it('holds back only the experimental-feature warning about SQLite', () => {
    assert.equal(
      isSqliteWarning('SQLite is an experimental feature and might change at any time', [
        'ExperimentalWarning',
      ]),
      true,
    )
    const error = Object.assign(new Error('SQLite is an experimental feature'), {
      name: 'ExperimentalWarning',
    })
    assert.equal(isSqliteWarning(error, [{ type: 'ExperimentalWarning' }]), true)
    assert.equal(isSqliteWarning('SQLite is experimental', ['DeprecationWarning']), false)
    assert.equal(
      isSqliteWarning('Fetch is an experimental feature', ['ExperimentalWarning']),
      false,
    )
    assert.equal(isSqliteWarning('something', []), false)
  })

  it('loads the module and puts process.emitWarning back as it was', async () => {
    const before = process.emitWarning
    const { DatabaseSync } = await loadSqlite()
    assert.equal(process.emitWarning, before)
    const db = new DatabaseSync(':memory:')
    assert.equal((db.prepare('SELECT 1 AS one').get() as { one: number }).one, 1)
    db.close()
  })
})
