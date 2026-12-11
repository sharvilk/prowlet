// `finish` writes the approval hold for a job that is reviewed again: the job keeps its one hold row, and the new hold
// reopens it. An old settled hold must never stand in for a new live one, and a repeat of the same live unconfirmed
// hold keeps the start of its give-up day.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { NewOutcome, WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-06T20:00:00Z')
const REPO = 'acme/api'
const NUMBER = 3
const HEAD = sha(0xa1)

const held: Omit<NewOutcome, 'postedHead' | 'repositoryId'> = {
  kind: 'posted',
  reviewId: 3001,
  holdsApproval: true,
}
const unconfirmed: Omit<NewOutcome, 'postedHead' | 'repositoryId'> = {
  kind: 'needs_you',
  reviewId: null,
  unconfirmedApproval: true,
}

async function withStore(run: (store: WatchStore, path: string) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'prowlet-hold-'))
  const path = join(folder, 'state.db')
  const store = await openWatchStore(path)
  try {
    await run(store, path)
  } finally {
    store.close()
    rmSync(folder, { recursive: true, force: true })
  }
}

function queue(store: WatchStore): number {
  store.saveCheck(
    {
      repo: REPO,
      number: NUMBER,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 60_000,
      fingerprint: null,
      detail: null,
    },
    {
      repo: REPO,
      number: NUMBER,
      headSha: HEAD,
      baseSha: sha(0xb1),
      baseRef: 'main',
      title: 'a pull request',
      author: 'sam-author',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
  const claimed = store.claimNext(T0 - 50_000)
  assert.ok(claimed)
  return claimed.id
}

const finish = (
  store: WatchStore,
  id: number,
  at: number,
  outcome: Omit<NewOutcome, 'postedHead' | 'repositoryId'>,
): void =>
  store.finish(id, 'done', at, 0, false, undefined, {
    ...outcome,
    postedHead: HEAD,
    repositoryId: '5001',
  })

/** The job is `reviewing` again, as a re-ask followed by a claim leaves it. */
async function reviewAgain(path: string): Promise<void> {
  const sqlite = await loadSqlite()
  const db = new sqlite.DatabaseSync(path)
  try {
    db.exec(`UPDATE jobs SET state = 'reviewing'`)
  } finally {
    db.close()
  }
}

describe('a job reviewed again reopens its hold', () => {
  it('an earlier settled held hold does not block the new unconfirmed one (the publish step’s write, after a real re-ask)', async () => {
    await withStore(async (store) => {
      const id = queue(store)
      finish(store, id, T0 - 40_000, held)
      assert.equal(
        store.requestReview(REPO, NUMBER, T0 - 30_000, { head: HEAD, answer: 'gone' }),
        'again',
      )
      assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
      assert.equal(store.claimNext(T0 - 20_000)?.id, id)
      finish(store, id, T0, unconfirmed)
      const holds = store.listOpenApprovalHolds(REPO, NUMBER)
      assert.deepEqual(
        holds.map((h) => [h.jobId, h.kind, h.heldAt, h.nextCheckAt, h.headSha, h.repositoryId]),
        [[id, 'unconfirmed', T0, T0, HEAD, '5001']],
      )
      assert.equal(store.hasLiveApprovalHold(REPO, NUMBER), true)
    })
  })

  it('a settled unconfirmed hold is reopened with a fresh held_at', async () => {
    await withStore(async (store, path) => {
      const id = queue(store)
      finish(store, id, T0 - 40_000, unconfirmed)
      store.settleApprovalHold(id, T0 - 30_000)
      await reviewAgain(path)
      finish(store, id, T0, unconfirmed)
      assert.deepEqual(
        store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.kind, h.heldAt, h.nextCheckAt]),
        [['unconfirmed', T0, T0]],
      )
    })
  })

  it('the same live unconfirmed hold written again keeps the start of its give-up day and is checked now', async () => {
    await withStore(async (store, path) => {
      const id = queue(store)
      finish(store, id, T0 - 3_600_000, unconfirmed)
      store.deferApprovalHold(id, T0 + 9_999_000)
      await reviewAgain(path)
      finish(store, id, T0, unconfirmed)
      assert.deepEqual(
        store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.kind, h.heldAt, h.nextCheckAt]),
        [['unconfirmed', T0 - 3_600_000, T0]],
      )
    })
  })

  it('a live unconfirmed hold is never downgraded to a held one at the same head', async () => {
    await withStore(async (store, path) => {
      const id = queue(store)
      finish(store, id, T0 - 3_600_000, unconfirmed)
      await reviewAgain(path)
      finish(store, id, T0, held)
      assert.deepEqual(
        store.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.kind, h.heldAt]),
        [['unconfirmed', T0 - 3_600_000]],
      )
    })
  })

  it('a finish for a job that is not being reviewed writes no hold, as before', async () => {
    await withStore(async (store) => {
      const id = queue(store)
      finish(store, id, T0 - 40_000, held)
      store.settleApprovalHold(id, T0 - 30_000)
      finish(store, id, T0, unconfirmed)
      assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
    })
  })
})
