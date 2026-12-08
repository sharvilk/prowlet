// The request reserve: `[limits] reserve_requests`, GitHub's hourly requests PRowlet leaves alone.
//
//   every GitHub read ──observe──► remaining / reset of the last core-limit response
//                                          │
//   remaining < reserve_requests and the reset still ahead ──► held until the reset
//                                          │
//   background reads go through guard(): while held, a read is not sent and fails as `rate_limited`
//   with the wait to the reset, so the watch pass, a confirmation, a claim, a head-move read and a
//   held approval stop the way they do for GitHub's own limit, and the loop waits the same way; the
//   notification sender's reminder and touch-sweep reads are refused too and tried again later.
//
// What never goes through the guard: the publish step's own reads and the approval writer (the review
// just paid for is posted, and a withdrawal is never delayed), and the head-move reads of a pull
// request whose approval still stands (or may stand): a moved head is still noticed and the approval dismissed.
// Responses of another rate-limit bucket (search, graphql) are ignored: their `remaining` is not the
// hourly core budget.

import { GithubError } from './github-errors.js'
import type { Clock } from './ports.js'
import type { GithubHttp } from './watch-ports.js'

/** The newest reading of the core budget: requests left, the instant (ms) the hour resets, and the hourly budget when GitHub said it. */
export type RateReading = { remaining: number; resetAt: number; budget: number | null }

/**
 * GitHub's window is one hour. A reset further ahead than that (plus slack) is a malformed header, and believing it
 * would hold the passes for as long as it says. This guards against a bad header; it is not a user limit.
 */
const RESET_CLAMP_MS = 61 * 60 * 1000

export type Reserve = {
  /** The same port, with each response's rate-limit headers read on the way back. */
  observe(http: GithubHttp): GithubHttp
  /** The same port, but a read is refused while the reserve holds. Wrap an observed port. */
  guard(http: GithubHttp): GithubHttp
  /** The instant (ms) background passes wait until; null when no reserve is set or enough requests remain. */
  heldUntil(): number | null
  /** Requests the newest response showed as left; null before any. */
  remaining(): number | null
  /** The hourly budget the newest response showed (`x-ratelimit-limit`); null before any or when GitHub did not say. */
  budget(): number | null
}

/** The reading in a response's headers, or null when it has none or belongs to a bucket other than `core`. */
export function readRate(headers: Readonly<Record<string, string>>): RateReading | null {
  const resource = headers['x-ratelimit-resource']
  if (resource !== undefined && resource !== 'core') return null
  const remaining = headers['x-ratelimit-remaining']
  const reset = headers['x-ratelimit-reset']
  if (remaining === undefined || reset === undefined) return null
  if (!/^\d+$/.test(remaining.trim()) || !/^\d+$/.test(reset.trim())) return null
  const limit = headers['x-ratelimit-limit']
  const budget = limit !== undefined && /^\d+$/.test(limit.trim()) ? Number(limit.trim()) : null
  return { remaining: Number(remaining.trim()), resetAt: Number(reset.trim()) * 1000, budget }
}

export function createReserve(deps: { clock: Clock; limit: () => number | null }): Reserve {
  let reading: RateReading | null = null

  const heldUntil = (): number | null => {
    const limit = deps.limit()
    if (limit === null || reading === null) return null
    return reading.remaining < limit && reading.resetAt > deps.clock.now() ? reading.resetAt : null
  }

  // Responses can arrive out of order: within one window the lower `remaining` stands, and an older window never replaces a newer one.
  const merge = (current: RateReading | null, seen: RateReading): RateReading => {
    if (current === null || seen.resetAt > current.resetAt) return seen
    if (seen.resetAt < current.resetAt) return current
    return {
      ...seen,
      remaining: Math.min(current.remaining, seen.remaining),
      budget: seen.budget ?? current.budget,
    }
  }

  return {
    observe: (http) => ({
      async get(path, options) {
        const res = await http.get(path, options)
        const seen = readRate(res.headers)
        if (seen !== null) {
          const now = deps.clock.now()
          const malformed = seen.resetAt > now + RESET_CLAMP_MS
          // A malformed reset never extends a window that is still live: only a first reading, or one after the
          // window has passed, may be cut to the clamp.
          const live = reading !== null && reading.resetAt > now
          if (!(malformed && live))
            reading = merge(reading, {
              ...seen,
              resetAt: Math.min(seen.resetAt, now + RESET_CLAMP_MS),
            })
        }
        return res
      },
    }),
    guard: (http) => ({
      async get(path, options) {
        const until = heldUntil()
        if (until !== null) {
          throw new GithubError(
            'rate_limited',
            'the request reserve holds until the hourly reset',
            { retryAfterMs: Math.max(1000, until - deps.clock.now()), reserved: true },
          )
        }
        return http.get(path, options)
      },
    }),
    heldUntil,
    remaining: () => reading?.remaining ?? null,
    budget: () => reading?.budget ?? null,
  }
}

/** What `prowlet status` reads while the reserve holds: when, and the numbers that caused it. Stored in the state database. */
export type StoredReserve = {
  until: number
  remaining: number
  limit: number
  budget: number | null
  dry: boolean
}

/** The stored hold if it is whole and still ahead of `now`; null otherwise. */
export function readStoredReserve(value: unknown, now: number): StoredReserve | null {
  if (typeof value !== 'object' || value === null) return null
  const { until, remaining, limit, budget, dry } = value as Record<string, unknown>
  if (typeof until !== 'number' || typeof remaining !== 'number' || typeof limit !== 'number')
    return null
  return Number.isFinite(until) && until > now
    ? {
        until,
        remaining,
        limit,
        budget: typeof budget === 'number' ? budget : null,
        dry: dry === true,
      }
    : null
}
