// The two approval switches that are not a repository setting: the switch in code and the owner's switch.
// Only an exact `false` stored for the owner's switch means approvals are on.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { APPROVAL_ENABLED, approvalsOn, codeSwitch } from '../../src/core/approvalSwitch.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { openWatchStore } from '../../src/ports/watch-store.js'

const on = (value: unknown): boolean => approvalsOn({ approvalsOff: value as boolean })

describe('the owner’s switch', () => {
  it('is on only for an exact false', () => {
    assert.equal(on(false), true)
  })

  it('is off for everything else, a damaged value included', () => {
    for (const value of [
      true,
      undefined,
      null,
      'false',
      'true',
      0,
      1,
      '',
      {},
      [],
      [false],
      Number.NaN,
    ]) {
      assert.equal(on(value), false, String(value))
    }
  })

  it('a damaged stored value is off, end to end through the state database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prowlet-switch-'))
    try {
      const path = join(dir, 'state.db')
      const store = await openWatchStore(path)
      assert.equal(approvalsOn(store.getState()), true, 'unset is on')
      store.patchState({ approvalsOff: true })
      assert.equal(approvalsOn(store.getState()), false)
      store.patchState({ approvalsOff: false })
      assert.equal(approvalsOn(store.getState()), true)
      store.close()
      const { DatabaseSync } = await loadSqlite()
      for (const stored of ['"false"', '0', 'null', '"off"', '[false]']) {
        const raw = new DatabaseSync(path)
        raw.prepare(`INSERT OR REPLACE INTO kv (key, value) VALUES ('approvalsOff', ?)`).run(stored)
        raw.close()
        const again = await openWatchStore(path)
        assert.equal(approvalsOn(again.getState()), false, stored)
        again.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('the switch in code', () => {
  it('is off, and a test’s override replaces it either way', () => {
    assert.equal(APPROVAL_ENABLED, false)
    assert.equal(codeSwitch(), false)
    assert.equal(codeSwitch(undefined), false)
    assert.equal(codeSwitch(true), true)
    assert.equal(codeSwitch(false), false)
  })
})
