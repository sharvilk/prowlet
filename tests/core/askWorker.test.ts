// The chat worker: it claims one question at a time, writes the stage, ends its run when a cancel arrives from another
// connection or the service stops, fails what an earlier service left behind, and never touches the review's state.
// The answer is a script and the two-second timer is driven by hand, so no real time passes.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { AskOutcome, AskResult } from '../../src/core/askRun.js'
import {
  ASK_DEADLINE_GRACE_MS,
  ASK_POLL_MS,
  FINISH_RETRY_MS,
  createAskWorker,
} from '../../src/core/askWorker.js'
import type { AskWorkerDeps, AskWorkerStore } from '../../src/core/askWorker.js'
import { FAILURE_EXPIRED, FAILURE_RESTART } from '../../src/core/chatTurns.js'
import type { ChatTurn, NewChatTurn, TurnStage } from '../../src/core/chatTurns.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-12-02T09:00:00Z')
const MINUTE = 60_000
const HEAD = 'a'.repeat(40)

let dir: string
let store: WatchStore
const opened: WatchStore[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-worker-'))
  store = await open()
})
afterEach(async () => {
  for (const s of opened.splice(0)) s.close()
  await rm(dir, { recursive: true, force: true })
})

async function open(): Promise<WatchStore> {
  const s = await openWatchStore(join(dir, 'state.db'))
  opened.push(s)
  return s
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/**
 * A sleeper whose waits end only when the test says or the signal aborts: `tick` ends the short ones (the looks and
 * the retry wait), `expire` the long one (the deadline).
 */
function timers() {
  const pending = new Map<() => void, number>()
  const lengths: number[] = []
  return {
    lengths,
    sleep(ms: number, signal: AbortSignal): Promise<void> {
      lengths.push(ms)
      return new Promise((resolve) => {
        if (signal.aborted) return resolve()
        const end = (): void => {
          pending.delete(end)
          resolve()
        }
        pending.set(end, ms)
        signal.addEventListener('abort', end, { once: true })
      })
    },
    async tick(): Promise<void> {
      for (const [end, ms] of [...pending]) if (ms <= ASK_POLL_MS) end()
      await settle()
    },
    async expire(): Promise<void> {
      for (const [end, ms] of [...pending]) if (ms > ASK_POLL_MS) end()
      await settle()
    },
  }
}

const question = (over: Partial<NewChatTurn> = {}): NewChatTurn => ({
  repo: 'acme/api',
  number: 7,
  headSha: HEAD,
  question: 'why is the loop bounded?',
  askedFrom: 'command',
  askedAt: T0,
  ...over,
})

const outcome = (over: Partial<AskOutcome> = {}): AskOutcome => ({
  state: 'answered',
  answer: 'Because of the retry limit.',
  sources: null,
  cannotTell: false,
  failure: null,
  model: 'claude-opus-5-5',
  costUsd: 0.1,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  durationMs: 1200,
  redactions: 0,
  costPartial: false,
  ...over,
})

const answered = (over: Partial<AskOutcome> = {}): AskResult => ({
  kind: 'answered',
  outcome: outcome(over),
  notes: [],
  sources: [],
  dropped: 0,
  forbiddenRefused: 0,
  outsideRefused: 0,
  scanHit: false,
})

type Setup = {
  answer?: AskWorkerDeps['answer']
  worker?: AskWorkerStore
  askTimeoutMs?: number
}

/** The store with some methods replaced, for a read or write that fails. */
function failing(overrides: Partial<Record<keyof AskWorkerStore, unknown>>): AskWorkerStore {
  return new Proxy(store as unknown as AskWorkerStore, {
    get(target, name) {
      if (name in overrides) return overrides[name as keyof AskWorkerStore]
      const value = (target as unknown as Record<string, unknown>)[String(name)]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function rig(setup: Setup = {}) {
  const clock = fixedClock(T0)
  const time = timers()
  const stop = new AbortController()
  const logged: string[] = []
  const worker = createAskWorker({
    clock,
    log: (line) => logged.push(line),
    sleep: (ms, signal) => time.sleep(ms, signal),
    stop: stop.signal,
    store: setup.worker ?? store,
    askTimeoutMs: () => setup.askTimeoutMs ?? 10 * MINUTE,
    answer: setup.answer ?? (async () => answered()),
  })
  return { clock, time, stop, worker, logged, done: worker.run() }
}

/** Ticks the timer until `ready` holds, and fails when it never does. */
async function until(
  time: ReturnType<typeof timers>,
  ready: () => boolean,
  what: string,
): Promise<void> {
  for (let round = 0; round < 40; round += 1) {
    await settle()
    if (ready()) return
    await time.tick()
  }
  assert.fail(`never happened: ${what}`)
}

const turnById = (id: number): ChatTurn => {
  const found = [...store.listTurns('acme/api', 7, null, 12).turns, ...otherTurns()].find(
    (t) => t.id === id,
  )
  assert.ok(found, `turn ${id} is stored`)
  return found
}
const otherTurns = (): ChatTurn[] => store.listTurns('acme/api', 8, null, 12).turns

describe('the chat worker', () => {
  it('claims the oldest question, tells the stage as the run moves, and stores the answer with its figures', async () => {
    const stages: (TurnStage | null)[] = []
    const r = rig({
      answer: async (turn, _signal, stage) => {
        stages.push(store.listPendingTurns()[0]?.stage ?? null)
        stage('reading')
        stages.push(store.listPendingTurns()[0]?.stage ?? null)
        stage('writing')
        stages.push(store.listPendingTurns()[0]?.stage ?? null)
        assert.equal(turn.question, 'why is the loop bounded?')
        return answered()
      },
    })
    const id = store.enqueueTurn(question()) as number
    await until(r.time, () => turnById(id).state === 'answered', 'the question is answered')
    assert.deepEqual(stages, ['gathering', 'reading', 'writing'])
    const row = turnById(id)
    assert.equal(row.answer, 'Because of the retry limit.')
    assert.equal(row.costUsd, 0.1)
    assert.equal(row.stage, null)
    assert.equal(row.answeredAt, T0)
    assert.equal(row.askedFrom, 'command')
    r.stop.abort()
    await r.done
  })

  it('answers one question at a time, oldest first, even when a second is waiting', async () => {
    let active = 0
    let most = 0
    const order: string[] = []
    let release: () => void = () => undefined
    const r = rig({
      answer: async (turn) => {
        active += 1
        most = Math.max(most, active)
        order.push(`${turn.repo}#${turn.number}`)
        await new Promise<void>((resolve) => (release = resolve))
        active -= 1
        return answered()
      },
    })
    store.enqueueTurn(question({ number: 7, askedAt: T0 }))
    store.enqueueTurn(question({ number: 8, askedAt: T0 + 1 }))
    await until(r.time, () => order.length === 1, 'the first question starts')
    // the second waits, however long the first takes
    for (let i = 0; i < 5; i += 1) await r.time.tick()
    assert.deepEqual(order, ['acme/api#7'])
    assert.deepEqual(
      store.listPendingTurns().map((t) => t.state),
      ['running', 'asked'],
    )
    release()
    await until(r.time, () => order.length === 2, 'the second question starts after the first')
    release()
    await until(r.time, () => store.listPendingTurns().length === 0, 'both are finished')
    assert.equal(most, 1)
    assert.deepEqual(order, ['acme/api#7', 'acme/api#8'])
    r.stop.abort()
    await r.done
  })

  it('ends its run within one two-second look of a cancel written by another connection, and the row stays cancelled', async () => {
    let signal: AbortSignal | undefined
    const r = rig({
      answer: (_turn, s) => {
        signal = s
        return new Promise<AskResult>((resolve) => {
          s.addEventListener(
            'abort',
            () =>
              resolve({
                kind: 'aborted',
                outcome: outcome({ state: 'cancelled', answer: null, costUsd: 0.05 }),
              }),
            {
              once: true,
            },
          )
        })
      },
    })
    const id = store.enqueueTurn(question()) as number
    await until(r.time, () => signal !== undefined, 'the run starts')
    assert.equal(turnById(id).state, 'running')
    // another process (a second connection to the same file) cancels the running question
    const other = await open()
    assert.equal(other.requestTurnCancel('acme/api', 7, T0 + 1), 'flagged')
    // nothing is aborted until the worker's own two-second look
    await settle()
    assert.equal(signal?.aborted, false)
    assert.ok(r.time.lengths.includes(ASK_POLL_MS))
    await until(r.time, () => turnById(id).state === 'cancelled', 'the cancel reaches the run')
    assert.equal(signal?.aborted, true)
    const row = turnById(id)
    assert.equal(row.state, 'cancelled')
    assert.equal(row.answer, null)
    assert.equal(row.costUsd, 0.05, 'what was spent still counts')
    r.stop.abort()
    await r.done
  })

  it('aborts the run on a stop, ends the row as failed (restart) with its cost, and returns', async () => {
    let signal: AbortSignal | undefined
    const r = rig({
      answer: (_turn, s) => {
        signal = s
        return new Promise<AskResult>((resolve) => {
          s.addEventListener(
            'abort',
            () =>
              resolve({
                kind: 'aborted',
                outcome: outcome({ state: 'cancelled', answer: null, costUsd: 0.07 }),
              }),
            {
              once: true,
            },
          )
        })
      },
    })
    const id = store.enqueueTurn(question()) as number
    await until(r.time, () => signal !== undefined, 'the run starts')
    r.stop.abort()
    await r.done
    assert.equal(signal?.aborted, true)
    const row = turnById(id)
    assert.deepEqual([row.state, row.failure, row.costUsd], ['failed', FAILURE_RESTART, 0.07])
  })

  it('at a start, fails what an earlier service left: a running question as restart, an old waiting one as expired', async () => {
    const running = store.enqueueTurn(question({ number: 7, askedAt: T0 - 5 * MINUTE })) as number
    assert.equal(store.claimNextTurn()?.id, running)
    const old = store.enqueueTurn(question({ number: 8, askedAt: T0 - 11 * MINUTE })) as number
    const fresh = store.enqueueTurn(question({ number: 9, askedAt: T0 - MINUTE })) as number
    const answeredIds: number[] = []
    const r = rig({
      answer: async (turn) => {
        answeredIds.push(turn.id)
        return answered()
      },
    })
    await until(r.time, () => answeredIds.length === 1, 'the fresh question is answered')
    const byId = (id: number): ChatTurn =>
      [7, 8, 9]
        .flatMap((n) => store.listTurns('acme/api', n, null, 12).turns)
        .find((t) => t.id === id) as ChatTurn
    assert.deepEqual([byId(running).state, byId(running).failure], ['failed', FAILURE_RESTART])
    assert.deepEqual([byId(old).state, byId(old).failure], ['failed', FAILURE_EXPIRED])
    assert.equal(byId(fresh).state, 'answered')
    assert.deepEqual(answeredIds, [fresh])
    r.stop.abort()
    await r.done
  })

  it('a question that fails or meets a usage limit leaves the review state alone and touches only the chat methods', async () => {
    const touched = new Set<string>()
    const spy = new Proxy(store as unknown as AskWorkerStore, {
      get(target, name) {
        touched.add(String(name))
        const value = (target as unknown as Record<string, unknown>)[String(name)]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const before = JSON.stringify(store.getState())
    const r = rig({
      worker: spy,
      answer: async () => ({
        kind: 'failed',
        reason: 'usage_limit',
        sentence: "Claude's usage limit is reached; try again later.",
        outcome: outcome({ state: 'failed', answer: null, failure: 'usage_limit', costUsd: null }),
      }),
    })
    const id = store.enqueueTurn(question()) as number
    await until(r.time, () => turnById(id).state === 'failed', 'the question fails')
    assert.equal(turnById(id).failure, 'usage_limit')
    assert.equal(
      JSON.stringify(store.getState()),
      before,
      'the stored usage limit, breaker and schedule are untouched',
    )
    assert.ok(
      [...touched].every((name) =>
        [
          'claimNextTurn',
          'setTurnStage',
          'finishTurn',
          'turnCancelRequested',
          'failStaleTurns',
        ].includes(name),
      ),
      `touched ${[...touched].join(', ')}`,
    )
    r.stop.abort()
    await r.done
  })

  it('fails a question whose answer throws as an internal error and goes on with the next', async () => {
    let calls = 0
    const r = rig({
      answer: async () => {
        calls += 1
        if (calls === 1) throw new Error('boom')
        return answered()
      },
    })
    const first = store.enqueueTurn(question({ number: 7 })) as number
    const second = store.enqueueTurn(question({ number: 8, askedAt: T0 + 1 })) as number
    await until(r.time, () => calls === 2 && store.listPendingTurns().length === 0, 'both finish')
    assert.deepEqual([turnById(first).state, turnById(first).failure], ['failed', 'internal_error'])
    assert.equal(turnById(second).state, 'answered')
    r.stop.abort()
    await r.done
  })

  it('a kick ends the wait, so a question stored just now is claimed without the two seconds', async () => {
    const r = rig()
    await until(r.time, () => r.time.lengths.length > 0, 'the worker is idle')
    const id = store.enqueueTurn(question()) as number
    r.worker.kick()
    await settle()
    await settle()
    assert.equal(turnById(id).state, 'answered')
    r.stop.abort()
    await r.done
  })

  it('a stop ends an idle worker at once', async () => {
    const r = rig()
    await until(r.time, () => r.time.lengths.length > 0, 'the worker is idle')
    r.stop.abort()
    await r.done
  })
  it('stores the notes of an answer with the row', async () => {
    const notes = JSON.stringify([{ kind: 'no_source' }])
    const r = rig({ answer: async () => answered({ notes }) })
    const id = store.enqueueTurn(question()) as number
    await until(r.time, () => turnById(id).state === 'answered', 'the question is answered')
    assert.equal(turnById(id).notes, notes)
    r.stop.abort()
    await r.done
  })

  it("writes a row's end again after a second when the first write fails, and says nothing when the second works", async () => {
    let calls = 0
    const r = rig({
      worker: failing({
        finishTurn: (...args: Parameters<AskWorkerStore['finishTurn']>) => {
          calls += 1
          if (calls === 1) throw new Error('database is locked')
          return store.finishTurn(...args)
        },
      }),
    })
    const id = store.enqueueTurn(question()) as number
    await until(r.time, () => turnById(id).state === 'answered', 'the retry ends the row')
    assert.equal(calls, 2)
    assert.ok(r.time.lengths.includes(FINISH_RETRY_MS))
    assert.deepEqual(r.logged, [])
    r.stop.abort()
    await r.done
  })

  it('logs the code when the end of a row cannot be written twice, and answers the next question', async () => {
    const r = rig({
      worker: failing({
        finishTurn: (id: number, ...rest: unknown[]) => {
          if (id === 1) throw Object.assign(new Error('x'), { code: 'EBUSY' })
          return (store.finishTurn as (...args: unknown[]) => unknown)(id, ...rest)
        },
      }),
    })
    const first = store.enqueueTurn(question({ number: 7 })) as number
    const second = store.enqueueTurn(question({ number: 8, askedAt: T0 + 1 })) as number
    assert.equal(first, 1)
    await until(
      r.time,
      () => turnById(second).state === 'answered',
      'the next question is answered',
    )
    assert.equal(turnById(first).state, 'running')
    assert.equal(r.logged.length, 1)
    assert.match(r.logged[0] ?? '', /chat question 1: its end could not be recorded \(EBUSY\)/)
    r.stop.abort()
    await r.done
  })

  it('gives up on a run that ignores the abort once ask_minutes and the grace have passed, fails it as timed_out and answers the next', async () => {
    let calls = 0
    const r = rig({
      askTimeoutMs: 5 * MINUTE,
      answer: (_turn, _signal) => {
        calls += 1
        // the first run hangs and never looks at its signal
        return calls === 1 ? new Promise<AskResult>(() => undefined) : Promise.resolve(answered())
      },
    })
    const first = store.enqueueTurn(question({ number: 7 })) as number
    const second = store.enqueueTurn(question({ number: 8, askedAt: T0 + 1 })) as number
    await until(r.time, () => calls === 1, 'the hung run starts')
    assert.ok(r.time.lengths.includes(5 * MINUTE + ASK_DEADLINE_GRACE_MS))
    // looks do not end it
    for (let i = 0; i < 3; i += 1) await r.time.tick()
    assert.equal(turnById(first).state, 'running')
    r.clock.set(T0 + 6 * MINUTE)
    await r.time.expire()
    await until(
      r.time,
      () => turnById(second).state === 'answered',
      'the next question is answered',
    )
    assert.deepEqual([turnById(first).state, turnById(first).failure], ['failed', 'timed_out'])
    assert.equal(turnById(first).durationMs, 6 * MINUTE)
    r.stop.abort()
    await r.done
  })

  it('goes on when the look for a cancel fails, and when the claim fails', async () => {
    let looks = 0
    let claims = 0
    let release: () => void = () => undefined
    const r = rig({
      worker: failing({
        turnCancelRequested: () => {
          looks += 1
          throw new Error('locked')
        },
        claimNextTurn: () => {
          claims += 1
          if (claims === 1) throw new Error('locked')
          return store.claimNextTurn()
        },
      }),
      answer: async () => {
        await new Promise<void>((resolve) => (release = resolve))
        return answered()
      },
    })
    const id = store.enqueueTurn(question()) as number
    await until(
      r.time,
      () => claims >= 2 && turnById(id).state === 'running',
      'claimed after a failed claim',
    )
    await until(r.time, () => looks >= 2, 'the look for a cancel is repeated after it fails')
    release()
    await until(r.time, () => turnById(id).state === 'answered', 'the question is answered')
    r.stop.abort()
    await r.done
  })
})
