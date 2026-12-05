// The ports README lists the keys the state is stored under. They are the field names of the
// watcher's state, so the list is compared with the code rather than trusted.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import { openWatchStore } from '../../src/ports/watch-store.js'

const README = join(import.meta.dirname, '..', '..', '..', 'src', 'ports', 'README.md')

function documentedKeys(): string[] {
  const text = readFileSync(README, 'utf8')
  const block = /<!-- kv-keys:start -->([\s\S]*?)<!-- kv-keys:end -->/.exec(text)
  assert.ok(block, 'the README marks its list of stored keys')
  return [...(block[1] ?? '').matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1] as string)
}

describe('the stored keys the README lists', () => {
  it('are exactly the fields of the watcher state', () => {
    assert.deepEqual([...documentedKeys()].sort(), Object.keys(INITIAL_WATCH_STATE).sort())
  })

  it('are the keys really written to the kv table', async () => {
    const store = await openWatchStore(':memory:')
    store.patchState({ ...INITIAL_WATCH_STATE })
    assert.deepEqual(Object.keys(store.getState()).sort(), documentedKeys().sort())
    store.close()
  })
})
