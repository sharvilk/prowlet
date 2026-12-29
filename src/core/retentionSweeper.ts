// Runs the store's retention sweep from the watch loop. It is called by the loop's own turn, never by a review, and
// with several reviews at once it runs while they read: it is one synchronous transaction taken at the desk. A pull
// request with a job under review is not past its time, so its records and questions stay. Its kept finder passes, only
// a cache, still go after two days or once it was last seen closed without merging, and the row caps of the logs take
// the oldest rows whichever pull request they belong to. It never throws: a failed sweep is told once (and again only after a sweep has worked in between), and the service and
// every review go on.
//
// A sweep runs only on fresh trusted time: a skew between GitHub's `date` header and the clock that this process read
// within the last ten minutes (githubDate.ts) and that is within a day. Without one it waits, silently, and is asked
// again at the next turn, so it runs within a minute or two of the first response after a start, a wake from sleep or
// a return of the network. A fresh skew of more than a day is told once. Once it has run, the next sweep is an hour on.

import { lookAt } from './lastLook.js'
import { clockVerdict } from './githubDate.js'
import type { ClockWatch } from './githubDate.js'
import { SWEEP_EVERY_MS } from './retention.js'
import type { Clock } from './ports.js'
import type { WatchStore } from './watch-ports.js'

export type RetentionSweeperDeps = {
  store: Pick<WatchStore, 'sweepRetention'>
  clock: Clock
  /** `[rereview] keep_review_days` as it reads now (the settings are read again every turn). */
  keepReviewDays: () => number
  say: (line: string) => void
  /** The skew this process last read from GitHub. */
  watch: ClockWatch
}

export function createRetentionSweeper(deps: RetentionSweeperDeps): { run(): void } {
  let nextAt = -Infinity
  let failing = false
  let toldRemoved = false
  let toldSkew = false
  return {
    run(): void {
      const now = deps.clock.now()
      const verdict = clockVerdict(now, deps.watch.latest())
      if (verdict === 'waiting') return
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
      // a clock put back after a jump forward must not hold the next sweep off for months
      if (now < nextAt && nextAt - now <= SWEEP_EVERY_MS) return
      nextAt = now + SWEEP_EVERY_MS
      try {
        const swept = deps.store.sweepRetention(now, deps.keepReviewDays())
        failing = false
        const parts = Object.entries(swept.deleted).map(([table, n]) => `${table} ${n}`)
        if (!toldRemoved && parts.length > 0) {
          toldRemoved = true
          deps.say(`the retention sweep removed rows past their time: ${parts.join(', ')}`)
        }
      } catch (error) {
        if (!failing) {
          deps.say(
            `the retention sweep failed and removed nothing: ${error instanceof Error ? lookAt(error.message).text : 'unknown error'}; it tries again in an hour`,
          )
        }
        failing = true
      }
    },
  }
}
