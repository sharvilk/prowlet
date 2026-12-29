// The request ledger: one row per request for changes PRowlet wrote, logged before the write, with one live row per
// pull request as a fact of the store, and migration 26 that adds it without touching anything that was there.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { NewOutcome, NewReviewRecord, WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, StoreError, openWatchStore } from '../../src/ports/watch-store.js'
import { sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-06T20:00:00Z')
const REPO = 'acme/api'
const HEAD = sha(0xa1)

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-requests-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A finished job on pull request `number`, as the review of a request would leave it; returns the job id. */
function job(
  store: WatchStore,
  number: number,
  outcome?: Omit<NewOutcome, 'postedHead' | 'repositoryId'>,
  head = HEAD,
): number {
  store.saveCheck(
    {
      repo: REPO,
      number,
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
      number,
      headSha: head,
      baseSha: sha(0xb1),
      baseRef: 'main',
      title: 'a title',
      author: 'sam-author',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
  const claimed = store.claimNext(T0 - 50_000)
  assert.ok(claimed)
  store.finish(
    claimed.id,
    'done',
    T0 - 40_000,
    0,
    false,
    undefined,
    outcome === undefined ? undefined : { ...outcome, postedHead: head, repositoryId: '5001' },
  )
  return claimed.id
}

const log = (store: WatchStore, jobId: number, number: number, repo = REPO) =>
  store.logChangeRequest({ jobId, repo, number, headSha: HEAD, repositoryId: '5001', now: T0 })

describe('the request ledger', () => {
  it('keeps the finding keys a request rests on, and reads a damaged list as none', async () => {
    const store = await openWatchStore(':memory:')
    const id = job(store, 1, { kind: 'posted', reviewId: 11 })
    store.logChangeRequest({
      jobId: id,
      repo: REPO,
      number: 1,
      headSha: HEAD,
      repositoryId: '5001',
      now: T0,
      findingKeys: ['a.ts|security|x', 'a.ts|security|x', 'b.ts|correctness|y'],
    })
    assert.deepEqual(store.liveChangeRequest(REPO, 1)?.findingKeys, [
      'a.ts|security|x',
      'b.ts|correctness|y',
    ])
    const other = job(store, 2, { kind: 'posted', reviewId: 12 })
    assert.equal(log(store, other, 2), 'logged')
    assert.deepEqual(store.liveChangeRequest(REPO, 2)?.findingKeys, [], 'no keys given: none')
    const base = { repo: REPO, number: 3, headSha: HEAD, repositoryId: '5001', now: T0 }
    assert.throws(
      () => store.logChangeRequest({ ...base, jobId: id + 50, findingKeys: [''] }),
      StoreError,
    )
    assert.throws(
      () =>
        store.logChangeRequest({
          ...base,
          jobId: id + 50,
          findingKeys: Array.from({ length: 201 }, (_, n) => `k${n}`),
        }),
      StoreError,
    )
    store.close()
  })

  it('logs a row first as writing, then records its review as standing, then settles it', async () => {
    const store = await openWatchStore(':memory:')
    const id = job(store, 1, { kind: 'posted', reviewId: 11 })
    assert.equal(store.liveChangeRequest(REPO, 1), null)
    assert.equal(log(store, id, 1), 'logged')
    const writing = store.liveChangeRequest(REPO, 1)
    assert.deepEqual(
      [writing?.state, writing?.reviewId, writing?.headSha, writing?.repositoryId, writing?.jobId],
      ['writing', null, HEAD, '5001', id],
    )
    assert.deepEqual(store.changeRequestIds(REPO, 1), [], 'a row without a review owns no review')
    assert.equal(store.recordChangeRequest(id, 7001, T0 + 5), true)
    assert.equal(
      store.recordChangeRequest(id, 7002, T0 + 6),
      false,
      'only a writing row takes a review',
    )
    const standing = store.liveChangeRequest(REPO, 1)
    assert.deepEqual(
      [standing?.state, standing?.reviewId, standing?.standingAt],
      ['standing', 7001, T0 + 5],
    )
    assert.deepEqual(store.changeRequestIds(REPO, 1), [7001])
    assert.equal(store.settleChangeRequest(id, 'fixed', T0 + 9), true)
    assert.equal(
      store.settleChangeRequest(id, 'closed', T0 + 10),
      false,
      'a settled row is history',
    )
    assert.equal(store.liveChangeRequest(REPO, 1), null)
    assert.deepEqual(store.changeRequestIds(REPO, 1), [7001], 'a settled row keeps its review id')
    assert.deepEqual(store.listStandingChangeRequests(), [])
    store.close()
  })

  it('lets one live row stand per pull request, and a new one once it is settled', async () => {
    const store = await openWatchStore(':memory:')
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    const b = job(store, 1, { kind: 'posted', reviewId: 12 }, sha(0xa2))
    assert.equal(log(store, a, 1), 'logged')
    assert.equal(log(store, b, 1), 'already', 'a second request while one is live writes nothing')
    assert.equal(log(store, a, 1), 'already', 'the same job twice is no second row')
    store.recordChangeRequest(a, 7001, T0)
    assert.equal(log(store, b, 1), 'already', 'a standing one blocks too')
    store.settleChangeRequest(a, 'owner_dismissed', T0 + 1)
    assert.equal(log(store, b, 1), 'logged')
    store.close()
  })

  it('lets a job that settled by hand write a new request for the same head, and still answers already while one is live', async () => {
    const store = await openWatchStore(':memory:')
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    assert.equal(log(store, a, 1), 'logged')
    store.recordChangeRequest(a, 7001, T0)
    assert.equal(log(store, a, 1), 'already', 'a live row of the job still blocks it')
    store.settleChangeRequest(a, 'owner_dismissed', T0 + 1)
    assert.equal(log(store, a, 1), 'logged', 'a settled row of the job blocks nothing')
    assert.equal(log(store, a, 1), 'already', 'the fresh row is live and blocks again')
    assert.equal(store.liveChangeRequest(REPO, 1)?.state, 'writing')
    assert.equal(
      store.recordChangeRequest(a, 7002, T0 + 2),
      true,
      'the review goes to the live row',
    )
    assert.deepEqual(
      store.changeRequestIds(REPO, 1),
      [7001, 7002],
      'both rows keep their review, in order',
    )
    assert.equal(store.settleChangeRequest(a, 'fixed', T0 + 3), true, 'only the live row settles')
    assert.deepEqual(store.listStandingChangeRequests(), [])
    store.close()
  })

  it('meets a file that kept the first key of the ledger without an error', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'oldkey.db')
    const old = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 25)) old.exec(migration)
    old.exec(
      (MIGRATIONS[25] ?? '').replace(
        'id INTEGER PRIMARY KEY AUTOINCREMENT,\n    job_id INTEGER NOT NULL,',
        'job_id INTEGER PRIMARY KEY,',
      ),
    )
    assert.match(
      (
        old.prepare("SELECT sql FROM sqlite_master WHERE name = 'change_requests'").get() as {
          sql: string
        }
      ).sql,
      /job_id INTEGER PRIMARY KEY,/,
    )
    old.exec('PRAGMA user_version = 26')
    old.close()
    const store = await openWatchStore(path)
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    assert.equal(log(store, a, 1), 'logged')
    assert.equal(store.recordChangeRequest(a, 7001, T0), true)
    assert.equal(store.liveChangeRequest(REPO, 1)?.reviewId, 7001)
    assert.deepEqual(store.changeRequestIds(REPO, 1), [7001])
    assert.equal(store.settleChangeRequest(a, 'fixed', T0 + 1), true)
    assert.equal(store.listStandingChangeRequests().length, 0)
    assert.equal(
      log(store, a, 1),
      'already',
      'the old key still holds one row per job; nothing throws',
    )
    store.close()
  })

  it('treats the repository without regard to case, and keeps pull requests apart', async () => {
    const store = await openWatchStore(':memory:')
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    const other = job(store, 2, { kind: 'posted', reviewId: 12 })
    assert.equal(log(store, a, 1, 'Acme/API'), 'logged')
    assert.equal(log(store, other, 2), 'logged')
    assert.equal(store.liveChangeRequest('ACME/api', 1)?.jobId, a)
    assert.equal(store.liveChangeRequest(REPO, 1)?.repo, REPO, 'stored in lower case')
    assert.equal(store.listStandingChangeRequests().length, 2)
    store.close()
  })

  it('settles a request nobody could find as lost, and any other reason as cleared', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const lost = job(store, 1, { kind: 'posted', reviewId: 11 })
    const gone = job(store, 2, { kind: 'posted', reviewId: 12 })
    log(store, lost, 1)
    log(store, gone, 2)
    store.settleChangeRequest(lost, 'not_found', T0 + 1)
    store.settleChangeRequest(gone, 'merged', T0 + 1)
    assert.deepEqual(store.listStandingChangeRequests(), [])
    store.close()
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(path)
    assert.deepEqual(
      raw
        .prepare('SELECT job_id, state, settled_why FROM change_requests ORDER BY job_id')
        .all()
        .map((r) => ({ ...r })),
      [
        { job_id: lost, state: 'lost', settled_why: 'not_found' },
        { job_id: gone, state: 'cleared', settled_why: 'merged' },
      ],
    )
    raw.close()
  })

  it('lists the due live rows in due order and postpones one', async () => {
    const store = await openWatchStore(':memory:')
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    const b = job(store, 2, { kind: 'posted', reviewId: 12 })
    log(store, a, 1)
    log(store, b, 2)
    assert.deepEqual(
      store.listLiveChangeRequests(null, T0).map((r) => r.jobId),
      [a, b],
    )
    store.deferChangeRequest(a, T0 + 1000)
    assert.deepEqual(
      store.listLiveChangeRequests(null, T0).map((r) => r.jobId),
      [b],
    )
    assert.deepEqual(
      store.listLiveChangeRequests(null, T0 + 1000).map((r) => r.jobId),
      [b, a],
    )
    assert.deepEqual(
      store.listLiveChangeRequests(1, T0 + 1000).map((r) => r.jobId),
      [b],
    )
    assert.equal(
      store.listStandingChangeRequests().length,
      2,
      'standing lists every live row, due or not',
    )
    assert.throws(() => store.listLiveChangeRequests(0, T0), StoreError)
    // one left alone takes no place under the limit, however its repository is written
    const [first] = store.listLiveChangeRequests(1, T0 + 1000)
    assert.ok(first)
    const leave = [{ repo: first.repo.toUpperCase(), number: first.number }]
    assert.deepEqual(
      store.listLiveChangeRequests(1, T0 + 1000, leave).map((r) => r.jobId),
      [a],
    )
    store.close()
  })

  it('remembers a refused dismissal and says a repository has a stuck request only while that row is live', async () => {
    const store = await openWatchStore(':memory:')
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    log(store, a, 1)
    store.recordChangeRequest(a, 7001, T0)
    assert.equal(store.hasStuckChangeRequest(REPO), false)
    store.refuseChangeRequest(a, T0 + 5)
    store.refuseChangeRequest(a, T0 + 9)
    assert.equal(
      store.liveChangeRequest(REPO, 1)?.refusedAt,
      T0 + 5,
      'the first refusal is the one kept',
    )
    assert.equal(store.hasStuckChangeRequest(REPO), true)
    assert.equal(store.hasStuckChangeRequest('acme/other'), false)
    store.settleChangeRequest(a, 'already_dismissed', T0 + 10)
    assert.equal(store.hasStuckChangeRequest(REPO), false, 'the block lifts when the row settles')
    store.close()
  })

  it('refuses a malformed row and an unknown reason', async () => {
    const store = await openWatchStore(':memory:')
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    const base = { jobId: a, repo: REPO, number: 1, headSha: HEAD, repositoryId: '5001', now: T0 }
    assert.throws(() => store.logChangeRequest({ ...base, headSha: 'abc' }), StoreError)
    assert.throws(() => store.logChangeRequest({ ...base, repositoryId: 'x' }), StoreError)
    assert.throws(() => store.logChangeRequest({ ...base, number: 0 }), StoreError)
    assert.throws(() => store.logChangeRequest({ ...base, jobId: 0 }), StoreError)
    log(store, a, 1)
    assert.throws(() => store.recordChangeRequest(a, 0, T0), StoreError)
    assert.throws(() => store.settleChangeRequest(a, 'because' as 'fixed', T0), StoreError)
    store.close()
  })

  it('keeps a live row across a close and a reopen', async () => {
    const path = join(dir, 'state.db')
    const store = await openWatchStore(path)
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    log(store, a, 1)
    store.recordChangeRequest(a, 7001, T0)
    store.close()
    const again = await openWatchStore(path)
    assert.equal(again.liveChangeRequest(REPO, 1)?.reviewId, 7001)
    again.close()
  })
})

/** Every row of every table except `skip`, as column name to value: what a migration must not lose. */
type Dump = Record<string, Record<string, unknown>[]>
type Raw = {
  prepare(sql: string): { all(...p: unknown[]): unknown[] }
  exec(sql: string): void
}

function dumpOf(db: Raw, skip: string[]): Dump {
  const tables = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  )
    .map((t) => t.name)
    .filter((name) => !skip.includes(name))
  return Object.fromEntries(
    tables.map((name) => [
      name,
      db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[],
    ]),
  )
}

const schemaOf = (db: Raw, skip: string[]): unknown[] =>
  (
    db
      .prepare(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as {
      name: string
      tbl_name: string
    }[]
  ).filter((r) => !skip.includes(r.name) && !skip.includes(r.tbl_name))

/** The name, type, not-null flag, default and key position of each column of `review_records`, in order. */
const columnsOf = (db: Raw): unknown[] =>
  (
    db.prepare('PRAGMA table_info(review_records)').all() as {
      name: string
      type: string
      notnull: number
      dflt_value: unknown
      pk: number
    }[]
  ).map((c) => [c.name, c.type, c.notnull, c.dflt_value, c.pk])

const planOf = (db: Raw, sql: string): string[] =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail)

/** The queries the pass and the store run all the time; their plans must read the same after the migration. */
const HOT_QUERIES = [
  "SELECT repo, number FROM jobs WHERE outcome IN ('approved', 'needs_you') AND outcome_forgotten_at IS NULL GROUP BY repo, number ORDER BY MAX(outcome_at) DESC LIMIT 10",
  "SELECT 1 FROM approval_log WHERE repo = 'acme/api' AND number = 1 AND head_sha = 'x'",
  'SELECT * FROM approval_holds WHERE settled_at IS NULL AND next_check_at <= 5 ORDER BY next_check_at, job_id',
  "SELECT * FROM jobs WHERE lower(repo) = 'acme/api' AND number = 1",
  "SELECT * FROM review_records WHERE repo = 'acme/api' AND number = 1 ORDER BY created_at DESC",
  "SELECT * FROM notifications WHERE repo = 'acme/api' AND number = 1 ORDER BY id DESC",
  "SELECT * FROM events WHERE repo = 'acme/api' AND number = 1 ORDER BY id DESC",
  "SELECT * FROM head_seen WHERE repo = 'acme/api' AND number = 1",
  "SELECT * FROM dismissed_findings WHERE repo = 'acme/api' AND number = 1",
  "SELECT * FROM chat_turns WHERE repo = 'acme/api' AND number = 1 ORDER BY id DESC",
]

describe('migration 26', () => {
  it('adds only the ledger, and the first twenty-five migrations are exactly the released ones', () => {
    assert.equal(MIGRATIONS.length, 30)
    // pinned from the released build's schema: an edit to an old migration changes this and fails here
    const digest = createHash('sha256')
      .update(JSON.stringify(MIGRATIONS.slice(0, 25)))
      .digest('hex')
    assert.equal(digest, RELEASED_SCHEMA_DIGEST)
    assert.match(MIGRATIONS[25] ?? '', /^\s*(--[^\n]*\n\s*)*CREATE TABLE change_requests/s)
    assert.doesNotMatch(MIGRATIONS[25] ?? '', /ALTER TABLE|DROP |RENAME/)
  })

  it('upgrades a version 25 file with rows in every table: every row kept, every old schema object and query plan unchanged (but the one table migration 27 rebuilds)', async () => {
    const { DatabaseSync } = await loadSqlite()
    // fill a current store through its own methods, then copy every row into a file built from the first 25 migrations
    const filled = await openWatchStore(join(dir, 'filled.db'))
    const a = job(filled, 1, { kind: 'posted', reviewId: 11, holdsApproval: true })
    job(filled, 2, { kind: 'approved', reviewId: 12 })
    job(filled, 3, { kind: 'needs_you', reviewId: null, unconfirmedApproval: true })
    filled.logApproval(REPO, 2, HEAD, T0)
    filled.pinRepository(REPO, '5001', T0)
    filled.noteHeadSeen(REPO, 1, HEAD, T0, 'open')
    filled.addEvent(
      { kind: 'head_move', repo: REPO, number: 1, headSha: HEAD, detail: 'a line' },
      T0,
    )
    filled.dismissFinding({
      repo: REPO,
      number: 1,
      fingerprint: 'fp-1',
      title: 't',
      reason: 'r',
      severity: 'major',
      security: false,
      headSha: HEAD,
      now: T0,
    })
    filled.saveReviewRecord(record(a))
    filled.markNotesShown(['m-00000001'], T0)
    filled.close()
    const source = new DatabaseSync(join(dir, 'filled.db'))
    const before = dumpOf(source, ['change_requests'])
    source.close()
    const rowCount = Object.values(before).reduce((sum, rows) => sum + rows.length, 0)
    assert.ok(rowCount >= 12, `the fixture should carry real rows in many tables (${rowCount})`)

    const path = join(dir, 'v25.db')
    const old = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 25)) old.exec(migration)
    old.exec('PRAGMA user_version = 25')
    for (const [table, rows] of Object.entries(before)) {
      // a column added by a later migration (version 29's `approval_holds.minors`) is not in this old file; its rows hold none
      const present = new Set(
        (old.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(
          (c) => c.name,
        ),
      )
      for (const row of rows) {
        const columns = Object.keys(row).filter((c) => present.has(c))
        old
          .prepare(
            `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
          )
          .run(...(columns.map((c) => row[c]) as never[]))
      }
    }
    const schemaBefore = schemaOf(old, [])
    const plansBefore = HOT_QUERIES.map((q) => planOf(old, q))
    const columnsBefore = columnsOf(old)
    const holdColumnsBefore = (
      old.prepare('PRAGMA table_info(approval_holds)').all() as { name: string }[]
    ).map((c) => c.name)
    old.close()

    const store = await openWatchStore(path)
    store.close()
    const after = new DatabaseSync(path)
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      30,
    )
    assert.deepEqual(
      dumpOf(after, ['change_requests']),
      before,
      'every row of every old table is kept as it was',
    )
    assert.deepEqual(
      (after.prepare('SELECT COUNT(*) AS n FROM change_requests').get() as { n: number }).n,
      0,
    )
    // `review_records` is the one table migration 27 rebuilds (its CHECK is wider): same columns, same index.
    // `approval_holds` gains the one column of migration 29 and nothing else
    const sameTable = (rows: unknown[]): unknown[] =>
      rows.filter(
        (r) => !['review_records', 'approval_holds'].includes((r as { name: string }).name),
      )
    assert.deepEqual(
      sameTable(
        schemaOf(after, [
          'change_requests',
          'change_requests_live',
          'change_requests_due',
          'kept_passes',
        ]),
      ),
      sameTable(schemaBefore),
    )
    assert.deepEqual(columnsOf(after), columnsBefore, 'the same columns, in the same order')
    const holdColumns = (db: Raw): string[] =>
      (db.prepare('PRAGMA table_info(approval_holds)').all() as { name: string }[]).map(
        (c) => c.name,
      )
    assert.deepEqual(holdColumns(after).slice(0, -1), holdColumnsBefore, 'the old columns stand')
    assert.equal(holdColumns(after).at(-1), 'minors')
    assert.deepEqual(
      HOT_QUERIES.map((q) => planOf(after, q)),
      plansBefore,
      'no existing query reads another way',
    )
    after.close()
  })

  it('refuses a file from a newer PRowlet, and an older PRowlet is refused a version 26 file by the same check', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'v27.db')
    const raw = new DatabaseSync(path)
    raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
    raw.close()
    await assert.rejects(() => openWatchStore(path), /newer PRowlet/)
  })
})

function record(jobId: number): NewReviewRecord {
  return {
    jobId,
    repo: REPO,
    number: 1,
    headSha: HEAD,
    baseSha: sha(0xb1),
    gate: 'REVISE',
    reasons: [],
    findingsText: '',
    findings: [],
    draftText: null,
    coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
    lenses: [],
    postedKind: 'comment',
    reviewId: 11,
    model: null,
    costUsd: null,
    costPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: T0,
  }
}

/** sha256 of `JSON.stringify(MIGRATIONS.slice(0, 25))` of the released build (origin/main). */
const RELEASED_SCHEMA_DIGEST = '7c0689e8cf973b6a73904b7547e1ee8e09825af833344caf0b84e293766aef12'

describe('migration 27', () => {
  it('is only the rebuild of review_records, with the one wider CHECK', () => {
    assert.equal(MIGRATIONS.length, 30)
    const sql = MIGRATIONS[26] ?? ''
    assert.match(sql, /CREATE TABLE review_records_next/)
    assert.match(
      sql,
      /posted_kind IN \('comment', 'approval', 'changes_requested', 'draft', 'nothing'\)/,
    )
    assert.match(sql, /DROP TABLE review_records;/)
    assert.match(sql, /ALTER TABLE review_records_next RENAME TO review_records;/)
    assert.match(
      sql,
      /CREATE INDEX review_records_by_pull ON review_records \(repo, number, created_at, job_id\);/,
    )
    assert.doesNotMatch(sql, /DELETE |UPDATE /)
  })

  it('keeps every review record, its index and the plan of the newest-record read, and then accepts the new kind', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'v26.db')
    const old = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 26)) old.exec(migration)
    old.exec('PRAGMA user_version = 26')
    const insert = old.prepare(
      `INSERT INTO review_records (job_id, repo, number, head_sha, base_sha, gate, reasons, findings_text, findings, draft_text, coverage, lenses, posted_kind, review_id, model, cost_usd, cost_partial, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
       VALUES (?, 'acme/api', ?, ?, ?, 'REVISE', '[]', 't', '[]', NULL, '{}', '[]', ?, ?, 'm', 1.5, 1, 1, 2, 3, 4, ?)`,
    )
    const kinds = ['comment', 'approval', 'draft', 'nothing']
    kinds.forEach((kind, i) => {
      insert.run(i + 1, i + 1, HEAD, sha(0xb1), kind, 100 + i, T0 + i)
    })
    const before = (
      old.prepare('SELECT * FROM review_records ORDER BY job_id').all() as unknown[]
    ).map((row) => ({ ...(row as object) }))
    const planBefore = planOf(old, HOT_QUERIES[4] as string)
    old.close()

    const store = await openWatchStore(path)
    store.close()
    const after = new DatabaseSync(path)
    assert.deepEqual(
      (after.prepare('SELECT * FROM review_records ORDER BY job_id').all() as unknown[]).map(
        (row) => ({ ...(row as object) }),
      ),
      before,
      'every record is as it was',
    )
    assert.deepEqual(planOf(after, HOT_QUERIES[4] as string), planBefore)
    const indexes = after
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'review_records'",
      )
      .all() as { name: string }[]
    assert.deepEqual(
      indexes.map((i) => i.name),
      ['review_records_by_pull'],
    )
    const write = (kind: string, id: number): void => {
      after
        .prepare(
          `INSERT INTO review_records (job_id, repo, number, head_sha, base_sha, gate, reasons, findings_text, findings, coverage, lenses, posted_kind, created_at)
           VALUES (?, 'acme/api', 9, ?, ?, 'REVISE', '[]', 't', '[]', '{}', '[]', ?, 1)`,
        )
        .run(id, HEAD, sha(0xb1), kind)
    }
    write('changes_requested', 50)
    assert.throws(() => write('rejected', 51), /CHECK/)
    after.close()
  })
})

describe('migration 28', () => {
  it('is only the column that keeps which findings of a request are fixed', () => {
    assert.equal(MIGRATIONS.length, 30)
    const sql = MIGRATIONS[27] ?? ''
    assert.match(
      sql,
      /ALTER TABLE change_requests ADD COLUMN fixed_keys TEXT NOT NULL DEFAULT '\[\]';/,
    )
    assert.match(sql, /ADD COLUMN own_dismissal INTEGER NOT NULL DEFAULT 0;/)
    assert.match(sql, /ADD COLUMN dismissed_by_owner INTEGER NOT NULL DEFAULT 0;/)
    assert.doesNotMatch(sql, /DROP |RENAME|DELETE |UPDATE /)
    assert.doesNotMatch(
      MIGRATIONS[25] ?? '',
      /fixed_keys/,
      'the ledger migration itself is not changed',
    )
  })

  it('upgrades a version 27 file with a live row: the row is kept and has no fixed keys', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'v27-row.db')
    const old = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 27)) old.exec(migration)
    old.exec('PRAGMA user_version = 27')
    old.exec(
      `INSERT INTO change_requests (job_id, repo, number, head_sha, repository_id, state, review_id, logged_at, standing_at, next_check_at, finding_keys) VALUES (1, 'acme/api', 1, '${HEAD}', '5001', 'standing', 7001, 1, 1, 1, '["a|b|c"]')`,
    )
    old.close()
    const store = await openWatchStore(path)
    const row = store.liveChangeRequest(REPO, 1)
    assert.deepEqual(row?.findingKeys, ['a|b|c'])
    assert.deepEqual(row?.fixedKeys, [])
    store.close()
  })

  it('keeps the fixed keys of a live row, replaces them as a whole, and leaves a settled row alone', async () => {
    const store = await openWatchStore(':memory:')
    const a = job(store, 1, { kind: 'posted', reviewId: 11 })
    assert.equal(log(store, a, 1), 'logged')
    assert.equal(store.recordChangeRequest(a, 7001, T0), true)
    store.noteFixedRequestKeys(a, ['k1', 'k2', 'k1'])
    assert.deepEqual(store.liveChangeRequest(REPO, 1)?.fixedKeys, ['k1', 'k2'])
    store.noteFixedRequestKeys(a, ['k2'])
    assert.deepEqual(store.liveChangeRequest(REPO, 1)?.fixedKeys, ['k2'])
    assert.equal(store.settleChangeRequest(a, 'fixed', T0 + 1), true)
    store.noteFixedRequestKeys(a, ['k9'])
    assert.deepEqual(store.listStandingChangeRequests(), [])
    store.close()
  })
})

describe('a request the owner dismissed by hand', () => {
  async function standing(store: WatchStore, n = 1): Promise<number> {
    const id = job(store, n, { kind: 'posted', reviewId: 10 + n })
    assert.equal(log(store, id, n), 'logged')
    assert.equal(store.recordChangeRequest(id, 7000 + n, T0), true)
    return id
  }

  it('is known only when the row settles as already dismissed with no dismissal of PRowlet’s own', async () => {
    const store = await openWatchStore(':memory:')
    const a = await standing(store)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), false)
    assert.equal(store.settleChangeRequest(a, 'already_dismissed', T0 + 1), true)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), true)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 2), false, 'another pull request is not')
    assert.equal(
      store.hasOwnerDismissedRequest('Acme/API', 1),
      true,
      'the repository without regard to case',
    )
    store.close()
  })

  it('is not known for a row PRowlet marked as its own dismissal, nor for any other way a row settles', async () => {
    const store = await openWatchStore(':memory:')
    const a = await standing(store)
    store.markOwnDismissal(a)
    assert.equal(store.settleChangeRequest(a, 'already_dismissed', T0 + 1), true)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), false)
    for (const [n, why] of [
      [2, 'fixed'],
      [3, 'superseded'],
      [4, 'closed'],
    ] as const) {
      const id = await standing(store, n)
      assert.equal(store.settleChangeRequest(id, why, T0 + 1), true)
      assert.equal(store.hasOwnerDismissedRequest(REPO, n), false, why)
    }
    store.close()
  })

  it('the mark touches only the live row', async () => {
    const store = await openWatchStore(':memory:')
    const a = await standing(store)
    assert.equal(store.settleChangeRequest(a, 'fixed', T0 + 1), true)
    store.markOwnDismissal(a)
    assert.equal(store.liveChangeRequest(REPO, 1), null)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), false)
    store.close()
  })

  it('an ask for a review lifts it; a request that stands when the owner asks is still read as dismissed by them when they dismiss it later', async () => {
    const store = await openWatchStore(':memory:')
    const a = await standing(store)
    assert.equal(store.settleChangeRequest(a, 'already_dismissed', T0 + 1), true)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), true)
    assert.ok(['again', 'queued', 'moved-up'].includes(store.requestReview(REPO, 1, T0 + 2)))
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), false, 'asked: it may request again')
    // a request standing at the ask is not marked: its dismissal after the ask is the owner's, and holds the next review
    const b = await standing(store, 2)
    assert.ok(['again', 'queued', 'moved-up'].includes(store.requestReview(REPO, 2, T0 + 3)))
    assert.equal(store.settleChangeRequest(b, 'already_dismissed', T0 + 4), true)
    assert.equal(store.hasOwnerDismissedRequest(REPO, 2), true)
    store.close()
  })

  it('an ask that did nothing (the review is running, or there is no job) leaves it', async () => {
    const store = await openWatchStore(':memory:')
    const a = await standing(store)
    assert.equal(store.settleChangeRequest(a, 'already_dismissed', T0 + 1), true)
    assert.equal(store.requestReview(REPO, 9, T0 + 2), 'none')
    assert.equal(store.hasOwnerDismissedRequest(REPO, 1), true)
    store.close()
  })
})
