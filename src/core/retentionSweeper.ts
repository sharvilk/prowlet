// Runs the store's retention sweep from the watch loop: once the first time it is asked, then at most once an hour.
// It is called between turns, never inside a review, and it never throws: a failed sweep is told once (and again only
// after a sweep has worked in between), and the service and every review go on.

import { CLOCK_JUMP_MS, SWEEP_EVERY_MS } from './retention.js'
import type { Clock } from './ports.js'
import type { WatchStore } from './watch-ports.js'

export type RetentionSweeperDeps = {
  store: Pick<WatchStore, 'sweepRetention'>
  clock: Clock
  /** `[rereview] keep_review_days` as it reads now (the settings are read again every turn). */
  keepReviewDays: () => number
  say: (line: string) => void
}

export function createRetentionSweeper(deps: RetentionSweeperDeps): { run(): void } {
  let nextAt = -Infinity
  let failing = false
  let skipping = false
  let toldRemoved = false
  let toldDrift = false
  // without a timer of its own a clock is its own reference, and no drift can show
  const monotonic = (): number => deps.clock.monotonic?.() ?? deps.clock.now()
  /** The wall and monotonic times of the last sweep the clocks agreed for (or of the first). */
  let base: { wall: number; mono: number } | null = null
  return {
    run(): void {
      const now = deps.clock.now()
      const mono = monotonic()
      // the hour is counted on the timer, so a wall clock that jumped cannot postpone the next sweep for months
      if (mono < nextAt) return
      nextAt = mono + SWEEP_EVERY_MS
      // Within a process the wall clock must have moved as far as the timer since the last agreed sweep. A jump (or a
      // sleep of more than a day, which stops the timer) shows as a gap, and the sweep waits while it lasts.
      if (base !== null && Math.abs(now - base.wall - (mono - base.mono)) > CLOCK_JUMP_MS) {
        if (!toldDrift) {
          deps.say(
            "the retention sweep was skipped: the clock moved more than a day beyond the machine's own timer since the last sweep; it sweeps again when they agree, or after a restart",
          )
        }
        toldDrift = true
        return
      }
      toldDrift = false
      base = { wall: now, mono }
      try {
        const swept = deps.store.sweepRetention(now, deps.keepReviewDays())
        failing = false
        if (swept.skipped) {
          if (!skipping) {
            deps.say(
              'the retention sweep was skipped: the clock reads more than a day past the newest row in the database; it sweeps again once PRowlet has written something newer',
            )
          }
          skipping = true
        } else {
          skipping = false
          const parts = Object.entries(swept.deleted).map(([table, n]) => `${table} ${n}`)
          if (!toldRemoved && parts.length > 0) {
            toldRemoved = true
            deps.say(`the retention sweep removed rows past their time: ${parts.join(', ')}`)
          }
        }
      } catch (error) {
        if (!failing) {
          deps.say(
            `the retention sweep failed and removed nothing: ${error instanceof Error ? error.message : 'unknown error'}; it tries again in an hour`,
          )
        }
        failing = true
      }
    },
  }
}
