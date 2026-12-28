// Where a pull request of the owner's own stands in the queue: behind every colleague's. Pure, and asked again from
// the queue and the day's count at every claim.

import { isOwnPull } from './publication-policy.js'
import type { WatchStore } from './watch-ports.js'
import type { QueuedJob, WatchState } from './watch-types.js'

/** Whether a pull request PRowlet has a job for is the owner's own. */
export function isOwnPullOf(
  store: Pick<WatchStore, 'listPullJobs' | 'getState'>,
  repo: string,
  number: number,
): boolean {
  return isOwnPull(store.listPullJobs(repo, number, 1)[0]?.author, store.getState().login)
}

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
 * `ownHeldSince` without the pull requests that have no own review queued any more: claimed, dropped or superseded,
 * the time ends with the job, so that the next review of the pull request gives way for two hours of its own.
 */
export function stillHeld(
  since: Readonly<Record<string, number>>,
  queued: readonly QueuedJob[],
  login: string | null,
): Record<string, number> {
  const waiting = new Set(queued.filter((job) => givesWay(job, login)).map(pullName))
  return Object.fromEntries(Object.entries(since).filter(([name]) => waiting.has(name)))
}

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
 * The queued jobs in the order they get their turn, for a place in line and "next in line": `ordered` is the store's
 * claim order. Colleagues' ready ones, then the owner's own; an own one that is held back for a colleague whose head is
 * about to stand still comes after that one; heads still waiting come last, colleagues' first. Without an own job
 * queued the order is the store's: ready ones, then the waiting ones.
 */
export function turnOrder(
  ordered: readonly QueuedJob[],
  state: Pick<WatchState, 'login' | 'followUpReadyAt' | 'ownHeldSince'>,
  waits: ReadonlyMap<number, number>,
  now: number,
): QueuedJob[] {
  const { login, followUpReadyAt, ownHeldSince } = state
  const soon = colleagueDueSoon(ordered, login, waits, followUpReadyAt, now)
  const anyOwn = ordered.some((job) => job.state === 'queued' && givesWay(job, login))
  const turn = (job: QueuedJob): number => {
    const own = givesWay(job, login)
    const readyAt = waits.get(job.id)
    if (readyAt === undefined) {
      if (!own) return 0
      return soon && now - (ownHeldSince[pullName(job)] ?? now) < OWN_HELD_MOST_MS ? 3 : 1
    }
    if (own) return 5
    // waiting colleagues are told apart only to place an own one among them
    return anyOwn && readyAt - now <= COLLEAGUE_SOON_MS ? 2 : 4
  }
  return [...ordered].sort((a, b) => turn(a) - turn(b))
}

/**
 * Whether what is left of the day's limit is kept for colleagues' pull requests: its last quarter, rounded up. A limit
 * of one keeps nothing, so that the owner's own are not left out for ever.
 */
export function keptForColleagues(cap: number | null, started: number): boolean {
  return cap !== null && cap > 1 && started >= cap - Math.ceil(cap / 4)
}

/**
 * Whether as many of the owner's own are under review as may be: with two or more places they leave one free, so that a
 * colleague never waits for them. One asked for by hand is not held back by this, and counts among them. With one
 * place nothing is held back here.
 */
export function ownPlacesTaken(
  jobs: readonly QueuedJob[],
  login: string | null,
  places: number,
): boolean {
  if (places < 2) return false
  const own = jobs.filter((job) => job.state === 'reviewing' && isOwnPull(job.author, login))
  return own.length >= places - 1
}
