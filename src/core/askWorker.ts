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
//     │                                       a stop request aborts it too; so does the deadline (`ask_minutes` + 30 s),
//     │                                       and then the row fails as `timed_out` without waiting for a run that
//     │                                       ignores the abort
//     ▼
//   finish the row: answered | failed(reason) | cancelled        (failed/restart when only the service stopped)
//     └─ a write that fails is tried once more after a second, then its code goes to the service log
//
// The worker never touches what a review depends on: its store type holds the chat-turn methods and nothing else, so
// it cannot record a review failure, change the queue's state, hold for a usage limit or trip the circuit breaker. A
// usage limit that a question meets fails that question only.
//
// A review never blocks a question: the worker has its own timer and its own claim, so a question asked while a
// review runs is picked up within about two seconds.

import { failedResult } from './askRun.js'
import type { AskResult } from './askRun.js'
import { FAILURE_RESTART } from './chatTurns.js'
import type { ChatTurn, TurnStage } from './chatTurns.js'
import { errorCodeOf } from './engineTypes.js'
import { forwardAbort } from './forwardAbort.js'
import type { Clock } from './ports.js'
import type { WatchStore } from './watch-ports.js'

/** How often an idle worker looks for a question, and how often a running one looks for a cancel. */
export const ASK_POLL_MS = 2000
/** How long past `ask_minutes` a question may hold the worker before the worker gives up on it. */
export const ASK_DEADLINE_GRACE_MS = 30_000
/** The longest wait a timer can hold: Node fires a longer one after 1 ms. */
const LONGEST_TIMER_MS = 2_147_483_647
/** The wait before a row's end is written a second time. */
export const FINISH_RETRY_MS = 1000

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
  /** One line for the service log. */
  log(line: string): void
  /**
   * Answers one claimed question with the settings as they are now. `signal` aborts the run; `stage` is told how far it
   * has got. It should not reject; one that does fails the question as an internal error.
   */
  answer(turn: ChatTurn, signal: AbortSignal, stage: (stage: TurnStage) => void): Promise<AskResult>
  /**
   * `ask_minutes` in milliseconds, from the settings the latest answer read: how long a question may wait unanswered
   * across a service start before it is failed as expired, and the base of each question's deadline.
   */
  askTimeoutMs(): number
}

export type AskWorker = {
  /** Runs until the stop request, then returns; a question being answered is ended first. */
  run(): Promise<void>
  /** Ends the wait at once so a new question is claimed without the two seconds. Nothing calls it yet: the window's ask action will. */
  kick(): void
}

export function createAskWorker(deps: AskWorkerDeps): AskWorker {
  const { clock, store, stop } = deps
  const deadlineMs = (): number =>
    Math.min(deps.askTimeoutMs() + ASK_DEADLINE_GRACE_MS, LONGEST_TIMER_MS)
  let wake: AbortController | null = null
  let kicked = false

  const idle = async (): Promise<void> => {
    if (kicked) {
      kicked = false
      return
    }
    const waking = new AbortController()
    wake = waking
    const release = forwardAbort(stop, waking)
    try {
      await deps.sleep(ASK_POLL_MS, waking.signal)
    } finally {
      release()
      wake = null
    }
    kicked = false
  }

  const finish = async (turn: ChatTurn, result: AskResult): Promise<void> => {
    // A stop that ended the run is the service going away, not the owner's cancel: the row says so. A cancel the owner
    // set always wins in the store, whatever the outcome says.
    const outcome =
      result.kind === 'aborted'
        ? { ...result.outcome, state: 'failed' as const, failure: FAILURE_RESTART }
        : result.outcome
    for (let attempt = 1; ; attempt += 1) {
      try {
        store.finishTurn(turn.id, outcome, clock.now())
        return
      } catch (error) {
        if (attempt === 2) {
          // The row stays `running` (its pull request waits) until the next service start fails it as `restart`.
          deps.log(
            `chat question ${turn.id}: its end could not be recorded (${errorCodeOf(error)})`,
          )
          return
        }
        await deps.sleep(FINISH_RETRY_MS, new AbortController().signal)
      }
    }
  }

  const answerOne = async (turn: ChatTurn): Promise<void> => {
    const startedAt = clock.now()
    const run = new AbortController()
    // A stop aborts the run; the listener is given back however the question ends.
    const release = forwardAbort(stop, run)
    let result: AskResult
    try {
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

      // A run that ignores the abort (a hung read, a checkout that does not end) must not hold the one worker for ever.
      // The deadline is armed at the claim, which bounds the gathering, and armed once more when `claude` first starts:
      // `claude`'s own time starts there too, so a run that ends by itself within it is never cut short.
      let expire: () => void = () => undefined
      const expired = new Promise<'expired'>((resolve) => {
        expire = () => resolve('expired')
      })
      let deadline = new AbortController()
      const arm = (): void => {
        deadline.abort()
        const timer = new AbortController()
        deadline = timer
        void deps.sleep(deadlineMs(), timer.signal).then(() => {
          if (!timer.signal.aborted) expire()
        })
      }
      arm()
      let rearmed = false
      const answering = deps
        .answer(turn, run.signal, (stage) => {
          if (finished) return
          if (stage === 'reading' && !rearmed) {
            rearmed = true
            arm()
          }
          try {
            store.setTurnStage(turn.id, stage)
          } catch {
            // A stage that could not be written is only a label.
          }
        })
        .catch((): AskResult => failedResult('internal_error', clock.now() - startedAt))
      const first = await Promise.race([answering, expired])
      finished = true
      deadline.abort()
      watching.abort()
      if (first === 'expired') {
        run.abort()
        result = failedResult('timed_out', clock.now() - startedAt)
      } else {
        result = first
      }
      await watcher
    } finally {
      release()
    }
    await finish(turn, result)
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
