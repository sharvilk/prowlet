// The reset reads "which approvals stand" with SQL (`STANDING_SQL`); the head-move pass decides it with
// `outcomeStands` and `holdMayBeLive`. Both run over the same rows here, in every state a pull request can be in, so
// the two copies cannot drift apart.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { holdMayBeLive, outcomeStands } from '../../src/core/approvalHolds.js'
import type { NewOutcome, WatchStore } from '../../src/core/watch-ports.js'
import { STANDING_SQL } from '../../src/ports/history.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-06T20:00:00Z')
const REPO = 'acme/api'
const HEAD = sha(0xa1)

type Setup = {
  name: string
  outcome: Omit<NewOutcome, 'postedHead' | 'repositoryId'>
  /** Further steps on the finished job. */
  then?: (store: WatchStore, jobId: number, number: number) => void
}

const SETUPS: Setup[] = [
  { name: 'approved, standing', outcome: { kind: 'approved', reviewId: 11 } },
  {
    name: 'approved, settled',
    outcome: { kind: 'approved', reviewId: 11 },
    then: (s, id) => s.markApprovalSettled(id, T0),
  },
  {
    name: 'approved, forgotten',
    outcome: { kind: 'approved', reviewId: 11 },
    then: (s, _id, n) => void s.forgetOutcomes(REPO, n, T0),
  },
  { name: 'needs you only', outcome: { kind: 'needs_you', reviewId: null } },
  { name: 'draft only', outcome: { kind: 'draft', reviewId: 12 } },
  {
    name: 'unconfirmed hold, open',
    outcome: { kind: 'needs_you', reviewId: null, unconfirmedApproval: true },
  },
  {
    name: 'unconfirmed hold, settled',
    outcome: { kind: 'needs_you', reviewId: null, unconfirmedApproval: true },
    then: (s, id) => s.settleApprovalHold(id, T0),
  },
  {
    name: 'unconfirmed hold, outcome forgotten',
    outcome: { kind: 'needs_you', reviewId: null, unconfirmedApproval: true },
    then: (s, _id, n) => void s.forgetOutcomes(REPO, n, T0),
  },
  { name: 'held, no record', outcome: { kind: 'posted', reviewId: 13, holdsApproval: true } },
  {
    name: 'held, with a record',
    outcome: { kind: 'posted', reviewId: 13, holdsApproval: true },
    then: (s, _id, n) => void s.logApproval(REPO, n, HEAD, T0),
  },
  {
    name: 'held, with a record, settled',
    outcome: { kind: 'posted', reviewId: 13, holdsApproval: true },
    then: (s, id, n) => {
      s.logApproval(REPO, n, HEAD, T0)
      s.settleApprovalHold(id, T0)
    },
  },
]

describe('the reset’s standing-approval SQL and the head-move pass agree', () => {
  it('on every state a pull request can be in', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-parity-'))
    const path = join(folder, 'state.db')
    const store = await openWatchStore(path)
    try {
      for (const [i, setup] of SETUPS.entries()) {
        const number = i + 1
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
            headSha: HEAD,
            baseSha: sha(0xb1),
            baseRef: 'main',
            title: setup.name,
            author: 'sam-author',
            via: 'user',
            state: 'queued',
            source: 'notification',
          },
        )
        const claimed = store.claimNext(T0 - 50_000)
        assert.ok(claimed)
        store.finish(claimed.id, 'done', T0 - 40_000, 0, false, undefined, {
          ...setup.outcome,
          postedHead: HEAD,
          repositoryId: '5001',
        })
        setup.then?.(store, claimed.id, number)
      }
      const sqlite = await loadSqlite()
      const db = new sqlite.DatabaseSync(path)
      let bySql: number[]
      try {
        bySql = (db.prepare(STANDING_SQL).all() as { number: number }[]).map((r) => r.number)
      } finally {
        db.close()
      }
      const byPass = SETUPS.flatMap((_s, i) => {
        const number = i + 1
        const standing =
          store.listOutcomes(REPO, number).some(outcomeStands) ||
          store.listOpenApprovalHolds(REPO, number).some((h) => holdMayBeLive(store, h))
        return standing ? [number] : []
      })
      assert.deepEqual(
        bySql.sort((a, b) => a - b),
        byPass,
        SETUPS.map((s, i) => `${i + 1}: ${s.name}`).join('; '),
      )
      assert.ok(byPass.length >= 4 && byPass.length < SETUPS.length, 'the states are mixed')
    } finally {
      store.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })
})

describe('the reset’s standing SQL and the ledger agree on which requests for changes stand', () => {
  it('in every state a request can be in', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-parity-requests-'))
    const path = join(folder, 'state.db')
    const store = await openWatchStore(path)
    const states: [string, (s: WatchStore, id: number, n: number) => void][] = [
      ['no row', () => undefined],
      [
        'writing',
        (s, id, n) =>
          void s.logChangeRequest({
            jobId: id,
            repo: REPO,
            number: n,
            headSha: HEAD,
            repositoryId: '5001',
            now: T0,
          }),
      ],
      [
        'standing',
        (s, id, n) => {
          s.logChangeRequest({
            jobId: id,
            repo: REPO,
            number: n,
            headSha: HEAD,
            repositoryId: '5001',
            now: T0,
          })
          s.recordChangeRequest(id, 7001, T0)
        },
      ],
      [
        'cleared',
        (s, id, n) => {
          s.logChangeRequest({
            jobId: id,
            repo: REPO,
            number: n,
            headSha: HEAD,
            repositoryId: '5001',
            now: T0,
          })
          s.recordChangeRequest(id, 7001, T0)
          s.settleChangeRequest(id, 'fixed', T0)
        },
      ],
      [
        'lost',
        (s, id, n) => {
          s.logChangeRequest({
            jobId: id,
            repo: REPO,
            number: n,
            headSha: HEAD,
            repositoryId: '5001',
            now: T0,
          })
          s.settleChangeRequest(id, 'not_found', T0)
        },
      ],
      [
        'standing, its outcome forgotten',
        (s, id, n) => {
          s.logChangeRequest({
            jobId: id,
            repo: REPO,
            number: n,
            headSha: HEAD,
            repositoryId: '5001',
            now: T0,
          })
          s.recordChangeRequest(id, 7001, T0)
          s.forgetOutcomes(REPO, n, T0)
        },
      ],
    ]
    try {
      for (const [i, [name, then]] of states.entries()) {
        const number = i + 1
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
            headSha: HEAD,
            baseSha: sha(0xb1),
            baseRef: 'main',
            title: name,
            author: 'sam-author',
            via: 'user',
            state: 'queued',
            source: 'notification',
          },
        )
        const claimed = store.claimNext(T0 - 50_000)
        assert.ok(claimed)
        store.finish(claimed.id, 'done', T0 - 40_000, 0, false, undefined, {
          kind: 'posted',
          reviewId: 13,
          postedHead: HEAD,
          repositoryId: '5001',
        })
        then(store, claimed.id, number)
      }
      const sqlite = await loadSqlite()
      const db = new sqlite.DatabaseSync(path)
      let bySql: number[]
      try {
        bySql = (db.prepare(STANDING_SQL).all() as { number: number }[]).map((r) => r.number)
      } finally {
        db.close()
      }
      const byLedger = store.listStandingChangeRequests().map((r) => r.number)
      assert.deepEqual(
        bySql.sort((a, b) => a - b),
        byLedger.sort((a, b) => a - b),
        states.map(([name], i) => `${i + 1}: ${name}`).join('; '),
      )
      assert.deepEqual(
        byLedger,
        [2, 3, 6],
        'writing and standing stand; cleared and lost do not; a forgotten outcome changes nothing',
      )
    } finally {
      store.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
