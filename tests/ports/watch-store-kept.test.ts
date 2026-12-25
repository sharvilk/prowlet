// The table of kept finder passes: what it holds, its limits, and every way a row goes.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  KEPT_BODY_CHARS,
  KEPT_CHARS_IN_ALL,
  KEPT_PASSES_IN_ALL,
  KEPT_PASSES_PER_PULL,
} from '../../src/core/keptPasses.js'
import type { KeptPassRow } from '../../src/core/keptPasses.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'

const NOW = 1_800_000_000_000
const DAY = 86_400_000

let dir: string
let store: WatchStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-kept-store-'))
  store = await openWatchStore(join(dir, 'state.db'))
  store.patchState({ lastSearchAt: NOW })
})
afterEach(async () => {
  store.close()
  await rm(dir, { recursive: true, force: true })
})

const row = (hash: string, createdAt = NOW): KeptPassRow => ({
  hash,
  pass: 'correctness',
  commit: 'c'.repeat(40),
  body: '{"reads":[],"findings":[]}',
  createdAt,
  usedAt: createdAt,
})
const save = (number: number, hash = 'h', createdAt = NOW): void =>
  store.saveKeptPass('Acme/API', number, row(hash, createdAt))
const has = (number: number, hash = 'h'): boolean =>
  store.findKeptPass('acme/api', number, hash) !== null

/** A job of pull request `number`, claimed. */
function claimed(number: number): number {
  store.saveCheck(
    {
      repo: 'acme/api',
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: NOW,
      fingerprint: null,
      detail: null,
    },
    {
      repo: 'acme/api',
      number,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      baseRef: 'main',
      title: 't',
      author: 'sam',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
  const job = store.claimNext(NOW)
  assert.ok(job)
  assert.equal(job.number, number)
  return job.id
}

describe('the kept passes', () => {
  it('gives a row back under any spelling of the repository, and replaces it under the same hash', () => {
    save(1)
    assert.deepEqual(store.findKeptPass('ACME/api', 1, 'h'), row('h'))
    store.saveKeptPass('acme/api', 1, { ...row('h'), commit: 'e'.repeat(40) })
    assert.equal(store.findKeptPass('acme/api', 1, 'h')?.commit, 'e'.repeat(40))
    assert.equal(store.findKeptPass('acme/api', 2, 'h'), null)
  })

  it('holds no more than the limit for one pull request, the oldest going first', () => {
    for (let i = 0; i <= KEPT_PASSES_PER_PULL; i++) save(1, `h${i}`, NOW + i)
    assert.equal(has(1, 'h0'), false)
    assert.equal(has(1, 'h1'), true)
    assert.equal(has(1, `h${KEPT_PASSES_PER_PULL}`), true)
  })

  it('holds no more than the limit in all', () => {
    for (let i = 0; i <= KEPT_PASSES_IN_ALL; i++) save(i + 1, 'h', NOW + i)
    assert.equal(has(1), false)
    assert.equal(has(2), true)
  })

  const plan = (number: number, at: number): void =>
    store.saveKeptPass('acme/api', number, { ...row('plan', at), pass: 'diagnosis' })

  it('holds the passes of 25 parts of five and their plan', () => {
    plan(1, NOW)
    for (let i = 0; i < 25 * 5; i++) save(1, `h${i}`, NOW + 1 + i)
    assert.equal(has(1, 'plan'), true)
    assert.equal(has(1, 'h0'), true)
  })

  it('never removes the plan while other rows of its pull request stand', () => {
    plan(1, NOW - 1000)
    for (let i = 0; i < KEPT_PASSES_PER_PULL + 5; i++) save(1, `h${i}`, NOW + i)
    assert.equal(has(1, 'plan'), true)
    // and in all: the oldest row of the store, among newer ones of many pull requests
    for (let i = 0; i < KEPT_PASSES_IN_ALL; i++) save(i + 2, 'h', NOW + 1000 + i)
    assert.equal(has(1, 'plan'), true)
  })

  it('removes the row longest unused, and taking a row is a use of it', () => {
    for (let i = 0; i < KEPT_PASSES_PER_PULL; i++) save(1, `h${i}`, NOW + i)
    assert.ok(store.findKeptPass('acme/api', 1, 'h0', NOW + 1000))
    save(1, 'last', NOW + 1001)
    assert.equal(has(1, 'h0'), true)
    assert.equal(has(1, 'h1'), false)
  })

  it('holds no more characters in all than its limit, whatever the number of rows', () => {
    const body = 'x'.repeat(KEPT_BODY_CHARS)
    const fit = Math.floor(KEPT_CHARS_IN_ALL / KEPT_BODY_CHARS)
    for (let i = 0; i <= fit; i++) {
      store.saveKeptPass('acme/api', i + 1, { ...row('h', NOW + i), body })
    }
    assert.equal(has(1), false)
    assert.equal(has(2), true)
    assert.equal(has(fit + 1), true)
  })

  it('removes them when the review is finished, and only then', () => {
    for (const [number, state] of [
      [1, 'done'],
      [2, 'failed'],
    ] as const) {
      const id = claimed(number)
      save(number)
      store.finish(id, state, NOW, 0, false)
    }
    assert.equal(has(1), false)
    assert.equal(has(2), true)
  })

  it('removes them for a dry run that finished', () => {
    const id = claimed(1)
    save(1)
    store.finish(id, 'done', NOW, 0, true)
    assert.equal(has(1), false)
  })

  it('keeps them when the job of a merged pull request is dropped as not open', () => {
    const id = claimed(1)
    save(1)
    store.retire(id, 'dropped', 'not_open', NOW)
    assert.equal(has(1), true)
  })

  it('removes the ones of one pull request when asked', () => {
    save(1)
    save(2)
    store.forgetKeptPasses('ACME/api', 1)
    assert.deepEqual([has(1), has(2)], [false, true])
  })

  it('removes them when the job is dropped, and keeps them when a newer commit supersedes it', () => {
    for (const [number, state] of [
      [1, 'dropped'],
      [2, 'superseded'],
    ] as const) {
      const id = claimed(number)
      save(number)
      store.retire(id, state, null, NOW)
    }
    assert.equal(has(1), false)
    assert.equal(has(2), true)
  })

  it('removes them when the pull request is read as closed, not merged, or leaves the watch list', () => {
    for (const number of [1, 2, 3, 4, 5]) save(number)
    store.noteHeadSeen('acme/api', 1, 'a'.repeat(40), NOW, 'closed')
    store.noteHeadSeen('acme/api', 2, 'a'.repeat(40), NOW, 'merged')
    store.noteHeadSeen('acme/api', 3, 'a'.repeat(40), NOW, 'open')
    for (const [number, reason] of [
      [4, 'not_open'],
      [5, 'repo_not_allowed'],
    ] as const) {
      // `not_open` does not say whether it was merged: whoever read the pull request removes them
      store.saveCheck({
        repo: 'acme/api',
        number,
        seenUpdatedAt: null,
        verdict: 'skipped',
        reason,
        baseline: false,
        checkedAt: NOW,
        fingerprint: null,
        detail: null,
      })
    }
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((n) => has(n)),
      [false, true, true, true, false],
    )
  })

  it('removes a closed pull request’s by the sweep, and leaves a merged one’s', () => {
    for (const [number, state] of [
      [1, 'closed'],
      [2, 'merged'],
    ] as const) {
      store.noteHeadSeen('acme/api', number, 'a'.repeat(40), NOW, state)
      save(number)
    }
    store.sweepRetention(NOW, 7)
    assert.deepEqual([has(1), has(2)], [false, true])
  })

  it('removes them after two days, by the retention sweep', () => {
    save(1, 'old', NOW - 2 * DAY)
    save(1, 'young', NOW - 2 * DAY + 1)
    assert.equal(store.sweepRetention(NOW, 7).deleted['kept_passes'], 1)
    assert.equal(has(1, 'old'), false)
    assert.equal(has(1, 'young'), true)
  })

  it('removes all of them when asked', () => {
    save(1)
    save(2)
    store.clearKeptPasses()
    assert.equal(has(1) || has(2), false)
  })
})
