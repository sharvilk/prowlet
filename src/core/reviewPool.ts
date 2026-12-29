// The reviews that run beside the loop when there is more than one place, and the desk they share with it.
//
//   the loop holds the desk ─► start(review) ─► claim ─► away(checkout and passes) ─► gives the desk up
//                                                            │ the loop goes on: polls, claims, sleeps
//                              the desk is taken again ◄─────┘
//                              decide, post, record ─► gives it back, wakes the loop
//
// Whoever holds the desk is the only one that decides or writes. An error thrown by one review ends the service: the
// others are stopped, which puts their jobs back, and everything is awaited before it is thrown.

import { createDesk } from './desk.js'
import type { Release } from './desk.js'

/** Gives the desk up while `work` runs and takes it again before its result is looked at. */
export type Away = <T>(work: () => Promise<T>) => Promise<T>

/** What a review that runs beside others is given: how to leave the desk, and the signal that stops it. */
export type Place = { away: Away; stop: AbortSignal }

export type ReviewPool<Turn> = {
  take(): Promise<Release>
  /** Aborts on a stop request and on the first error. */
  halt: AbortSignal
  /** The reviews under way. */
  size(): number
  /** Aborts when a review has ended since `renew`. */
  woken(): AbortSignal
  renew(): void
  /** True once after a review that was under way ended because its pull request moved. */
  takeMoved(): boolean
  /**
   * Starts a review; call it holding the desk. Resolves 'under-way' once the review has given its turn at the desk up,
   * so the caller releases its hold, or with its result when it ended without doing so (nothing was claimed).
   */
  start(review: (place: Place) => Promise<Turn>): Promise<Turn | 'under-way'>
  fail(error: unknown): void
  /** Waits for every review to end, lets the stop signal go and throws what went wrong. */
  close(): Promise<void>
}

export function createReviewPool<Turn extends { moved?: boolean }>(
  stop: AbortSignal,
): ReviewPool<Turn> {
  const desk = createDesk()
  const running = new Set<Promise<void>>()
  const errors: unknown[] = []
  const halt = new AbortController()
  const onStop = (): void => halt.abort()
  if (stop.aborted) onStop()
  else stop.addEventListener('abort', onStop, { once: true })
  let wake = new AbortController()
  let moved = false
  const fail = (error: unknown): void => {
    errors.push(error)
    halt.abort()
  }

  return {
    take: () => desk.take(),
    halt: halt.signal,
    size: () => running.size,
    woken: () => wake.signal,
    renew() {
      if (wake.signal.aborted) wake = new AbortController()
    },
    takeMoved() {
      const was = moved
      moved = false
      return was
    },
    start(review) {
      // the desk as this review took it again; none while the caller's hold covers it
      let hold: Release | undefined
      let left = false
      let began = (): void => undefined
      const underWay = new Promise<'under-way'>((resolve) => {
        began = () => resolve('under-way')
      })
      const away: Away = async (work) => {
        hold?.()
        hold = undefined
        left = true
        began()
        try {
          return await work()
        } finally {
          hold = await desk.take()
        }
      }
      const run = (async () => review({ away, stop: halt.signal }))()
      // until the desk is given up, the result and any error are the caller's own
      const tracked: Promise<void> = run
        .then(
          (turn) => {
            if (left && turn.moved === true) moved = true
          },
          (error: unknown) => {
            if (left) fail(error)
          },
        )
        .then(() => {
          running.delete(tracked)
          if (!left) return
          hold?.()
          wake.abort()
        })
      running.add(tracked)
      return Promise.race([underWay, run])
    },
    fail,
    async close() {
      while (running.size > 0) await Promise.all(running)
      stop.removeEventListener('abort', onStop)
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) {
        throw new AggregateError(errors, 'several reviews failed', { cause: errors[0] })
      }
    },
  }
}
