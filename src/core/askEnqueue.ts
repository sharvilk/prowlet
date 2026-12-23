// The half of asking a question that stores it: `prowlet ask` and the window's ask action both come through here, so
// a question meets the same checks whichever door it came by. Nothing here waits for an answer or answers one: the
// service's worker (askWorker.ts) takes the `asked` row.
//
//   question ─► repository allowed? ─► a review record? ─► (the caller's own `ready` check) ─► clean ─► one row
//                                                              (not past `asks_per_day` of the local day) ┘

import { cleanQuestion } from './askRun.js'
import type { TurnAskedFrom } from './chatTurns.js'
import type { ProwletConfig } from './config.js'
import type { Clock } from './ports.js'
import type { WatchStore } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'
import { nextLocalTime, startOfLocalDay } from './zonedTime.js'

export const NOT_REVIEWED =
  'PRowlet has not reviewed this pull request yet, so there is nothing to answer from'

export type Enqueued =
  | { kind: 'asked'; id: number; askedAt: number }
  | { kind: 'not_allowed' }
  | { kind: 'not_reviewed' }
  /** The caller's `ready` check refused, with its own sentence. */
  | { kind: 'not_ready'; sentence: string }
  /** Nothing is left of the question once hidden characters are out. */
  | { kind: 'empty' }
  /** The pull request already has a question that is waiting or being answered. */
  | { kind: 'busy' }
  /** The local day already holds `asks_per_day` questions; `resetsAt` is when the next day starts. */
  | { kind: 'day_limit'; limit: number; resetsAt: number }

export async function enqueueAsk(
  deps: { config: ProwletConfig; store: WatchStore; clock: Clock },
  ref: { repo: string; number: number },
  question: string,
  askedFrom: TurnAskedFrom,
  /** Why nothing could answer now, or null. */
  ready?: () => Promise<string | null>,
): Promise<Enqueued> {
  const { config, store, clock } = deps
  if (!resolveRepo(config.watch, ref.repo).allowed) return { kind: 'not_allowed' }
  const record = store.getLatestReviewRecord(ref.repo, ref.number)
  if (record === null) return { kind: 'not_reviewed' }
  const sentence = (await ready?.()) ?? null
  if (sentence !== null) return { kind: 'not_ready', sentence }
  const text = cleanQuestion(question).trim()
  if (text === '') return { kind: 'empty' }
  const askedAt = clock.now()
  const turn = {
    repo: ref.repo,
    number: ref.number,
    headSha: record.headSha,
    question: text,
    askedFrom,
    askedAt,
  }
  const limit = config.limits.asksPerDay
  const zone = config.schedule.timeZone
  const id =
    limit === null
      ? store.enqueueTurn(turn)
      : store.enqueueTurnWithin(turn, { max: limit, since: startOfLocalDay(askedAt, zone) })
  if (id === 'day_full') {
    const resetsAt = nextLocalTime(askedAt, zone, { hour: 0, minute: 0 })
    return { kind: 'day_limit', limit: limit as number, resetsAt }
  }
  return id === null ? { kind: 'busy' } : { kind: 'asked', id, askedAt }
}
