// Runs the store's retention sweep from the watch loop: once the first time it is asked, then at most once an hour.
// It is called between turns, never inside a review, and it never throws: a failed sweep is told once (and again only
// after a sweep has worked in between), and the service and every review go on.

import { SWEEP_EVERY_MS } from './retention.js'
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
  let nextAt = 0
  let failing = false
  return {
    run(): void {
      const now = deps.clock.now()
      if (now < nextAt) return
      nextAt = now + SWEEP_EVERY_MS
      try {
        deps.store.sweepRetention(now, deps.keepReviewDays())
        failing = false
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
