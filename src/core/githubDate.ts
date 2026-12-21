// What the retention sweep trusts about the clock: GitHub's own idea of the time, read by this process a moment ago.
// Every successful response carries a `date` header; the difference between it and this machine's clock is the skew,
// and it is kept in memory (never stored: one from an earlier run says nothing about this one).
//
//   GithubHttp.get ─► response ─ date header ─► skew = date − clock.now() ─► ClockWatch { skewMs, readAt }
//   sweeper ─ clockVerdict(now, watch.latest()) ─► ok │ skewed │ waiting
//
// No fresh trusted time, no sweep: a clock that jumped, a machine just woken from sleep and one that is offline all
// wait until a response has been read and agrees.

import { CLOCK_JUMP_MS } from './retention.js'
import type { Clock } from './ports.js'
import type { GithubHttp } from './watch-ports.js'

/** A skew is recorded at most this often. */
export const SKEW_EVERY_MS = 60_000

/** A skew counts only this long after it was read. */
export const SKEW_FRESH_MS = 10 * 60_000

export type Skew = { skewMs: number; readAt: number }

/** `ok`: a fresh skew within a day; `skewed`: a fresh skew more than a day either way; `waiting`: no fresh skew from this process. */
export type ClockVerdict = 'ok' | 'skewed' | 'waiting'

export type ClockWatch = {
  record(skew: Skew): void
  latest(): Skew | null
}

export function createClockWatch(): ClockWatch {
  let latest: Skew | null = null
  return {
    record: (skew) => {
      latest = skew
    },
    latest: () => latest,
  }
}

/** Whether the clock can be trusted at `now`, from the newest skew this process read. */
export function clockVerdict(now: number, skew: Skew | null): ClockVerdict {
  if (skew === null || Math.abs(now - skew.readAt) > SKEW_FRESH_MS) return 'waiting'
  return Math.abs(skew.skewMs) > CLOCK_JUMP_MS ? 'skewed' : 'ok'
}

/** The same port, noting the skew from the `date` header of each successful response. Reads are never changed or failed by it. */
export function recordGithubDate(
  http: GithubHttp,
  deps: { clock: Clock; watch: ClockWatch },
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
          deps.watch.record({ skewMs: date - now, readAt: now })
        }
      }
      return res
    },
  }
}
