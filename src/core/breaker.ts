// The circuit breaker over reviews that fail for ordinary engine reasons. One bad pull request
// fails alone, and its own attempts (three) end it. The same failure across different pull
// requests means something shared is wrong (Claude signed out, a changed output shape, a limit
// wording nobody has seen), and left alone it would turn the whole queue into `failed` jobs.
//
//   ordinary failure ─► streak + 1 ─┬─ fewer than 3, or only one pull request so far ─► carry on
//                                   └─ 3 or more, from at least two jobs ─► trip:
//                                         the job goes back, reviews pause
//                                         15 min, then 30, then 60 (the cap) for each trip in a row
//   a review that works ─► everything back to the start
//
// After a trip the streak stays one short of the threshold, so the first failure after the pause
// trips again with a longer wait (the next review is the test), and a success clears it all.
// A job the breaker keeps giving back does not wait for ever when its failures cost something: from its
// third give-back in a row it counts an attempt each time the failed run used the owner's Claude seat
// (see abandonClaim in the state database), so it ends `failed`. A failure that costs nothing (a signed-out
// `claude`, an outage) never ends a job this way, however long it lasts.
// Usage limits, stops (`aborted`), a pull request that moved and a pull request that cannot be reviewed as it is
// (a diff or commit text too big for the scan, a prompt the model could not take whole, steering text in REVIEW.md, file names git cannot check out, instruction files left
// after cleaning: that job ends at once and asks the owner) are not failures of the engine and never reach it.
// With two or more places reviews fail side by side. A failure of a review that was already running when the last one
// was counted does not count again (one outage that ends four reviews is one failure), but it is noted: it can show
// that a second pull request fails, and once the failures of both sorts since the last success reach the threshold
// plus the reviews that can run beside one, reviews pause all the same.
// State is plain data kept in the state database; the clock is an argument.

/** How many ordinary failures in a row, from at least two jobs, trip the breaker. */
export const BREAKER_THRESHOLD = 3
/** The pauses for the first, second and later trips in a row. */
export const BREAKER_PAUSES_MS: readonly number[] = [15 * 60_000, 30 * 60_000, 60 * 60_000]

export type BreakerState = {
  /** Ordinary failures since the last success (held at `threshold - 1` after a trip). */
  failures: number
  /** The first job of the streak, to tell one bad pull request from a shared fault. */
  firstJobId: number | null
  /** True once a second job has failed in the streak. */
  mixed: boolean
  /** Trips since the last success. */
  trips: number
  /** Reviews are held until this time (ms); null when not held. */
  until: number | null
  /** The condition was shown in the history for this episode. */
  raised: boolean
  /** With two or more places: failures that ran beside a counted one, since the last success or trip. */
  beside?: number
}

/** What a failure among reviews that run side by side adds to the rule. */
export type Together = {
  /** It ran beside the last counted failure, so it does not count again. */
  beside: boolean
  /** The most reviews that can be running at once now: the places, or fewer pull requests. */
  most: number
}

export const INITIAL_BREAKER: BreakerState = {
  failures: 0,
  firstJobId: null,
  mixed: false,
  trips: 0,
  until: null,
  raised: false,
}

/** The stored value, or the initial state when it is not a whole breaker (an edited database). */
export function readBreaker(value: unknown): BreakerState {
  if (typeof value !== 'object' || value === null) return INITIAL_BREAKER
  const v = value as Record<string, unknown>
  const count = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0
  const ok =
    count(v['failures']) &&
    (v['firstJobId'] === null || count(v['firstJobId'])) &&
    typeof v['mixed'] === 'boolean' &&
    count(v['trips']) &&
    (v['until'] === null || (typeof v['until'] === 'number' && Number.isFinite(v['until']))) &&
    typeof v['raised'] === 'boolean' &&
    (v['beside'] === undefined || count(v['beside']))
  return ok ? (value as BreakerState) : INITIAL_BREAKER
}

/**
 * When the hold ends, or null when reviews are not held at `now`. A stored end is never read as
 * more than the longest hold from now, so a clock that was set back cannot stretch a hold.
 */
export function breakerHold(state: BreakerState, now: number): number | null {
  if (state.until === null || state.until <= now) return null
  return Math.min(state.until, now + (BREAKER_PAUSES_MS.at(-1) as number))
}

/** What an ordinary failure of job `jobId` does to the breaker. */
export function breakerFailure(
  state: BreakerState,
  jobId: number,
  now: number,
  together?: Together,
): { state: BreakerState; tripped: boolean; newEpisode: boolean } {
  const counts = together?.beside !== true
  const failures = state.failures + (counts ? 1 : 0)
  const beside = (state.beside ?? 0) + (counts ? 0 : 1)
  const firstJobId = state.firstJobId ?? jobId
  const mixed = state.mixed || jobId !== firstJobId
  const enough =
    failures >= BREAKER_THRESHOLD ||
    (together !== undefined && failures + beside >= BREAKER_THRESHOLD + together.most - 1)
  if (!enough || !mixed) {
    return {
      state: { ...state, failures, firstJobId, mixed, ...(beside > 0 ? { beside } : {}) },
      tripped: false,
      newEpisode: false,
    }
  }
  const pause = BREAKER_PAUSES_MS[Math.min(state.trips, BREAKER_PAUSES_MS.length - 1)] as number
  return {
    state: {
      failures: BREAKER_THRESHOLD - 1,
      firstJobId,
      mixed: true,
      trips: state.trips + 1,
      until: now + pause,
      raised: true,
    },
    tripped: true,
    newEpisode: !state.raised,
  }
}
