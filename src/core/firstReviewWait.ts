// The wait before a first review: a new pull request's head must stand still before PRowlet spends a review on it.
//
//   job queued for a head (created_at = when PRowlet first recorded that head)
//        │   a new head is a new job, so its clock starts again
//        ▼
//   ready at  min( created_at + first_review_wait_minutes ,  first sighting of the pull request + 30 minutes )
//
// Decided from stored times at each look, so nothing is held in memory per pull request and a restart neither resets
// the clock nor starts a review early. A review the owner asked for (`promoted`, or asked again) and a follow-up
// (`rereview`, which keeps `[rereview] quiet_minutes`) never wait; a first review that started and was carried to a new
// head (`began`) is not a follow-up and waits. A job put back after a failure has an old
// `created_at`, so its wait is long over.

import type { QueuedJob } from './watch-types.js'
import { MAX_FIRST_REVIEW_WAIT_MINUTES, resolveRepo } from './watch-scope.js'
import type { WatchConfig } from './watch-scope.js'
import type { WatchStore } from './watch-ports.js'

const MINUTE_MS = 60_000

/** The ceiling: no first review waits longer than this from when PRowlet first saw the pull request. */
export const FIRST_REVIEW_CEILING_MS = MAX_FIRST_REVIEW_WAIT_MINUTES * MINUTE_MS

/** Whether a job is a first review the owner did not ask for, started before or not: the only kind that waits. */
export function waitsForStillHead(job: QueuedJob): boolean {
  return (
    job.state === 'queued' &&
    (!job.rereview || job.began === true) &&
    !job.promoted &&
    job.asked === 0
  )
}

/**
 * When a first review may start, in milliseconds since the epoch: the head's stillness
 * (`headFirstSeenAt` plus the wait) or the ceiling from the pull request's first sighting, whichever is first.
 * A wait of 0 minutes is the job's own creation time, that is, at once.
 */
export function firstReviewReadyAt(
  headFirstSeenAt: number,
  pullFirstSeenAt: number,
  waitMinutes: number,
): number {
  const still = headFirstSeenAt + waitMinutes * MINUTE_MS
  return Math.min(still, pullFirstSeenAt + FIRST_REVIEW_CEILING_MS)
}

export type FirstReviewWaits = {
  /** Queued jobs still waiting, with the time each may start. */
  until: ReadonlyMap<number, number>
  /** The ids of those jobs: what the claim leaves in the queue. */
  ids: number[]
  /** The earliest time any of them may start; null when none waits. */
  earliest: number | null
}

export type FirstWaitStore = Pick<WatchStore, 'listJobs' | 'pullFirstSeenAt'>

/** The queued first reviews that are still waiting at `now`. Reads the queue and one index lookup per waiting job; keeps nothing. */
export function firstReviewWaits(
  store: FirstWaitStore,
  watch: WatchConfig,
  now: number,
): FirstReviewWaits {
  const until = new Map<number, number>()
  let earliest: number | null = null
  for (const job of store.listJobs(['queued'])) {
    // a job stamped after `now` means the clock was set back: it does not wait for a time that has not come
    if (!waitsForStillHead(job) || job.createdAt > now) continue
    const { allowed, settings } = resolveRepo(watch, job.repo)
    // a repository that left the allow-list does not wait: the claim drops its job at once
    const minutes = settings.firstReviewWaitMinutes
    if (!allowed || minutes <= 0) continue
    const readyAt = firstReviewReadyAt(
      job.createdAt,
      Math.min(job.createdAt, store.pullFirstSeenAt(job.repo, job.number) ?? job.createdAt),
      minutes,
    )
    if (readyAt <= now) continue
    until.set(job.id, readyAt)
    if (earliest === null || readyAt < earliest) earliest = readyAt
  }
  return { until, ids: [...until.keys()], earliest }
}

/** Whole minutes left until `readyAt`, at least 1 while any time is left. */
export function minutesLeft(readyAt: number, now: number): number {
  return Math.max(1, Math.ceil((readyAt - now) / MINUTE_MS))
}
