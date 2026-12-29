// What a view says about one queued review, beyond its place in line.
//
//   one place       the owner's own gives way to every colleague's; nothing else is said
//   two or more     also why it cannot start beside the ones under review, the first that holds of
//                     its pull request is under review ─► a big one runs and it is big ─► it is the
//                     owner's own and one place stays free ─► every place is taken
//                   and "after your colleagues' ones" only while a colleague's is in the queue

import { givesWay, ownPlacesTaken, pullName } from './ownQueue.js'
import { isOwnPull } from './publication-policy.js'
import type { QueuedJob, WatchState } from './watch-types.js'

export type WaitsFor = 'places' | 'same_pull' | 'big' | 'own_place'

export type LineState = Pick<WatchState, 'login' | 'bigWait'> & {
  /** `reviews_at_once` of a running service; absent means 1. */
  places?: number
}

/** The stored record of a claim, read with care: a value of another shape says nothing. */
function waitsForBig(job: QueuedJob, jobs: readonly QueuedJob[], stored: unknown): boolean {
  const wait = stored as { behind?: unknown; ids?: unknown } | null
  if (wait === null || typeof wait !== 'object' || !Array.isArray(wait.ids)) return false
  return (
    wait.ids.includes(job.id) && jobs.some((j) => j.id === wait.behind && j.state === 'reviewing')
  )
}

/** `jobs` holds at least every queued and reviewing job. */
export function waitingFacts(
  job: QueuedJob,
  jobs: readonly QueuedJob[],
  state: LineState,
): { own: boolean; waits?: WaitsFor } {
  const { login, places = 1 } = state
  const mine = givesWay(job, login)
  if (places < 2) return { own: mine }
  const running = jobs.filter((j) => j.state === 'reviewing')
  let waits: WaitsFor | undefined
  if (running.some((j) => pullName(j) === pullName(job))) waits = 'same_pull'
  else if (waitsForBig(job, jobs, state.bigWait)) waits = 'big'
  else if (mine && ownPlacesTaken(jobs, login, places)) waits = 'own_place'
  else if (running.length >= places) waits = 'places'
  const colleague = jobs.some((j) => j.state === 'queued' && !isOwnPull(j.author, login))
  return {
    own: mine && waits !== 'own_place' && colleague,
    ...(waits === undefined ? {} : { waits }),
  }
}
