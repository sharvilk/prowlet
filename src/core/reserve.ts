// The request reserve: `[limits] reserve_requests`, GitHub's hourly requests PRowlet leaves alone.
//
//   every GitHub read ──observe──► remaining / reset of the last core-limit response
//                                          │
//   remaining < reserve_requests and the reset still ahead ──► held until the reset
//                                          │
//   background reads go through guard(): while held, a read is not sent and fails as `rate_limited`
//   with the wait to the reset, so the watch pass, a confirmation, a claim, a head-move read and a
//   held approval stop the way they do for GitHub's own limit, and the loop waits the same way.
//
// What never goes through the guard: the publish step's own reads and the approval writer (the review
// just paid for is posted, and a withdrawal is never delayed), and the head-move reads of a pull
// request PRowlet has approved (a moved head is still noticed and the approval dismissed).
// Responses of another rate-limit bucket (search, graphql) are ignored: their `remaining` is not the
// hourly core budget.

import { GithubError } from './github-errors.js'
import type { Clock } from './ports.js'
import type { GithubHttp } from './watch-ports.js'

/** The newest reading of the core budget: requests left, and the instant (ms) the hour resets. */
export type RateReading = { remaining: number; resetAt: number }

export type Reserve = {
  /** The same port, with each response's rate-limit headers read on the way back. */
  observe(http: GithubHttp): GithubHttp
  /** The same port, but a read is refused while the reserve holds. Wrap an observed port. */
  guard(http: GithubHttp): GithubHttp
  /** The instant (ms) background passes wait until; null when no reserve is set or enough requests remain. */
  heldUntil(): number | null
  /** Requests the newest response showed as left; null before any. */
  remaining(): number | null
}

/** The reading in a response's headers, or null when it has none or belongs to a bucket other than `core`. */
export function readRate(headers: Readonly<Record<string, string>>): RateReading | null {
  const resource = headers['x-ratelimit-resource']
  if (resource !== undefined && resource !== 'core') return null
  const remaining = headers['x-ratelimit-remaining']
  const reset = headers['x-ratelimit-reset']
  if (remaining === undefined || reset === undefined) return null
  if (!/^\d+$/.test(remaining.trim()) || !/^\d+$/.test(reset.trim())) return null
  return { remaining: Number(remaining.trim()), resetAt: Number(reset.trim()) * 1000 }
}

export function createReserve(deps: { clock: Clock; limit: () => number | null }): Reserve {
  let reading: RateReading | null = null

  const heldUntil = (): number | null => {
    const limit = deps.limit()
    if (limit === null || reading === null) return null
    return reading.remaining < limit && reading.resetAt > deps.clock.now() ? reading.resetAt : null
  }

  return {
    observe: (http) => ({
      async get(path, options) {
        const res = await http.get(path, options)
        reading = readRate(res.headers) ?? reading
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
            {
              retryAfterMs: Math.max(1000, until - deps.clock.now()),
            },
          )
        }
        return http.get(path, options)
      },
    }),
    heldUntil,
    remaining: () => reading?.remaining ?? null,
  }
}

/** What `prowlet status` reads while the reserve holds: when, and the numbers that caused it. Stored in the state database. */
export type StoredReserve = { until: number; remaining: number; limit: number }

/** The stored hold if it is whole and still ahead of `now`; null otherwise. */
export function readStoredReserve(value: unknown, now: number): StoredReserve | null {
  if (typeof value !== 'object' || value === null) return null
  const { until, remaining, limit } = value as Record<string, unknown>
  if (typeof until !== 'number' || typeof remaining !== 'number' || typeof limit !== 'number')
    return null
  return Number.isFinite(until) && until > now ? { until, remaining, limit } : null
}
