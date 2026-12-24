// `finish` writes the approval hold for a job that is reviewed again: the job keeps its one hold row, and the new hold
// reopens it. An old settled hold must never stand in for a new live one, and a repeat of the same live unconfirmed
// hold keeps the start of its give-up day.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { HELD_MINORS_MAX_CHARS } from '../../src/core/watch-ports.js'
import type { NewOutcome, WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, openWatchStore } from '../../src/ports/watch-store.js'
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

describe('a hold that approves with comments keeps its verdict', () => {
  const verdict = {
    gate: 'REVISE',
    reasons: [],
    reviewedHead: HEAD,
    blocking: 1,
    blockingMinors: 1,
    blockingMajors: 0,
    blockingSecurity: 0,
    blockingIntent: 0,
    dropped: 0,
    refutedTrace: 0,
    questions: 0,
    nits: 0,
    earlierFixed: 0,
    earlierStill: 0,
    earlierUnsure: 0,
    lowered: 0,
    notOpened: [],
    unreadFiles: 0,
    deletionsUnsearched: false,
    riskFiles: [],
    lensesRan: ['intent'],
    redactions: 0,
    tooBig: false,
  }

  it('is read back as it was written, after the database is closed and opened again', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-hold-'))
    const path = join(folder, 'state.db')
    try {
      const first = await openWatchStore(path)
      const id = queue(first)
      finish(first, id, T0, { ...held, heldMinors: { verdict, keys: ['k1'] } })
      first.close()
      const second = await openWatchStore(path)
      try {
        assert.deepEqual(
          second.listOpenApprovalHolds(REPO, NUMBER).map((h) => [h.jobId, h.kind, h.minors]),
          [[id, 'held', { verdict, keys: ['k1'] }]],
        )
        assert.deepEqual(
          second.listApprovalHolds(null, T0).map((h) => h.minors),
          [{ verdict, keys: ['k1'] }],
        )
      } finally {
        second.close()
      }
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('is none on a hold that waits for something else, and the new hold of a job replaces the old verdict', async () => {
    await withStore(async (store, path) => {
      const id = queue(store)
      finish(store, id, T0 - 40_000, { ...held, heldMinors: { verdict, keys: ['k1'] } })
      store.settleApprovalHold(id, T0 - 30_000)
      await reviewAgain(path)
      finish(store, id, T0, held)
      assert.deepEqual(
        store.listOpenApprovalHolds(REPO, NUMBER).map((h) => h.minors),
        [null],
      )
    })
  })

  it('reads text that is not a verdict as unreadable, which never approves', async () => {
    await withStore(async (store, path) => {
      const id = queue(store)
      finish(store, id, T0, { ...held, heldMinors: { verdict, keys: ['k1'] } })
      const sqlite = await loadSqlite()
      const db = new sqlite.DatabaseSync(path)
      try {
        for (const text of [
          'not json',
          '[]',
          '"text"',
          '{}',
          '{"verdict":{},"keys":[1]}',
          '{"verdict":[],"keys":[]}',
        ]) {
          db.prepare('UPDATE approval_holds SET minors = ?').run(text)
          assert.deepEqual(
            store.listOpenApprovalHolds(REPO, NUMBER).map((h) => h.minors),
            ['unreadable'],
            text,
          )
        }
      } finally {
        db.close()
      }
    })
  })

  it('is refused on an outcome that holds nothing, and when it is too large', async () => {
    await withStore(async (store) => {
      const id = queue(store)
      assert.throws(
        () =>
          finish(store, id, T0, {
            kind: 'posted',
            reviewId: 3001,
            heldMinors: { verdict, keys: [] },
          }),
        /only a held approval can keep a verdict/,
      )
      assert.throws(
        () =>
          finish(store, id, T0, {
            ...held,
            heldMinors: {
              verdict: { ...verdict, reasons: ['x'.repeat(HELD_MINORS_MAX_CHARS)] },
              keys: [],
            },
          }),
        /too large/,
      )
      assert.deepEqual(store.listOpenApprovalHolds(REPO, NUMBER), [])
    })
  })
})

describe('migration 29', () => {
  it('is only the column that keeps the verdict, and a version 28 file keeps its holds with none', async () => {
    assert.equal(MIGRATIONS.length, 30)
    const sql = MIGRATIONS[28] ?? ''
    assert.match(sql, /ALTER TABLE approval_holds ADD COLUMN minors TEXT;/)
    assert.doesNotMatch(sql, /DROP |RENAME|DELETE |UPDATE |NOT NULL/)

    const folder = mkdtempSync(join(tmpdir(), 'prowlet-hold-'))
    const path = join(folder, 'state.db')
    try {
      const sqlite = await loadSqlite()
      const raw = new sqlite.DatabaseSync(path)
      for (const migration of MIGRATIONS.slice(0, 28)) raw.exec(migration)
      raw.exec('PRAGMA user_version = 28')
      raw.exec(`INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, attempts, findings, dry, created_at, updated_at, outcome, review_id, posted_head, repository_id, outcome_at)
                VALUES ('acme/api', 3, '${HEAD}', '${'b'.repeat(40)}', 'main', 't', 'sam', 'user', 'done', 'search', 1, 0, 0, 5, 6, 'posted', 77, '${HEAD}', '5001', 9)`)
      raw.exec(`INSERT INTO approval_holds (job_id, kind, repo, number, head_sha, base_ref, repository_id, held_at, next_check_at)
                VALUES (1, 'held', 'acme/api', 3, '${HEAD}', 'main', '5001', 9, 9)`)
      raw.close()
      const store = await openWatchStore(path)
      try {
        assert.deepEqual(
          store.listOpenApprovalHolds('acme/api', 3).map((h) => [h.kind, h.minors]),
          [['held', null]],
        )
      } finally {
        store.close()
      }
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
