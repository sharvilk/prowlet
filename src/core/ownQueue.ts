// Where a pull request of the owner's own stands in the queue: behind every colleague's. Pure, and asked again from
// the queue and the day's count at every claim.

import { isOwnPull } from './publication-policy.js'
import type { QueuedJob } from './watch-types.js'

/** Whether this job gives way: the owner's own pull request that nobody asked to have reviewed by hand. */
export function givesWay(job: QueuedJob, login: string | null): boolean {
  return !job.promoted && job.asked === 0 && isOwnPull(job.author, login)
}

/**
 * Whether what is left of the day's limit is kept for colleagues' pull requests: its last quarter, rounded up. A limit
 * of one keeps nothing, so that the owner's own are not left out for ever.
 */
export function keptForColleagues(cap: number | null, started: number): boolean {
  return cap !== null && cap > 1 && started >= cap - Math.ceil(cap / 4)
}
