// Runs the store's retention sweep from the watch loop: once the first time it is asked, then at most once an hour.
// It is called between turns, never inside a review, and it never throws: a failed sweep is told once (and again only
// after a sweep has worked in between), and the service and every review go on.
//
// A sweep waits while the clock cannot be trusted. GitHub's own time is the reference (githubDate.ts): when the newest
// recorded skew is more than a day either way the sweep is skipped and the service says so once; with no recent skew
// the store looks at the newest row it holds instead.

import { clockVerdict } from './githubDate.js'
import { SWEEP_EVERY_MS } from './retention.js'
import type { Clock } from './ports.js'
import type { WatchStore } from './watch-ports.js'

export type RetentionSweeperDeps = {
  store: Pick<WatchStore, 'sweepRetention' | 'getState'>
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
  let toldSkew = false
  return {
    run(): void {
      const now = deps.clock.now()
      // a clock put back after a jump forward must not hold the next sweep off for months
      if (now < nextAt && nextAt - now <= SWEEP_EVERY_MS) return
      nextAt = now + SWEEP_EVERY_MS
      let verdict: ReturnType<typeof clockVerdict> = 'unknown'
      try {
        verdict = clockVerdict(now, deps.store.getState().clockSkew)
      } catch {
        // an unreadable state is told by the sweep itself below
      }
      if (verdict === 'skewed') {
        if (!toldSkew) {
          deps.say(
            "the retention sweep was skipped: this machine's clock differs from GitHub's by more than a day; it sweeps again when they agree",
          )
        }
        toldSkew = true
        return
      }
      toldSkew = false
      try {
        const swept = deps.store.sweepRetention(now, deps.keepReviewDays(), verdict === 'ok')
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
