// The service-side worker that answers stored chat questions, one at a time, beside the review loop. It is a state
// machine over injected effects, like `loop.ts`: time comes from the clock and waiting from `sleep`, so a test drives
// it with no real time passing.
//
//   start ─► fail what an earlier service left: `running` rows ─► failed (restart), old `asked` rows ─► failed (expired)
//     │
//     ▼
//   stop requested? ─ yes ─► end
//     │ no
//     ▼
//   claim the oldest `asked` row ─ none ─► wait up to 2 s (a kick ends the wait) ─► back to the top
//     │ one
//     ▼
//   answer it: `answer(turn, signal, stage)` ─ meanwhile every 2 s: cancel flag set? ─► abort the run
//     │                                       a stop request aborts it too
//     ▼
//   finish the row: answered | failed(reason) | cancelled        (failed/restart when only the service stopped)
//
// The worker never touches what a review depends on: its store type holds the chat-turn methods and nothing else, so
// it cannot record a review failure, change the queue's state, hold for a usage limit or trip the circuit breaker. A
// usage limit that a question meets fails that question only.
//
// A review never blocks a question: the worker has its own timer and its own claim, so a question asked while a
// review runs is picked up within about two seconds.

import type { AskResult } from './askRun.js'
import { FAILURE_RESTART } from './chatTurns.js'
import type { ChatTurn, TurnOutcome, TurnStage } from './chatTurns.js'
import type { Clock } from './ports.js'
import type { WatchStore } from './watch-ports.js'

/** How often an idle worker looks for a question, and how often a running one looks for a cancel. */
export const ASK_POLL_MS = 2000

export type AskWorkerStore = Pick<
  WatchStore,
  'claimNextTurn' | 'setTurnStage' | 'finishTurn' | 'turnCancelRequested' | 'failStaleTurns'
>

export type AskWorkerDeps = {
  clock: Clock
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
  /** The service's stop request. */
  stop: AbortSignal
  store: AskWorkerStore
  /**
   * Answers one claimed question with the settings as they are now. `signal` aborts the run; `stage` is told how far it
   * has got. It should not reject; one that does fails the question as an internal error.
   */
  answer(turn: ChatTurn, signal: AbortSignal, stage: (stage: TurnStage) => void): Promise<AskResult>
  /** How long a question may wait unanswered across a service start before it is failed as expired. */
  askTimeoutMs(): number
}

export type AskWorker = {
  /** Runs until the stop request, then returns; a question being answered is ended first. */
  run(): Promise<void>
  /** Ends the wait at once so a new question is claimed without the two seconds. Nothing calls it yet: the window's ask action will. */
  kick(): void
}

/** A question's row as the store finishes it: the engine's outcome without its partial-cost marker. */
function toOutcome(outcome: AskResult['outcome']): TurnOutcome {
  return {
    state: outcome.state,
    answer: outcome.answer,
    sources: outcome.sources,
    cannotTell: outcome.cannotTell,
    failure: outcome.failure,
    model: outcome.model,
    costUsd: outcome.costUsd,
    inputTokens: outcome.inputTokens,
    outputTokens: outcome.outputTokens,
    cacheReadTokens: outcome.cacheReadTokens,
    cacheWriteTokens: outcome.cacheWriteTokens,
    durationMs: outcome.durationMs,
    redactions: outcome.redactions,
  }
}

export function createAskWorker(deps: AskWorkerDeps): AskWorker {
  const { clock, store, stop } = deps
  let wake: AbortController | null = null
  let kicked = false

  const idle = async (): Promise<void> => {
    if (kicked) {
      kicked = false
      return
    }
    const waking = new AbortController()
    wake = waking
    try {
      await deps.sleep(ASK_POLL_MS, AbortSignal.any([stop, waking.signal]))
    } finally {
      wake = null
    }
    kicked = false
  }

  const finish = (turn: ChatTurn, result: AskResult): void => {
    // A stop that ended the run is the service going away, not the owner's cancel: the row says so. A cancel the owner
    // set always wins in the store, whatever the outcome says.
    const outcome =
      result.kind === 'aborted'
        ? { ...toOutcome(result.outcome), state: 'failed' as const, failure: FAILURE_RESTART }
        : toOutcome(result.outcome)
    try {
      store.finishTurn(turn.id, outcome, clock.now())
    } catch {
      // The row stays `running`; the next service start fails it as `restart`.
    }
  }

  const crashed = (startedAt: number): AskResult => ({
    kind: 'failed',
    reason: 'internal_error',
    sentence: '',
    outcome: {
      state: 'failed',
      answer: null,
      sources: null,
      cannotTell: null,
      failure: 'internal_error',
      model: null,
      costUsd: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      durationMs: Math.max(0, clock.now() - startedAt),
      redactions: null,
      costPartial: false,
    },
  })

  const answerOne = async (turn: ChatTurn): Promise<void> => {
    const startedAt = clock.now()
    const run = new AbortController()
    const onStop = (): void => run.abort()
    if (stop.aborted) run.abort()
    else stop.addEventListener('abort', onStop, { once: true })

    // Every two seconds: has anyone, in any process, asked for this question to be cancelled?
    const watching = new AbortController()
    let finished = false
    const watcher = (async (): Promise<void> => {
      while (!finished) {
        await deps.sleep(ASK_POLL_MS, watching.signal)
        if (finished) return
        try {
          if (store.turnCancelRequested(turn.id)) {
            run.abort()
            return
          }
        } catch {
          // A read that failed is tried again at the next look.
        }
      }
    })()

    let result: AskResult
    try {
      result = await deps.answer(turn, run.signal, (stage) => {
        try {
          store.setTurnStage(turn.id, stage)
        } catch {
          // A stage that could not be written is only a label.
        }
      })
    } catch {
      result = crashed(startedAt)
    }
    finished = true
    watching.abort()
    await watcher
    stop.removeEventListener('abort', onStop)
    finish(turn, result)
  }

  const claim = (): ChatTurn | null => {
    try {
      return store.claimNextTurn()
    } catch {
      return null
    }
  }

  return {
    async run() {
      try {
        store.failStaleTurns(clock.now(), deps.askTimeoutMs())
      } catch {
        // The rows are left as they are; none is answered twice, since only `asked` rows are claimed.
      }
      while (!stop.aborted) {
        const turn = claim()
        if (turn === null) {
          await idle()
          continue
        }
        await answerOne(turn)
      }
    },
    kick() {
      kicked = true
      wake?.abort()
    },
  }
}
