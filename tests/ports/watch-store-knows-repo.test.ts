// `knowsRepo`: whether PRowlet has ever held a job for a repository or pinned it, as the window needs to accept a note.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { StoreError, openWatchStore } from '../../src/ports/watch-store.js'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

const job = (repo: string): NewJob => ({
  repo,
  number: 7,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 'Add retry',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
})

describe('knowsRepo', () => {
  it('is false for a repository PRowlet has never seen, and true once a job or a pin carries it', () => {
    assert.equal(store.knowsRepo('acme/api'), false)
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 7,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: 1,
        fingerprint: null,
        detail: null,
      },
      job('acme/api'),
    )
    assert.equal(store.knowsRepo('acme/api'), true)
    assert.equal(store.knowsRepo('acme/web'), false)
    store.pinRepository('acme/web', '5001', 1)
    assert.equal(store.knowsRepo('acme/web'), true)
    assert.equal(store.knowsRepo('acme/other'), false)
  })

  it('looks at the whole name: a repository that only starts the same is not known', () => {
    store.pinRepository('acme/api', '5001', 1)
    assert.equal(store.knowsRepo('acme/ap'), false)
    assert.equal(store.knowsRepo('acme/api2'), false)
    assert.equal(store.knowsRepo('ACME/API'), false)
  })

  it('refuses an empty name', () => {
    assert.throws(() => store.knowsRepo(''), StoreError)
  })
})

describe('listKnownRepos', () => {
  it('lists every repository a job or a pin carries once, by name, and nothing for an empty store', () => {
    assert.deepEqual(store.listKnownRepos(), [])
    store.pinRepository('acme/web', '5001', 1)
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 7,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: 1,
        fingerprint: null,
        detail: null,
      },
      job('acme/api'),
    )
    store.pinRepository('acme/api', '5002', 1)
    assert.deepEqual(store.listKnownRepos(), ['acme/api', 'acme/web'])
  })
})
