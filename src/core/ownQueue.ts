// Where a pull request of the owner's own stands in the queue: behind every colleague's. Pure, and asked again from
// the queue and the day's count at every claim.

import { isOwnPull } from './publication-policy.js'
import { ownPullRequestsFor } from './watch-scope.js'
import type { WatchConfig } from './watch-scope.js'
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

/** What a review of one of the owner's own pull requests does with what it finds, as the settings stand. */
export type OwnMode = 'private' | 'post'

/** Whether a review of the owner's own pull request in a repository is posted. */
export const ownPostsOf =
  (config: WatchConfig) =>
  (repo: string): boolean =>
    ownPullRequestsFor(config, repo) === 'post'

/** Which pull requests the owner opened, as the usage and history lists mark them. */
export function ownPullsOf(
  store: Pick<WatchStore, 'listPullsBy'>,
  account: string,
): (repo: string | null, number: number | null) => boolean {
  const mine = new Set(store.listPullsBy(account))
  return (repo, number) => mine.has(`${repo}#${number}`)
}

/** For the owner's own pull request, whether a review of it is posted; undefined for anybody else's. */
export function ownModeOf(
  store: Pick<WatchStore, 'listPullJobs' | 'getState'>,
  config: WatchConfig,
  repo: string,
  number: number,
): OwnMode | undefined {
  if (!isOwnPullOf(store, repo, number)) return undefined
  return ownPostsOf(config)(repo) ? 'post' : 'private'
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
 * about to stand still comes after that one; heads still waiting come last, colleagues' first.
 */
export function turnOrder(
  ordered: readonly QueuedJob[],
  state: Pick<WatchState, 'login' | 'followUpReadyAt' | 'ownHeldSince'>,
  waits: ReadonlyMap<number, number>,
  now: number,
): QueuedJob[] {
  const { login, followUpReadyAt, ownHeldSince } = state
  const soon = colleagueDueSoon(ordered, login, waits, followUpReadyAt, now)
  const turn = (job: QueuedJob): number => {
    const own = givesWay(job, login)
    const readyAt = waits.get(job.id)
    if (readyAt === undefined) {
      if (!own) return 0
      return soon && now - (ownHeldSince[pullName(job)] ?? now) < OWN_HELD_MOST_MS ? 3 : 1
    }
    if (own) return 5
    return readyAt - now <= COLLEAGUE_SOON_MS ? 2 : 4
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
