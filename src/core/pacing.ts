// How long to wait before the next pass: GitHub's own polling interval when all is well, and a
// growing wait with a little jitter when something failed. Time and chance come in as arguments.

import type { Rng } from './ports.js'
import type { FailureKind, WatchFailure } from './watch-types.js'

export const DEFAULT_POLL_SECONDS = 60
const MIN_POLL_SECONDS = 30
const MAX_POLL_SECONDS = 3600
const MAX_RETRY_AFTER_MS = 2 * 60 * 60 * 1000

/** `X-Poll-Interval` in seconds: GitHub's value kept within sane bounds; 60 when missing or not a number. */
export function pollSeconds(header: string | undefined): number {
  if (header === undefined || !/^\d+$/.test(header.trim())) return DEFAULT_POLL_SECONDS
  return Math.min(MAX_POLL_SECONDS, Math.max(MIN_POLL_SECONDS, Number(header.trim())))
}

const BACKOFF: Record<FailureKind, { baseMs: number; capMs: number }> = {
  network: { baseMs: 30_000, capMs: 15 * 60_000 },
  server: { baseMs: 30_000, capMs: 15 * 60_000 },
  bad_response: { baseMs: 30_000, capMs: 15 * 60_000 },
  rate_limited: { baseMs: 60_000, capMs: 60 * 60_000 },
  // A signed-out or blocked token needs the person; looking again every few minutes costs nothing
  // and picks up a fresh `gh auth login` without a restart.
  token_unavailable: { baseMs: 5 * 60_000, capMs: 60 * 60_000 },
  account_unavailable: { baseMs: 5 * 60_000, capMs: 60 * 60_000 },
  account_mismatch: { baseMs: 5 * 60_000, capMs: 60 * 60_000 },
  auth: { baseMs: 5 * 60_000, capMs: 60 * 60_000 },
  forbidden: { baseMs: 5 * 60_000, capMs: 60 * 60_000 },
  bad_request: { baseMs: 5 * 60_000, capMs: 60 * 60_000 },
}

/**
 * The wait before the next pass. `consecutiveFailures` counts passes in a row that failed,
 * this one included. A wait GitHub asked for (Retry-After, or the rate limit's reset) is never
 * shortened; jitter only lengthens it.
 */
export function nextDelayMs(input: {
  pollSeconds: number
  failure?: WatchFailure
  consecutiveFailures: number
  rng: Rng
}): number {
  const poll = input.pollSeconds * 1000
  if (input.failure === undefined) return Math.round(poll * (0.95 + input.rng.next() * 0.1))
  const { baseMs, capMs } = BACKOFF[input.failure.kind]
  const steps = Math.max(0, input.consecutiveFailures - 1)
  const backoff = Math.min(capMs, baseMs * 2 ** Math.min(steps, 20))
  const asked = Math.min(input.failure.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS)
  if (asked >= backoff && asked >= poll) return Math.round(asked * (1 + input.rng.next() * 0.1))
  return Math.round(Math.max(poll, backoff) * (0.95 + input.rng.next() * 0.1))
}
