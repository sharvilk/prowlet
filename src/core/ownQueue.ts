// Where a pull request of the owner's own stands in the queue: behind every colleague's. Pure, and asked again from
// the queue and the day's count at every claim.

import { isOwnPull } from './publication-policy.js'
import type { QueuedJob } from './watch-types.js'

/** Whether this job gives way: the owner's own pull request that nobody asked to have reviewed by hand. */
export function givesWay(job: QueuedJob, login: string | null): boolean {
  return !job.promoted && job.asked === 0 && isOwnPull(job.author, login)
}

/** How soon a colleague's head must be due to stand still for the owner's own to be held back. */
export const COLLEAGUE_SOON_MS = 15 * 60_000
/** The longest an own one gives way to heads that are only about to stand still, so a colleague who keeps pushing cannot starve it. */
export const OWN_HELD_MOST_MS = 2 * 60 * 60_000

export const pullName = (job: Pick<QueuedJob, 'repo' | 'number'>): string =>
  `${job.repo.toLowerCase()}#${job.number}`

/**
 * Whether a colleague's review is about to become ready: a queued first review whose head has at most 15 minutes left
 * to stand still (`waits`, by job id), or a follow-up whose quiet period ends within that. A job that waits for
 * anything else counts for nothing.
 */
export function colleagueDueSoon(
  queued: readonly QueuedJob[],
  login: string | null,
  waits: ReadonlyMap<number, number>,
  followUpReadyAt: number | null,
  now: number,
): boolean {
  // one whose time has just passed is queued by the next head-move pass
  if (followUpReadyAt !== null && Math.abs(followUpReadyAt - now) <= COLLEAGUE_SOON_MS) return true
  return queued.some(
    (job) =>
      job.state === 'queued' &&
      !isOwnPull(job.author, login) &&
      (waits.get(job.id) ?? Infinity) - now <= COLLEAGUE_SOON_MS,
  )
}

/**
 * Whether what is left of the day's limit is kept for colleagues' pull requests: its last quarter, rounded up. A limit
 * of one keeps nothing, so that the owner's own are not left out for ever.
 */
export function keptForColleagues(cap: number | null, started: number): boolean {
  return cap !== null && cap > 1 && started >= cap - Math.ceil(cap / 4)
}
