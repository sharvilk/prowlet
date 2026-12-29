// The order reviews began in, and what was last recorded against each of the four things that hold reviews back.
//
//   review starts ─► begun + 1, and that number is the review's
//   a limit, throttle, switch-off or breaker failure is recorded ─► stamped with `begun` as it is then
//
//   stamp < a review's number   it was there when the review began
//   stamp >= a review's number  it came after, so the review was already running
//
// A count, not a time: the clock can be set back.

export const HELD = ['usageLimit', 'throttle', 'adminPause', 'breaker'] as const

export type Held = (typeof HELD)[number]

/** Kept in the state database. A stamp of 0 means nothing was recorded. */
export type ReviewOrder = { begun: number } & Record<Held, number>

export const INITIAL_REVIEW_ORDER: ReviewOrder = {
  begun: 0,
  usageLimit: 0,
  throttle: 0,
  adminPause: 0,
  breaker: 0,
}

/**
 * The stored value, or the initial one when it is not a whole order (an edited database). No stamp is read as later
 * than the newest review, so one can never hold against every review to come.
 */
export function readReviewOrder(value: unknown): ReviewOrder {
  if (typeof value !== 'object' || value === null) return INITIAL_REVIEW_ORDER
  const v = value as Record<string, unknown>
  const keys = Object.keys(INITIAL_REVIEW_ORDER) as (keyof ReviewOrder)[]
  const whole = (x: unknown): x is number =>
    typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
  if (!keys.every((key) => whole(v[key]))) return INITIAL_REVIEW_ORDER
  const begun = v['begun'] as number
  return Object.fromEntries(
    keys.map((key) => [key, Math.min(v[key] as number, begun)]),
  ) as ReviewOrder
}
