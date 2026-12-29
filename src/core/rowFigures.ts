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
  /** The sum of every pass row of the job, every attempt, up to the moment the row is about. */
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

/**
 * What the history row of a review's start begins with. A big review that stood aside writes another row of that kind
 * when it goes on, in other words: it is the same review, so it is no start.
 */
export const REVIEW_STARTED = 'review started'

/** Null when either end is not known, or when the clock was set back between them. */
const between = (from: number | null, to: number): number | null =>
  from === null || to < from ? null : to - from

/**
 * When the wait of the run that started at `start` began. A job asked for again keeps its row, marked as asked for and
 * promoted, so a run before the ask still waited since the request: known only when the history has every ask and the
 * job never was in the backlog.
 */
function requestedFor(job: ReviewRunJob, start: number): number | null {
  const beforeEveryAsk =
    job.asked > 0 && job.asks.length >= job.asked && job.asks.every((at) => at > start)
  return requestedAt(
    beforeEveryAsk && !job.enteredBacklog ? { ...job, asked: 0, promoted: false } : job,
  )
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
  return {
    waitedMs: between(requestedFor(job, job.updatedAt), job.updatedAt),
    tookMs: Math.max(0, now - job.updatedAt),
  }
}

/** The run that stands at `limit`: the newest start by then, and the newest pass row of it. */
function finishedTimes(job: ReviewRunJob, ends: readonly number[], limit: number): Times {
  const start = newestUpTo(job.starts, limit)
  if (start === null) return { waitedMs: null, tookMs: null }
  const end = newestUpTo(ends, limit)
  return {
    waitedMs: between(requestedFor(job, start), start),
    // a run that recorded no pass has no known end
    tookMs: end === null ? null : between(start, end),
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
    const limit = until ?? Number.POSITIVE_INFINITY
    const attempts = attemptsOf((usage.get(job.id) ?? []).filter((row) => row.at <= limit))
    const costUsd = totalsOf(attempts).costUsd
    const live = job.state === 'queued' || job.state === 'reviewing' || job.state === 'backlog'
    return {
      ...(until === undefined && live
        ? liveTimes(job, now)
        : finishedTimes(
            job,
            attempts.map((a) => a.at),
            limit,
          )),
      costUsd,
      costPartial: costUsd !== null && attempts.some(isPartialAttempt),
    }
  }
}

/** When a job arrived, when its newest run began and when that run ended, as ISO times; null where not recorded. */
export type Course = {
  arrivedAt: string | null
  startedAt: string | null
  endedAt: string | null
}

export function courseOf(facts: ReviewRunFacts, jobId: number | undefined): Course {
  const iso = (at: number | null): string | null =>
    at === null ? null : new Date(at).toISOString()
  const job = facts.jobs.find((j) => j.id === jobId)
  if (job === undefined) return { arrivedAt: null, startedAt: null, endedAt: null }
  if (job.state === 'queued' || job.state === 'backlog') {
    return { arrivedAt: iso(waitingSince(job)), startedAt: null, endedAt: null }
  }
  const running = job.state === 'reviewing'
  const start = running ? job.updatedAt : newestUpTo(job.starts, Number.POSITIVE_INFINITY)
  if (start === null) return { arrivedAt: iso(job.createdAt), startedAt: null, endedAt: null }
  const ends = facts.usage.filter((row) => row.jobId === job.id && row.at >= start)
  return {
    arrivedAt: iso(requestedFor(job, start)),
    startedAt: iso(start),
    endedAt: running
      ? null
      : iso(
          newestUpTo(
            ends.map((r) => r.at),
            Number.POSITIVE_INFINITY,
          ),
        ),
  }
}
