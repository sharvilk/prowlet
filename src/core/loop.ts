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
//                  ├─ claim refused by the request reserve ─► no back-off, back to the top ──────┤
//                  │     (the scheduler then waits until the reset)
//                  ├─ the pull request moved ─► sleep until the next poll ───────────────────────┤
//                  └─ nothing to review ─► sleep a few seconds (or to the poll)                  ┘
//
// `rest`, when given, caps a sleep and can end it early: during a usage-limit wait the loop turns about once a minute
// for `seatLook.ts`, which `beside` starts. A turn woken early polls only when the poll is due, and reviews nothing while
// the last pass failed.
//
// Every sleep is at least `MIN_SLEEP_MS`, and every turn either does work or sleeps, so it cannot
// spin. A computed time that is not a number counts as the default poll interval. A deadline is
// never kept more than its own delay ahead of the clock, so a clock set back by a day costs at most
// one poll interval, not a day of silence. `beside` is called at the top of every turn and returns at once. A stop request ends a sleep at once and is passed to the review in flight, which ends its
// `claude` process group and puts the job back; the loop then returns.
//
// With two or more places (`places`) reviews run side by side (reviewPool.ts). Every turn is then taken at the desk:
// watch, `next`, one claim. The review gives the desk up while it reads and the loop goes on, to another turn or to a
// sleep that also ends when a review finishes. No gap is offered: a big one keeps its place. A pull request that moved
// holds the next claim until the next poll and no review that is running. A stop or an error ends every review, and the
// loop returns when all have settled.
//
// A big review lets ordinary ones pass. `review` is handed a hook, which the big review calls between
// its parts, before the pass across them and between its deep readings. One call is one gap, and `next` answers
// that nothing may run when config.toml no longer reads as the settings in force:
//
//   gap ─► stopped? ─► watch (only when a poll is due) ─► scheduler ─► run? ─► claim an ordinary one
//    ▲                                                                              │
//    └────────────── until nothing is left to claim, or `ASIDE_MOST` were claimed ◄─┘
//
// The same poll times and claim back-off as the loop's, one review at a time. An error thrown in a gap
// does not reach the big review: it ends the gaps and is thrown once the big review is over.

import { nextDelayMs, DEFAULT_POLL_SECONDS } from './pacing.js'
import type { Release } from './desk.js'
import { createReviewPool } from './reviewPool.js'
import type { Place } from './reviewPool.js'
import type { Clock, Rng } from './ports.js'
import type { NextAction } from './scheduler.js'
import type { FailureKind, WatchFailure } from './watch-types.js'

/** The shortest sleep: a deadline that is already due or a few milliseconds away still waits this long. */
export const MIN_SLEEP_MS = 1000
/** The most ordinary reviews one gap of a big review runs; a pass of the big one follows each gap, so it moves on. */
export const ASIDE_MOST = 3
/** How long the loop waits after a claim that found nothing to review before it asks again. */
export const NOTHING_CLAIMED_MS = 5000

/** Called by a big review between two of its passes, with its own job's id; it resolves when the gap is over and never rejects. */
export type StandAside = (jobId: number) => Promise<void>

type Turn = {
  ran: boolean
  claimFailure?: FailureKind
  claimReserved?: true
  moved?: boolean
}

type Pass = { pollSeconds: number; failure?: WatchFailure }

/** What one big review's gaps run. A fresh one is made for every review, so it can keep what it has passed over. */
export type Aside = {
  /** A watcher pass that leaves the pull requests under review alone. */
  watch(): Promise<Pass>
  /** The scheduler's decision, not counting the big review (`jobId`) as the one that is running. */
  next(jobId: number): Promise<NextAction>
  /** Claims one ordinary job and reviews it; `first` on the first claim of a gap. */
  review(first: boolean): Promise<Turn>
  /** The gap is over; `ran` reviews were claimed in it. */
  end(jobId: number, ran: number): void
}

export type LoopDeps = {
  clock: Clock
  rng: Rng
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
  stop: AbortSignal
  /** Called at the top of every turn, before anything else; it must return at once (it starts work in the background, such as the notification sender). */
  beside?(): void
  /**
   * Asked before each sleep: the sleep lasts `most` ms at the longest and ends when `woken` aborts. Undefined when
   * nothing needs the loop before its own next time.
   */
  rest?(): { most: number; woken: AbortSignal } | undefined
  /** One watcher pass, already logged by the caller: the poll interval to follow, and why it failed if it did. */
  watch(): Promise<Pass>
  next(): Promise<NextAction>
  /** How many reviews may be under way at once now; absent means 1. It never changes while one is under way. */
  places?(): number
  /** Claims one job and reviews it. `standAside` is given only when `aside` is, `place` only with two or more places. */
  review(standAside?: StandAside, place?: Place): Promise<Turn>
  /** Absent: a big review runs to its end before anything else does. */
  aside?(): Aside
}

export async function runLoop(deps: LoopDeps): Promise<void> {
  const { clock, rng, stop } = deps
  let nextPollAt = 0
  let pollDelayMs = DEFAULT_POLL_SECONDS * 1000
  let pollFailures = 0
  let claimFailures = 0
  let claimHeldUntil = 0
  let claimDelayMs = 0
  let passFailed = false

  const pool = createReviewPool<Turn>(stop)
  const halt = pool.halt

  const delayOf = (ms: number): number => (Number.isFinite(ms) ? ms : DEFAULT_POLL_SECONDS * 1000)
  const sleepUntil = async (deadline: number): Promise<void> => {
    const rest = deps.rest?.()
    const wait = Math.min(delayOf(deadline - clock.now()), rest?.most ?? Infinity)
    const ms = Math.min(Math.max(MIN_SLEEP_MS, wait), Math.max(MIN_SLEEP_MS, pollDelayMs))
    // a review under way, or one that has just ended, ends the sleep when it finishes
    const woken = pool.size() > 0 || pool.woken().aborted ? [pool.woken()] : []
    if (rest === undefined && woken.length === 0) return deps.sleep(ms, halt)
    // by hand, not `AbortSignal.any`: the listeners come off after each sleep, so none piles up on `stop`
    const cut = new AbortController()
    const end = (): void => cut.abort()
    const signals = [halt, ...(rest === undefined ? [] : [rest.woken]), ...woken]
    for (const signal of signals) signal.addEventListener('abort', end, { once: true })
    if (signals.some((signal) => signal.aborted)) end()
    try {
      await deps.sleep(ms, cut.signal)
    } finally {
      for (const signal of signals) signal.removeEventListener('abort', end)
    }
  }

  /** A watcher pass and the next one's time, whoever asked for it; false when it failed. */
  const poll = async (watch: () => Promise<Pass>): Promise<boolean> => {
    const pass = await watch()
    if (halt.aborted) return false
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
    return pass.failure === undefined
  }
  /** Holds claims back after one that failed; a claim the request reserve refused has its own wait. */
  const claimFailed = (turn: Turn): void => {
    if (turn.claimFailure === undefined) return
    if (turn.claimReserved === true) {
      // The request reserve ends at a known time and the scheduler holds claims until then: no back-off of its own.
      claimFailures = 0
      return
    }
    claimFailures++
    claimDelayMs = delayOf(
      nextDelayMs({
        pollSeconds: DEFAULT_POLL_SECONDS,
        failure: { kind: turn.claimFailure, message: '' },
        consecutiveFailures: claimFailures,
        rng,
      }),
    )
    claimHeldUntil = clock.now() + claimDelayMs
  }
  const gap = async (aside: Aside, jobId: number): Promise<void> => {
    let ran = 0
    try {
      while (ran < ASIDE_MOST && !stop.aborted) {
        deps.beside?.()
        if (clock.now() >= nextPollAt && !(await poll(() => aside.watch()))) break
        const action = await aside.next(jobId)
        if (stop.aborted || action.action !== 'run' || clock.now() < claimHeldUntil) break
        const turn = await aside.review(ran === 0)
        claimFailed(turn)
        // nothing was there to claim
        if (turn.claimFailure !== undefined || (!turn.ran && turn.moved !== true)) break
        claimFailures = 0
        ran++
      }
    } finally {
      // what the last review of the gap left to send goes out now, not when the big one ends
      deps.beside?.()
      aside.end(jobId, ran)
    }
  }
  /** One claim and review, with the hook for a big one. */
  const reviewTurn = async (): Promise<Turn> => {
    const aside = deps.aside?.()
    if (aside === undefined) return deps.review()
    let broke: { error: unknown } | undefined
    const standAside: StandAside = async (jobId) => {
      if (broke !== undefined) return
      try {
        await gap(aside, jobId)
      } catch (error) {
        broke = { error }
      }
    }
    let turn: Turn
    try {
      turn = await deps.review(standAside)
    } catch (error) {
      if (broke === undefined) throw error
      throw new AggregateError([broke.error, error], 'a gap and then the big review failed', {
        cause: error,
      })
    }
    if (broke !== undefined) throw broke.error
    return turn
  }

  /** One turn, taken at the desk: until when to sleep, or null to go straight on. */
  const takeTurn = async (release: Release): Promise<number | null> => {
    deps.beside?.()
    const at = clock.now()
    if (nextPollAt > at + pollDelayMs) nextPollAt = at + pollDelayMs
    if (claimHeldUntil > at + claimDelayMs) claimHeldUntil = at + claimDelayMs
    if (pool.takeMoved() && nextPollAt > Math.max(at, claimHeldUntil)) {
      claimHeldUntil = nextPollAt
      claimDelayMs = nextPollAt - at
    }
    if (clock.now() >= nextPollAt) {
      const ok = await poll(() => deps.watch())
      if (halt.aborted) return null
      passFailed = !ok
      if (!ok) return nextPollAt
    }

    const action = await deps.next()
    if (halt.aborted) return null

    if (action.action !== 'run') {
      const until = action.action === 'wait' && action.until !== null ? action.until : Infinity
      return Math.min(until, nextPollAt)
    }
    // `rest` can end the back-off sleep of a failed pass early: its review still waits for a pass that works
    if (passFailed) return nextPollAt
    if (clock.now() < claimHeldUntil) return Math.min(claimHeldUntil, nextPollAt)

    const turn =
      (deps.places?.() ?? 1) > 1
        ? await pool.start(release, (place) => deps.review(undefined, place))
        : await reviewTurn()
    if (halt.aborted) return null
    if (turn === 'under-way') {
      claimFailures = 0
      return null
    }
    if (turn.claimFailure !== undefined) {
      claimFailed(turn)
      return turn.claimReserved === true ? null : Math.min(claimHeldUntil, nextPollAt)
    }
    claimFailures = 0
    if (turn.moved === true) return nextPollAt
    if (turn.ran) return null
    // beside reviews under way there is nothing to ask again about before one ends or a pass has run
    return pool.size() > 0 ? nextPollAt : Math.min(clock.now() + NOTHING_CLAIMED_MS, nextPollAt)
  }

  try {
    while (!halt.aborted) {
      const release = await pool.take()
      let until: number | null = null
      try {
        pool.renew()
        if (!halt.aborted) until = await takeTurn(release)
      } finally {
        release()
      }
      if (until !== null) await sleepUntil(until)
    }
  } catch (error) {
    pool.fail(error)
  }
  await pool.close()
}
