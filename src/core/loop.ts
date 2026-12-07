// The loop behind `prowlet start`, as a state machine over injected effects. Time comes from the
// clock and waiting from `sleep`, so a test drives it turn by turn with no real time passing.
//
//            ┌──────────────────────────────────────────────────────────────┐
//            ▼                                                              │
//   stop requested? ─ yes ─► end                                            │
//            │ no                                                           │
//            ▼                                                              │
//   poll due (now ≥ nextPollAt)? ─ yes ─► watch pass ─┬─ failed ─► next poll after the back-off,
//            │ no                                     │            sleep till then ─────────────┤
//            │◄───────────────────────────────────────┘ ok: next poll after X-Poll-Interval
//            ▼
//   scheduler: next action
//     ├─ idle ────────────────► sleep until the next poll ────────────────┤
//     ├─ wait until T ────────► sleep until min(T, next poll) ────────────┤
//     └─ run ─► claim held back by an earlier claim failure? ─ yes ─► sleep till then or the poll ─┤
//                  │ no
//                  ▼
//               claim and review (one at a time; the loop does nothing else meanwhile)
//                  ├─ reviewed ──────────────────────────────────────────────────────────────────┤
//                  ├─ claim failed on GitHub ─► hold claims for the back-off, sleep ─────────────┤
//                  ├─ the pull request moved ─► sleep until the next poll ───────────────────────┤
//                  └─ nothing to review ─► sleep a few seconds (or to the poll)                  ┘
//
// Every sleep is at least `MIN_SLEEP_MS`, and every turn either does work or sleeps, so it cannot
// spin. A computed time that is not a number counts as the default poll interval. A deadline is
// never kept more than its own delay ahead of the clock, so a clock set back by a day costs at most
// one poll interval, not a day of silence. `beside` is called at the top of every turn and returns at once. A stop request ends a sleep at once and is passed to the review in flight, which ends its
// `claude` process group and puts the job back; the loop then returns.

import { nextDelayMs, DEFAULT_POLL_SECONDS } from './pacing.js'
import type { Clock, Rng } from './ports.js'
import type { NextAction } from './scheduler.js'
import type { FailureKind, WatchFailure } from './watch-types.js'

/** The shortest sleep: a deadline that is already due or a few milliseconds away still waits this long. */
export const MIN_SLEEP_MS = 1000
/** How long the loop waits after a claim that found nothing to review before it asks again. */
export const NOTHING_CLAIMED_MS = 5000

export type LoopDeps = {
  clock: Clock
  rng: Rng
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
  stop: AbortSignal
  /** Called at the top of every turn, before anything else; it must return at once (it starts work in the background, such as the notification sender). */
  beside?(): void
  /** One watcher pass, already logged by the caller: the poll interval to follow, and why it failed if it did. */
  watch(): Promise<{ pollSeconds: number; failure?: WatchFailure }>
  next(): Promise<NextAction>
  /** Claims one job and reviews it. */
  review(): Promise<{
    ran: boolean
    claimFailure?: FailureKind
    claimRetryAfterMs?: number
    claimReserved?: true
    moved?: boolean
  }>
}

export async function runLoop(deps: LoopDeps): Promise<void> {
  const { clock, rng, stop } = deps
  let nextPollAt = 0
  let pollDelayMs = DEFAULT_POLL_SECONDS * 1000
  let pollFailures = 0
  let claimFailures = 0
  let claimHeldUntil = 0
  let claimDelayMs = 0

  const delayOf = (ms: number): number => (Number.isFinite(ms) ? ms : DEFAULT_POLL_SECONDS * 1000)
  const sleepUntil = async (deadline: number): Promise<void> => {
    const wait = delayOf(deadline - clock.now())
    await deps.sleep(
      Math.min(Math.max(MIN_SLEEP_MS, wait), Math.max(MIN_SLEEP_MS, pollDelayMs)),
      stop,
    )
  }

  while (!stop.aborted) {
    deps.beside?.()
    const at = clock.now()
    if (nextPollAt > at + pollDelayMs) nextPollAt = at + pollDelayMs
    if (claimHeldUntil > at + claimDelayMs) claimHeldUntil = at + claimDelayMs
    if (clock.now() >= nextPollAt) {
      const pass = await deps.watch()
      if (stop.aborted) return
      pollFailures = pass.failure === undefined ? 0 : pollFailures + 1
      pollDelayMs = delayOf(
        nextDelayMs({
          pollSeconds: pass.pollSeconds,
          ...(pass.failure === undefined ? {} : { failure: pass.failure }),
          consecutiveFailures: pollFailures,
          rng,
        }),
      )
      nextPollAt = clock.now() + pollDelayMs
      if (pass.failure !== undefined) {
        await sleepUntil(nextPollAt)
        continue
      }
    }

    const action = await deps.next()
    if (stop.aborted) return

    if (action.action !== 'run') {
      const until = action.action === 'wait' && action.until !== null ? action.until : Infinity
      await sleepUntil(Math.min(until, nextPollAt))
      continue
    }
    if (clock.now() < claimHeldUntil) {
      await sleepUntil(Math.min(claimHeldUntil, nextPollAt))
      continue
    }

    const turn = await deps.review()
    if (stop.aborted) return
    if (turn.claimFailure !== undefined) {
      // The request reserve ends at a known time: wait for it, and do not let it escalate the back-off for real failures.
      claimFailures = turn.claimReserved === true ? 0 : claimFailures + 1
      claimDelayMs = delayOf(
        nextDelayMs({
          pollSeconds: DEFAULT_POLL_SECONDS,
          failure: {
            kind: turn.claimFailure,
            message: '',
            ...(turn.claimRetryAfterMs === undefined
              ? {}
              : { retryAfterMs: turn.claimRetryAfterMs }),
          },
          consecutiveFailures: Math.max(1, claimFailures),
          rng,
        }),
      )
      claimHeldUntil = clock.now() + claimDelayMs
      await sleepUntil(Math.min(claimHeldUntil, nextPollAt))
      continue
    }
    claimFailures = 0
    if (turn.moved === true) {
      await sleepUntil(nextPollAt)
      continue
    }
    if (!turn.ran) await sleepUntil(Math.min(clock.now() + NOTHING_CLAIMED_MS, nextPollAt))
  }
}
