// A pull request is never read twice at once. The claim passes its queued jobs over and the scheduler does not count
// them as waiting, both through this one reading of the queue.

import { pullName } from './ownQueue.js'
import type { QueuedJob } from './watch-types.js'

/** The queued jobs among `jobs` whose pull request has a job under review. */
export function waitingBehindReview(jobs: readonly QueuedJob[]): QueuedJob[] {
  const busy = new Set(jobs.filter((job) => job.state === 'reviewing').map(pullName))
  return jobs.filter((job) => job.state === 'queued' && busy.has(pullName(job)))
}
