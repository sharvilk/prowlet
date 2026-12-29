// How long a listed pull request waited for its review, how long the review took and what it cost, from what PRowlet
// recorded: the job row, the history's "review started" rows and the pass rows. The store reads them for every row of a
// reply at once (`listReviewRuns`); nothing here reads anything.
//
//   requested ────waitedMs───► review started ────tookMs───► last pass row of that run
//
// Pure: the time is an argument. A figure that is not recorded is null, never 0.

import { attemptsOf, isPartialAttempt, totalsOf } from './usageReport.js'
import type { StoredPassUsage } from './watch-types.js'
import type { ReviewRunFacts, ReviewRunJob } from './watch-ports.js'

export type RowFigures = {
  /** From when the request was found to when the review started; for one in line, until now. */
  waitedMs: number | null
  /** From the review's start to its end; for one being reviewed, so far. */
  tookMs: number | null
  /** The sum of every pass row of the job, every attempt. */
  costUsd: number | null
  /** Some of that cost was not reported. */
  costPartial: boolean
}

export const NO_FIGURES: RowFigures = {
  waitedMs: null,
  tookMs: null,
  costUsd: null,
  costPartial: false,
}

/**
 * When a finished or running review's wait began: when the request was found, or when a dry run was queued again.
 * Null for a review the owner asked for or promoted from the backlog: its wait is not from the request, and when they
 * asked is not kept. The median wait on Home and each row's wait both read this.
 */
export function requestedAt(job: {
  createdAt: number
  revivedAt: number | null
  asked: number
  promoted: boolean
}): number | null {
  return job.asked > 0 || job.promoted ? null : (job.revivedAt ?? job.createdAt)
}

/** Since when a queued job has been in line: when it was found, or for one asked for, promoted or queued again after a dry run, when it was last put there. */
export function waitingSince(job: {
  createdAt: number
  updatedAt: number
  promoted: boolean
  dry: boolean
}): number {
  return job.promoted || job.dry ? job.updatedAt : job.createdAt
}

const newestUpTo = (times: readonly number[], limit: number): number | null => {
  let newest: number | null = null
  for (const at of times) if (at <= limit && (newest === null || at > newest)) newest = at
  return newest
}

type Times = Pick<RowFigures, 'waitedMs' | 'tookMs'>

/** A job in line or being reviewed, as it stands now. */
function liveTimes(job: ReviewRunJob, now: number): Times {
  if (job.state === 'queued') {
    return { waitedMs: Math.max(0, now - waitingSince(job)), tookMs: null }
  }
  if (job.state !== 'reviewing') return { waitedMs: null, tookMs: null }
  // the claim is the job's last change while it is being reviewed
  const requested = requestedAt(job)
  return {
    waitedMs: requested === null ? null : Math.max(0, job.updatedAt - requested),
    tookMs: Math.max(0, now - job.updatedAt),
  }
}

/** The run that stands at `limit`: the newest start by then, and the newest pass row of it. */
function finishedTimes(job: ReviewRunJob, ends: readonly number[], limit: number): Times {
  const start = newestUpTo(job.starts, limit)
  if (start === null) return { waitedMs: null, tookMs: null }
  const requested = requestedAt(job)
  const end = newestUpTo(ends, limit)
  return {
    waitedMs: requested === null ? null : Math.max(0, start - requested),
    // a run that recorded no pass has no known end
    tookMs: end === null || end < start ? null : end - start,
  }
}

/**
 * The figures of a job. With `until` (when the row was recorded) they are those of the run the row is about, so a row
 * of an earlier review keeps its own times while the job is being reviewed again; without it, of the job as it stands.
 */
export type FiguresOf = (jobId: number | null, until?: number) => RowFigures

export function figuresFrom(facts: ReviewRunFacts, now: number): FiguresOf {
  const jobs = new Map(facts.jobs.map((job) => [job.id, job]))
  const usage = new Map<number, StoredPassUsage[]>()
  for (const row of facts.usage) {
    const rows = usage.get(row.jobId)
    if (rows === undefined) usage.set(row.jobId, [row])
    else rows.push(row)
  }
  return (jobId, until) => {
    const job = jobId === null ? undefined : jobs.get(jobId)
    if (job === undefined) return NO_FIGURES
    const attempts = attemptsOf(usage.get(job.id) ?? [])
    const costUsd = totalsOf(attempts).costUsd
    const live = job.state === 'queued' || job.state === 'reviewing' || job.state === 'backlog'
    return {
      ...(until === undefined && live
        ? liveTimes(job, now)
        : finishedTimes(
            job,
            attempts.map((a) => a.at),
            until ?? Number.POSITIVE_INFINITY,
          )),
      costUsd,
      costPartial: costUsd !== null && attempts.some(isPartialAttempt),
    }
  }
}
