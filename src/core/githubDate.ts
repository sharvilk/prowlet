// What the retention sweep trusts about the clock: GitHub's own idea of the time. Every successful response carries a
// `date` header; the difference between it and this machine's clock is kept (at most once a minute) in the state
// database, and a sweep waits while the two differ by more than a day. A machine that slept for days moves both
// clocks together and is not held back; a clock that jumped is.
//
//   GithubHttp.get ─► response ─ date header ─► skew = date − clock.now() ─► state.clockSkew { skewMs, readAt }
//   sweeper ─ clockVerdict(now, state.clockSkew) ─► ok │ skewed │ unknown (never read, or read over a week ago)

import { CLOCK_JUMP_MS } from './retention.js'
import type { Clock } from './ports.js'
import type { GithubHttp, WatchStore } from './watch-ports.js'

/** A skew is recorded at most this often. */
export const SKEW_EVERY_MS = 60_000

/** A skew older than this (or from the future) counts as unknown. */
export const SKEW_STALE_MS = 7 * 86_400_000

export type ClockVerdict = 'ok' | 'skewed' | 'unknown'

/** Whether the clock can be trusted, from the newest recorded skew. */
export function clockVerdict(
  now: number,
  skew: { skewMs: number; readAt: number } | null,
): ClockVerdict {
  if (skew === null || Math.abs(now - skew.readAt) > SKEW_STALE_MS) return 'unknown'
  return Math.abs(skew.skewMs) > CLOCK_JUMP_MS ? 'skewed' : 'ok'
}

/** The same port, recording the skew from the `date` header of each successful response. Reads are never changed or failed by it. */
export function recordGithubDate(
  http: GithubHttp,
  deps: { clock: Clock; store: Pick<WatchStore, 'patchState'> },
): GithubHttp {
  let recordedAt = -Infinity
  return {
    async get(path, options) {
      const res = await http.get(path, options)
      const now = deps.clock.now()
      if (res.status < 400 && Math.abs(now - recordedAt) >= SKEW_EVERY_MS) {
        const date = Date.parse(res.headers['date'] ?? '')
        if (Number.isFinite(date)) {
          recordedAt = now
          try {
            deps.store.patchState({ clockSkew: { skewMs: date - now, readAt: now } })
          } catch {
            // a state write that failed is not a failed read; the skew stays what it was
          }
        }
      }
      return res
    },
  }
}
