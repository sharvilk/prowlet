// The store's part of chat questions: one pending turn per pull request (a unique index), a claim in order, a finish
// that never overwrites a cancel, a cancel from a second connection, pages with a character guard, the sweep at a start,
// and the migration that adds the index.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import {
  ASK_TURNS_SHOWN,
  FAILURE_EXPIRED,
  FAILURE_RESTART,
  MAX_TURNS_JSON_CHARS,
} from '../../src/core/chatTurns.js'
import type { NewChatTurn, TurnOutcome } from '../../src/core/chatTurns.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { loadSqlite } from '../../src/ports/sqlite.js'
import { MIGRATIONS, StoreError, migrate, openWatchStore } from '../../src/ports/watch-store.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-chat-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const HEAD = 'a'.repeat(40)
const MINUTE = 60_000

const turn = (over: Partial<NewChatTurn> = {}): NewChatTurn => ({
  repo: 'acme/api',
  number: 7,
  headSha: HEAD,
  question: 'why is the loop bounded?',
  askedFrom: 'command',
  askedAt: 1000,
  ...over,
})

const answered = (over: Partial<TurnOutcome> = {}): TurnOutcome => ({
  state: 'answered',
  answer: 'because the page size is fixed',
  sources: '[]',
  cannotTell: false,
  failure: null,
  model: 'sonnet',
  costUsd: 0.02,
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  durationMs: 1500,
  redactions: 0,
  ...over,
})

const enqueue = (store: WatchStore, over: Partial<NewChatTurn> = {}): number => {
  const id = store.enqueueTurn(turn(over))
  assert.notEqual(id, null)
  return id as number
}

/** Enqueues a turn and takes it to a final state, so the next one is allowed. */
const settle = (store: WatchStore, over: Partial<NewChatTurn> = {}): number => {
  const id = enqueue(store, over)
  const claimed = store.claimNextTurn()
  assert.equal(claimed?.id, id)
  assert.equal(store.finishTurn(id, answered(), (over.askedAt ?? 1000) + 1), 'answered')
  return id
}

describe('chat turns in the store', () => {
  it('enqueues an asked turn and reads it back', async () => {
    const store = await openWatchStore(':memory:')
    const id = enqueue(store)
    const [pending] = store.listPendingTurns()
    assert.deepEqual(pending, {
      id,
      repo: 'acme/api',
      number: 7,
      headSha: HEAD,
      state: 'asked',
      cancelRequested: false,
      stage: null,
      question: 'why is the loop bounded?',
      answer: null,
      sources: null,
      cannotTell: null,
      failure: null,
      model: null,
      costUsd: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      durationMs: null,
      redactions: null,
      notes: null,
      askedAt: 1000,
      answeredAt: null,
      askedFrom: 'command',
    })
    assert.deepEqual(
      store.listPullRetention().map((r) => [r.repo, r.number, r.closedAt]),
      [['acme/api', 7, null]],
      'a question makes the pull request’s retention row',
    )
    store.close()
  })

  it('refuses a second pending turn for the same pull request, and allows one for another', async () => {
    const store = await openWatchStore(':memory:')
    enqueue(store)
    assert.equal(store.enqueueTurn(turn({ question: 'and the second?' })), null)
    assert.equal(store.listPendingTurns().length, 1, 'the refused question stored nothing')
    assert.notEqual(store.enqueueTurn(turn({ number: 8 })), null)
    assert.notEqual(store.enqueueTurn(turn({ repo: 'acme/web' })), null)
    store.claimNextTurn()
    assert.equal(store.enqueueTurn(turn()), null, 'a running turn is pending too')
    store.close()
  })

  it('accepts a turn once the earlier one has ended, whichever way it ended', async () => {
    const store = await openWatchStore(':memory:')
    settle(store)
    enqueue(store, { askedAt: 2000 })
    assert.equal(store.requestTurnCancel('acme/api', 7, 2100), 'cancelled')
    const third = enqueue(store, { askedAt: 3000 })
    store.claimNextTurn()
    store.finishTurn(third, answered({ state: 'failed', answer: null, failure: 'timed_out' }), 3100)
    assert.notEqual(store.enqueueTurn(turn({ askedAt: 4000 })), null)
    store.close()
  })

  it('refuses a second pending turn from another connection, in one statement', async () => {
    const path = join(dir, 'state.db')
    const first = await openWatchStore(path)
    const second = await openWatchStore(path)
    assert.notEqual(first.enqueueTurn(turn()), null)
    assert.equal(second.enqueueTurn(turn({ question: 'from the other process' })), null)
    assert.equal(first.listPendingTurns().length, 1)
    first.claimNextTurn()
    assert.equal(second.enqueueTurn(turn()), null, 'the other connection sees the running turn')
    first.close()
    second.close()
  })

  it('claims the oldest asked turn, one at a time, at stage gathering', async () => {
    const store = await openWatchStore(':memory:')
    const a = enqueue(store, { number: 1 })
    const b = enqueue(store, { number: 2 })
    const claimed = store.claimNextTurn()
    assert.equal(claimed?.id, a)
    assert.equal(claimed?.state, 'running')
    assert.equal(claimed?.stage, 'gathering')
    assert.equal(store.claimNextTurn()?.id, b, 'the next claim takes the next turn')
    assert.equal(store.claimNextTurn(), null)
    store.close()
  })

  it('sets a stage only while the turn is running', async () => {
    const store = await openWatchStore(':memory:')
    const id = enqueue(store)
    assert.equal(store.setTurnStage(id, 'reading'), false, 'an asked turn has no stage')
    store.claimNextTurn()
    assert.equal(store.setTurnStage(id, 'reading'), true)
    assert.equal(store.listPendingTurns()[0]?.stage, 'reading')
    store.finishTurn(id, answered(), 2000)
    assert.equal(store.setTurnStage(id, 'writing'), false)
    assert.throws(() => store.setTurnStage(id, 'dreaming' as 'reading'), StoreError)
    store.close()
  })

  it('finishes a running turn with its outcome', async () => {
    const store = await openWatchStore(':memory:')
    const id = enqueue(store)
    store.claimNextTurn()
    assert.equal(store.finishTurn(id, answered({ cannotTell: true }), 2500), 'answered')
    const [done] = store.listTurns('acme/api', 7, null, 5).turns
    assert.equal(done?.state, 'answered')
    assert.equal(done?.stage, null)
    assert.equal(done?.answer, 'because the page size is fixed')
    assert.equal(done?.cannotTell, true)
    assert.equal(done?.costUsd, 0.02)
    assert.equal(done?.answeredAt, 2500)
    store.close()
  })

  it('finishes only a running turn: a cancelled turn is never overwritten, nor an asked or finished one', async () => {
    const store = await openWatchStore(':memory:')
    const id = enqueue(store)
    assert.equal(store.finishTurn(id, answered(), 2000), null, 'an asked turn is not finished')
    store.claimNextTurn()
    assert.equal(store.finishTurn(id, answered(), 2000), 'answered')
    assert.equal(store.finishTurn(id, answered({ answer: 'later' }), 3000), null, 'finished once')
    assert.equal(
      store.listTurns('acme/api', 7, null, 5).turns[0]?.answer,
      'because the page size is fixed',
    )

    const cancelled = enqueue(store, { askedAt: 4000 })
    assert.equal(store.requestTurnCancel('acme/api', 7, 4100), 'cancelled')
    assert.equal(store.finishTurn(cancelled, answered(), 4200), null)
    const row = store.listTurns('acme/api', 7, null, 5).turns[0]
    assert.equal(row?.state, 'cancelled')
    assert.equal(row?.answer, null)
    store.close()
  })

  it('a cancel from a second connection flags a running turn and the worker sees it', async () => {
    const path = join(dir, 'state.db')
    const worker = await openWatchStore(path)
    const asker = await openWatchStore(path)
    const id = enqueue(asker)
    assert.equal(worker.claimNextTurn()?.id, id)
    assert.equal(worker.turnCancelRequested(id), false)
    assert.equal(asker.requestTurnCancel('acme/api', 7, 2000), 'flagged')
    assert.equal(worker.turnCancelRequested(id), true)
    assert.equal(
      worker.listPendingTurns()[0]?.state,
      'running',
      'the worker ends it, not the cancel',
    )
    assert.equal(
      worker.finishTurn(id, answered({ state: 'cancelled', answer: null }), 2100),
      'cancelled',
    )
    assert.equal(asker.listTurns('acme/api', 7, null, 5).turns[0]?.state, 'cancelled')
    worker.close()
    asker.close()
  })

  it('cancels an asked turn at once and reports a pull request with nothing pending', async () => {
    const store = await openWatchStore(':memory:')
    assert.equal(store.requestTurnCancel('acme/api', 7, 1000), 'nothing_pending')
    const id = enqueue(store)
    assert.equal(store.turnCancelRequested(id), false)
    assert.equal(store.requestTurnCancel('acme/api', 7, 1500), 'cancelled')
    assert.equal(store.turnCancelRequested(id), true)
    assert.equal(store.requestTurnCancel('acme/api', 7, 1600), 'nothing_pending')
    assert.equal(store.turnCancelRequested(9999), false, 'an unknown turn has no cancel')
    assert.equal(
      store.requestTurnCancel('acme/api', 8, 1700),
      'nothing_pending',
      'another pull request is untouched',
    )
    store.close()
  })

  it('pages 25 turns newest first with a before cursor', async () => {
    const store = await openWatchStore(':memory:')
    const ids: number[] = []
    for (let i = 0; i < 25; i++) ids.push(settle(store, { askedAt: 1000 + i, question: `q${i}` }))
    const first = store.listTurns('acme/api', 7, null, ASK_TURNS_SHOWN)
    assert.equal(first.turns.length, 12)
    assert.deepEqual(
      first.turns.map((t) => t.id),
      ids.slice(13).reverse(),
    )
    assert.equal(first.truncated, true)
    assert.equal(first.before, ids[13])
    const second = store.listTurns('acme/api', 7, first.before, ASK_TURNS_SHOWN)
    assert.deepEqual(
      second.turns.map((t) => t.id),
      ids.slice(1, 13).reverse(),
    )
    assert.equal(second.truncated, true)
    const last = store.listTurns('acme/api', 7, second.before, ASK_TURNS_SHOWN)
    assert.deepEqual(
      last.turns.map((t) => t.id),
      [ids[0]],
    )
    assert.equal(last.truncated, false)
    assert.deepEqual(store.listTurns('acme/api', 99, null, ASK_TURNS_SHOWN), {
      turns: [],
      truncated: false,
      before: null,
    })
    assert.throws(() => store.listTurns('acme/api', 7, null, ASK_TURNS_SHOWN + 1), StoreError)
    assert.throws(() => store.listTurns('acme/api', 7, 0, 5), StoreError)
    store.close()
  })

  it('cuts a page while its JSON would pass the character guard, keeping the newest turn', async () => {
    const store = await openWatchStore(':memory:')
    const big = 'x'.repeat(Math.floor(MAX_TURNS_JSON_CHARS / 3))
    const ids = [1, 2, 3, 4].map((i) => {
      const id = enqueue(store, { askedAt: 1000 + i })
      store.claimNextTurn()
      store.finishTurn(id, answered({ answer: big }), 2000 + i)
      return id
    })
    const page = store.listTurns('acme/api', 7, null, ASK_TURNS_SHOWN)
    assert.equal(page.turns.length, 2, 'two of these fit; the third would pass the guard')
    assert.deepEqual(
      page.turns.map((t) => t.id),
      [ids[3], ids[2]],
    )
    assert.equal(page.truncated, true)
    assert.ok(JSON.stringify(page.turns).length <= MAX_TURNS_JSON_CHARS)
    const next = store.listTurns('acme/api', 7, page.before, ASK_TURNS_SHOWN)
    assert.deepEqual(
      next.turns.map((t) => t.id),
      [ids[1], ids[0]],
      'the cursor reaches the rest',
    )
    const one = store.listTurns('acme/api', 7, null, 1)
    assert.equal(one.turns.length, 1)
    store.close()
  })

  it('at a start fails a running turn as restart and an old asked turn as expired, and leaves the rest', async () => {
    const store = await openWatchStore(':memory:')
    settle(store, { number: 1, askedAt: 100 })
    enqueue(store, { number: 2, askedAt: 100 })
    store.requestTurnCancel('acme/api', 2, 150)
    const failed = enqueue(store, { number: 3, askedAt: 100 })
    store.claimNextTurn()
    store.finishTurn(failed, answered({ state: 'failed', answer: null, failure: 'timed_out' }), 160)
    const running = enqueue(store, { number: 4, askedAt: 200 })
    enqueue(store, { number: 5, askedAt: 1000 })
    const fresh = enqueue(store, { number: 6, askedAt: 10 * MINUTE })
    const boundary = enqueue(store, { number: 7, askedAt: 5 * MINUTE })
    enqueue(store, { number: 8, askedAt: 5 * MINUTE - 1 })
    // claim takes the oldest asked turns first: number 4 is the running one
    assert.equal(store.claimNextTurn()?.id, running)

    const now = 15 * MINUTE
    assert.deepEqual(store.failStaleTurns(now, 10 * MINUTE), { restarted: 1, expired: 2 })
    const state = (n: number): { state: string; failure: string | null } => {
      const t = store.listTurns('acme/api', n, null, 1).turns[0]
      return { state: t?.state as string, failure: t?.failure ?? null }
    }
    assert.deepEqual(state(4), { state: 'failed', failure: FAILURE_RESTART })
    assert.deepEqual(state(5), { state: 'failed', failure: FAILURE_EXPIRED })
    assert.deepEqual(
      state(7),
      { state: 'asked', failure: null },
      'exactly the timeout old is not over it',
    )
    assert.deepEqual(
      state(8),
      { state: 'failed', failure: FAILURE_EXPIRED },
      'a millisecond over is',
    )
    assert.deepEqual(state(6), { state: 'asked', failure: null }, 'a recent one still waits')
    assert.deepEqual(
      state(1),
      { state: 'answered', failure: null },
      'an answered turn is never touched',
    )
    assert.deepEqual(state(2), { state: 'cancelled', failure: null })
    assert.deepEqual(state(3), { state: 'failed', failure: 'timed_out' })
    assert.deepEqual(
      store.listPendingTurns().map((t) => t.id),
      [fresh, boundary],
    )
    assert.deepEqual(store.failStaleTurns(now, 10 * MINUTE), { restarted: 0, expired: 0 })
    assert.throws(() => store.failStaleTurns(now, 0), StoreError)
    store.close()
  })

  it('a cancel request always wins: a flagged running turn finished as answered or failed ends cancelled, keeps no answer and keeps its cost', async () => {
    for (const worker of [
      answered(),
      answered({ state: 'failed', answer: null, failure: 'timed_out' }),
    ]) {
      const store = await openWatchStore(':memory:')
      const id = enqueue(store)
      store.claimNextTurn()
      assert.equal(store.requestTurnCancel('acme/api', 7, 1500), 'flagged')
      assert.equal(store.finishTurn(id, worker, 2000), 'cancelled')
      const [done] = store.listTurns('acme/api', 7, null, 5).turns
      assert.equal(done?.state, 'cancelled')
      assert.equal(done?.answer, null)
      assert.equal(done?.sources, null)
      assert.equal(done?.cannotTell, null)
      assert.equal(done?.failure, null)
      assert.equal(done?.stage, null)
      assert.equal(done?.costUsd, 0.02, 'the spend is still counted')
      assert.equal(done?.outputTokens, 20)
      assert.equal(done?.answeredAt, 2000)
      assert.equal(store.finishTurn(id, answered(), 3000), null, 'and it stays cancelled')
      store.close()
    }
  })

  it('an unflagged running turn finished as cancelled by its worker keeps no answer either', async () => {
    const store = await openWatchStore(':memory:')
    const id = enqueue(store)
    store.claimNextTurn()
    assert.equal(store.finishTurn(id, answered({ state: 'cancelled' }), 2000), 'cancelled')
    const [done] = store.listTurns('acme/api', 7, null, 5).turns
    assert.equal(done?.answer, null)
    assert.equal(done?.cannotTell, null)
    store.close()
  })

  it('a cancel touches only its own pull request: another number and another repository stay as they were', async () => {
    for (const running of ['acme/api#7', 'acme/api#8', 'acme/web#7']) {
      const store = await openWatchStore(':memory:')
      const keys: [string, number][] = [
        ['acme/api', 7],
        ['acme/api', 8],
        ['acme/web', 7],
      ]
      for (const [repo, number] of keys) enqueue(store, { repo, number })
      // every turn is running; the cancel for one pull request must flag only that one
      for (let i = 0; i < keys.length; i++) store.claimNextTurn()
      const target = running.split('#') as [string, string]
      assert.equal(store.requestTurnCancel(target[0], Number(target[1]), 5000), 'flagged')
      for (const t of store.listPendingTurns()) {
        assert.equal(t.cancelRequested, `${t.repo}#${t.number}` === running, running)
        assert.equal(t.state, 'running')
      }
      store.close()
    }
  })

  it('a cancel of an asked turn leaves the other pull requests’ asked turns alone', async () => {
    for (const target of [
      ['acme/api', 7],
      ['acme/api', 8],
      ['acme/web', 7],
    ] as [string, number][]) {
      const store = await openWatchStore(':memory:')
      for (const [repo, number] of [
        ['acme/api', 7],
        ['acme/api', 8],
        ['acme/web', 7],
      ] as [string, number][]) {
        enqueue(store, { repo, number })
      }
      assert.equal(store.requestTurnCancel(target[0], target[1], 5000), 'cancelled')
      for (const t of store.listPendingTurns()) {
        assert.equal(t.state, 'asked')
        assert.equal(t.cancelRequested, false)
        assert.notEqual(`${t.repo}#${t.number}`, `${target[0]}#${target[1]}`)
      }
      assert.equal(store.listPendingTurns().length, 2)
      store.close()
    }
  })

  it('answered_at is set when an asked turn is cancelled and stays empty when a running one is only flagged', async () => {
    const store = await openWatchStore(':memory:')
    enqueue(store)
    store.requestTurnCancel('acme/api', 7, 1500)
    assert.equal(store.listTurns('acme/api', 7, null, 1).turns[0]?.answeredAt, 1500)
    enqueue(store, { askedAt: 2000 })
    store.claimNextTurn()
    store.requestTurnCancel('acme/api', 7, 2500)
    const flagged = store.listPendingTurns()[0]
    assert.equal(flagged?.cancelRequested, true)
    assert.equal(flagged?.answeredAt, null)
    store.close()
  })

  it('lists only the asked pull request’s turns, never another repository’s with the same number', async () => {
    const store = await openWatchStore(':memory:')
    const api = settle(store, { repo: 'acme/api', number: 7, askedAt: 1000 })
    const web = settle(store, { repo: 'acme/web', number: 7, askedAt: 1100 })
    assert.deepEqual(
      store.listTurns('acme/api', 7, null, 5).turns.map((t) => t.id),
      [api],
    )
    assert.deepEqual(
      store.listTurns('acme/web', 7, null, 5).turns.map((t) => t.id),
      [web],
    )
    store.close()
  })

  it('keeps the newest turn even when it alone is over the character guard', async () => {
    const store = await openWatchStore(':memory:')
    const old = settle(store, { askedAt: 1000 })
    const id = enqueue(store, { askedAt: 2000 })
    store.claimNextTurn()
    store.finishTurn(id, answered({ answer: 'x'.repeat(MAX_TURNS_JSON_CHARS + 10) }), 2100)
    const page = store.listTurns('acme/api', 7, null, ASK_TURNS_SHOWN)
    assert.deepEqual(
      page.turns.map((t) => t.id),
      [id],
    )
    assert.equal(page.truncated, true)
    assert.equal(page.before, id)
    assert.deepEqual(
      store.listTurns('acme/api', 7, page.before, ASK_TURNS_SHOWN).turns.map((t) => t.id),
      [old],
    )
    store.close()
  })

  it('counts the brackets and commas: a page whose turns sum just under the guard is cut so the whole JSON fits', async () => {
    const store = await openWatchStore(':memory:')
    // two turns of the same shape: measure one with an empty answer, then fill so that
    // len(a) + len(b) == MAX - 1, which the sum alone would accept but `[a,b]` (sum + 3) would not
    const first = enqueue(store, { askedAt: 1000 })
    store.claimNextTurn()
    store.finishTurn(first, answered({ answer: '' }), 1100)
    const base = JSON.stringify(store.listTurns('acme/api', 7, null, 1).turns[0]).length
    const fill = Math.floor((MAX_TURNS_JSON_CHARS - 1) / 2) - base
    const pad = 'y'.repeat(fill)
    const rest = MAX_TURNS_JSON_CHARS - 1 - 2 * base - 2 * fill // 0 or 1 when MAX - 1 is odd
    const a = enqueue(store, { askedAt: 2000 })
    store.claimNextTurn()
    store.finishTurn(a, answered({ answer: pad }), 2100)
    const b = enqueue(store, { askedAt: 3000 })
    store.claimNextTurn()
    store.finishTurn(b, answered({ answer: pad + 'z'.repeat(rest) }), 3100)
    const lenOf = (page: { turns: object[] }): number => JSON.stringify(page.turns[0]).length
    const newest = store.listTurns('acme/api', 7, null, 1)
    const older = store.listTurns('acme/api', 7, b, 1)
    const sum = lenOf(newest) + lenOf(older)
    assert.ok(sum <= MAX_TURNS_JSON_CHARS, 'a count of the turns alone would accept both')
    assert.ok(
      sum + 3 > MAX_TURNS_JSON_CHARS,
      'but the array with its brackets and comma does not fit',
    )
    const page = store.listTurns('acme/api', 7, null, ASK_TURNS_SHOWN)
    assert.ok(JSON.stringify(page.turns).length <= MAX_TURNS_JSON_CHARS)
    assert.deepEqual(
      page.turns.map((t) => t.id),
      [b],
    )
    assert.equal(page.truncated, true)
    store.close()
  })

  it('at a start a flagged running turn ends cancelled and an unflagged one failed as restart', async () => {
    const store = await openWatchStore(':memory:')
    const flagged = enqueue(store, { number: 1, askedAt: 100 })
    const plain = enqueue(store, { number: 2, askedAt: 100 })
    store.claimNextTurn()
    store.claimNextTurn()
    assert.equal(store.requestTurnCancel('acme/api', 1, 150), 'flagged')
    assert.deepEqual(store.failStaleTurns(10 * MINUTE, 10 * MINUTE), { restarted: 1, expired: 0 })
    const one = store.listTurns('acme/api', 1, null, 1).turns[0]
    assert.equal(one?.id, flagged)
    assert.equal(one?.state, 'cancelled')
    assert.equal(one?.failure, null)
    assert.equal(one?.stage, null)
    assert.equal(one?.answeredAt, 10 * MINUTE)
    const two = store.listTurns('acme/api', 2, null, 1).turns[0]
    assert.equal(two?.id, plain)
    assert.equal(two?.state, 'failed')
    assert.equal(two?.failure, FAILURE_RESTART)
    store.close()
  })

  it('refuses a cannot-tell flag that is not a boolean, and counts that are not whole numbers from 0', async () => {
    const store = await openWatchStore(':memory:')
    const id = enqueue(store)
    store.claimNextTurn()
    const bad: Partial<TurnOutcome>[] = [
      { cannotTell: 1 as unknown as boolean },
      { cannotTell: 'yes' as unknown as boolean },
      { inputTokens: 1.5 },
      { outputTokens: -1 },
      { cacheReadTokens: 2.5 },
      { cacheWriteTokens: Number.NaN },
      { redactions: 0.5 },
      { redactions: -2 },
    ]
    for (const over of bad) {
      assert.throws(
        () => store.finishTurn(id, answered(over), 2000),
        StoreError,
        JSON.stringify(over),
      )
    }
    assert.equal(store.listPendingTurns()[0]?.state, 'running', 'nothing was written')
    assert.equal(
      store.finishTurn(id, answered({ cannotTell: null, redactions: 0 }), 2000),
      'answered',
    )
    store.close()
  })

  it('refuses a malformed question or outcome before writing anything', async () => {
    const store = await openWatchStore(':memory:')
    for (const bad of [
      turn({ repo: '' }),
      turn({ number: 0 }),
      turn({ headSha: 'abc' }),
      turn({ question: '' }),
      turn({ askedFrom: 'phone' as 'window' }),
      turn({ askedAt: -1 }),
    ]) {
      assert.throws(() => store.enqueueTurn(bad), StoreError)
    }
    assert.deepEqual(store.listPendingTurns(), [])
    assert.deepEqual(store.listPullRetention(), [])
    const id = enqueue(store)
    store.claimNextTurn()
    assert.throws(() => store.finishTurn(id, answered({ costUsd: -1 }), 2000), StoreError)
    assert.throws(
      () => store.finishTurn(id, answered({ state: 'running' as 'answered' }), 2000),
      StoreError,
    )
    assert.equal(store.listPendingTurns()[0]?.state, 'running')
    store.close()
  })
})

describe('migration 22', () => {
  it('migrates a version 21 file to 22 with its rows intact and the index in place', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'v21.db')
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 21)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 21')
    raw.exec(
      `INSERT INTO chat_turns (repo, number, head_sha, state, question, answer, asked_at, answered_at, asked_from)
       VALUES ('acme/api', 7, '${HEAD}', 'answered', 'q', 'a', 10, 20, 'command'),
              ('acme/api', 7, '${HEAD}', 'answered', 'q2', 'a2', 30, 40, 'window')`,
    )
    raw.exec("INSERT INTO pull_retention (repo, number, closed_at) VALUES ('acme/api', 7, 99)")
    raw.close()

    const store = await openWatchStore(path)
    assert.deepEqual(
      store.listTurns('acme/api', 7, null, 5).turns.map((t) => [t.question, t.answer]),
      [
        ['q2', 'a2'],
        ['q', 'a'],
      ],
    )
    assert.deepEqual(
      store.listPullRetention().map((r) => r.closedAt),
      [99],
    )
    assert.notEqual(store.enqueueTurn(turn()), null, 'the migrated file takes a question')
    assert.equal(store.enqueueTurn(turn()), null, 'and enforces one pending')
    store.close()
    const after = new DatabaseSync(path)
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    assert.equal(
      (
        after
          .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'chat_turns_one_pending'")
          .get() as { n: number }
      ).n,
      1,
    )
    after.close()
  })

  it('refuses a file from a newer version', async () => {
    const { DatabaseSync } = await loadSqlite()
    const raw = new DatabaseSync(join(dir, 'newer.db'))
    raw.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
    assert.throws(() => migrate(raw), /newer PRowlet/)
    raw.close()
  })
})

describe('migration 24 and the notes of a turn', () => {
  it('migrates a version 23 file to 24 with its rows kept and reading as no notes, and a new row keeps its notes', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'v23.db')
    const raw = new DatabaseSync(path)
    for (const migration of MIGRATIONS.slice(0, 23)) raw.exec(migration)
    raw.exec('PRAGMA user_version = 23')
    raw.exec(
      `INSERT INTO chat_turns (repo, number, head_sha, state, question, answer, asked_at, answered_at, asked_from)
       VALUES ('acme/api', 7, '${HEAD}', 'answered', 'q', 'a', 10, 20, 'command')`,
    )
    raw.close()

    const store = await openWatchStore(path)
    const [old] = store.listTurns('acme/api', 7, null, 5).turns
    assert.deepEqual([old?.question, old?.answer, old?.notes], ['q', 'a', null])
    const notes = JSON.stringify([{ kind: 'no_source' }])
    const id = enqueue(store, { askedAt: 100 })
    store.claimNextTurn()
    store.finishTurn(id, answered({ notes }), 200)
    assert.equal(store.listTurns('acme/api', 7, null, 5).turns[0]?.notes, notes)
    store.close()
    const after = new DatabaseSync(path)
    assert.equal(
      (after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      MIGRATIONS.length,
    )
    after.close()
    assert.match(MIGRATIONS[23] ?? '', /ALTER TABLE chat_turns ADD COLUMN notes TEXT/)
  })

  it('keeps the notes of a failed turn, and drops them for a cancelled one and for a cancel that won', async () => {
    const store = await openWatchStore(':memory:')
    const notes = JSON.stringify([{ kind: 'limit_lifts', at: 5000 }])
    const failed = enqueue(store, { askedAt: 100 })
    store.claimNextTurn()
    store.finishTurn(
      failed,
      answered({ state: 'failed', answer: null, failure: 'usage_limit', notes }),
      200,
    )
    assert.equal(store.listTurns('acme/api', 7, null, 5).turns[0]?.notes, notes)

    const cancelled = enqueue(store, { askedAt: 300 })
    store.claimNextTurn()
    store.finishTurn(cancelled, answered({ state: 'cancelled', answer: null, notes }), 400)
    assert.equal(store.listTurns('acme/api', 7, null, 5).turns[0]?.notes, null)

    const flagged = enqueue(store, { askedAt: 500 })
    store.claimNextTurn()
    assert.equal(store.requestTurnCancel('acme/api', 7, 550), 'flagged')
    assert.equal(store.finishTurn(flagged, answered({ notes }), 600), 'cancelled')
    assert.equal(store.listTurns('acme/api', 7, null, 5).turns[0]?.notes, null)
    store.close()
  })

  it('refuses notes that are not text', async () => {
    const store = await openWatchStore(':memory:')
    const id = enqueue(store)
    store.claimNextTurn()
    assert.throws(
      () => store.finishTurn(id, answered({ notes: 7 as unknown as string }), 2000),
      StoreError,
    )
    store.close()
  })
})

describe('cancelling one turn by its id', () => {
  it('cancels only that turn, and a finished one says nothing is pending', async () => {
    const store = await openWatchStore(':memory:')
    const first = settle(store, { askedAt: 100 })
    const second = enqueue(store, { askedAt: 200 })
    assert.equal(store.requestTurnCancel('acme/api', 7, 300, first), 'nothing_pending')
    assert.equal(store.listPendingTurns()[0]?.state, 'asked')
    assert.equal(store.requestTurnCancel('acme/api', 7, 300, second + 1), 'nothing_pending')
    assert.equal(store.listPendingTurns()[0]?.state, 'asked')
    assert.equal(store.requestTurnCancel('acme/api', 7, 300, second), 'cancelled')
    const running = enqueue(store, { askedAt: 400 })
    store.claimNextTurn()
    assert.equal(store.requestTurnCancel('acme/api', 7, 500, running - 1), 'nothing_pending')
    assert.equal(store.listPendingTurns()[0]?.cancelRequested, false)
    assert.equal(store.requestTurnCancel('acme/api', 7, 500, running), 'flagged')
    assert.throws(() => store.requestTurnCancel('acme/api', 7, 500, 0), StoreError)
    store.close()
  })
})

describe('an idle claim', () => {
  it('takes no write lock when no question is waiting, so another connection holding one never blocks it', async () => {
    const { DatabaseSync } = await loadSqlite()
    const path = join(dir, 'idle.db')
    const store = await openWatchStore(path)
    settle(store)
    const other = new DatabaseSync(path)
    other.exec('BEGIN IMMEDIATE')
    const started = Date.now()
    assert.equal(store.claimNextTurn(), null)
    assert.ok(Date.now() - started < 1000, 'it did not wait for the lock')
    other.exec('ROLLBACK')
    other.close()
    store.close()
  })
})
