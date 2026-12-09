// Has the owner touched what a notification was about? The answer comes from what GitHub shows now,
// read through the read-only port, never from what PRowlet did:
//
//   the pending review with the stored id is no longer pending   (submitted, or deleted: a 404)
//   the pull request's head is not the head the notification was about
//   the pull request is closed or merged
//
// A notification about PRowlet itself (a condition) is touched when the condition has cleared, which
// the state database says, so no request is made. Anything that cannot be read, or reads in a shape
// nobody expected, is `unknown`: the item stays untouched for now and is looked at again later.

import { readBreaker } from './breaker.js'
import {
  ACCOUNT_MISMATCH_EPISODE,
  ACCOUNT_UNAVAILABLE_EPISODE,
  ADMIN_EPISODE,
} from './notifications.js'
import type { WaitingNotification } from './notifications.js'
import type { GithubHttp } from './watch-ports.js'
import type { WatchState } from './watch-types.js'

export type TouchReading = 'touched' | 'untouched' | 'unknown'

const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * Whether the condition a notification is about still stands, from the state database alone. A
 * notification about a pull request has no condition and is never "standing".
 */
export function conditionStands(
  item: Pick<WaitingNotification, 'condition' | 'episode'>,
  state: WatchState,
): boolean {
  const key = conditionKey(item)
  if (key === 'breaker') return readBreaker(state.breaker).raised
  // Two notices share the usage-limit condition: an administrator's switch-off (cleared by a review
  // that works) and PRowlet's own pause (cleared by `prowlet resume`).
  if (key === 'usage_limit:admin') return state.adminPause !== null
  if (key === 'usage_limit') return state.paused && state.pausedFor === 'usage-limit'
  // GitHub answered as another account than the pinned one: it stands until a pass works again.
  if (key === 'account_mismatch') return state.lastFailure?.kind === 'account_mismatch'
  // The pinned account's token could not be had: it stands until a pass works again.
  if (key === 'account_unavailable') return state.lastFailure?.kind === 'account_unavailable'
  return false
}

/**
 * Which standing thing a notice about PRowlet itself is about: `breaker`, `usage_limit` (PRowlet's own pause),
 * `usage_limit:admin` (an administrator's switch-off), `account_mismatch` (GitHub answered as another account than
 * the pinned one) or `account_unavailable` (no token for the pinned account); null for a notice about a pull request.
 */
export function conditionKey(
  item: Pick<WaitingNotification, 'condition' | 'episode'>,
):
  | 'breaker'
  | 'usage_limit'
  | 'usage_limit:admin'
  | 'account_mismatch'
  | 'account_unavailable'
  | null {
  if (item.condition === 'breaker') return 'breaker'
  if (item.condition === 'usage_limit') {
    return item.episode?.startsWith(`usage_limit:${ADMIN_EPISODE}`) === true
      ? 'usage_limit:admin'
      : 'usage_limit'
  }
  // The account notice has no condition column of its own (no migration): its episode names it.
  if (item.episode?.startsWith(ACCOUNT_MISMATCH_EPISODE) === true) return 'account_mismatch'
  if (item.episode?.startsWith(ACCOUNT_UNAVAILABLE_EPISODE) === true) return 'account_unavailable'
  return null
}

export async function readTouch(
  http: GithubHttp,
  item: WaitingNotification,
  state: WatchState,
  now: number,
  signal?: AbortSignal,
): Promise<TouchReading> {
  if (conditionKey(item) !== null) return conditionStands(item, state) ? 'untouched' : 'touched'
  if (item.repo === null || item.number === null || !REPO.test(item.repo)) return 'unknown'
  try {
    const options = signal === undefined ? {} : { signal }
    const pull = await http.get(`/repos/${item.repo}/pulls/${item.number}`, options)
    if (pull.status !== 200 || !isObject(pull.body)) return 'unknown'
    const head = isObject(pull.body['head']) ? pull.body['head']['sha'] : undefined
    if (pull.body['state'] === 'closed' || pull.body['merged'] === true) return 'touched'
    if (pull.body['state'] !== 'open' || typeof head !== 'string') return 'unknown'
    if (item.headSha !== null && head !== item.headSha) return 'touched'
    if (item.reviewId === null) return 'untouched'
    const review = await http.get(
      `/repos/${item.repo}/pulls/${item.number}/reviews/${item.reviewId}`,
      options,
    )
    // GitHub shows a pending review only to its author, so a 404 means "deleted" only while this
    // read signs in as the account that wrote the review. The read uses the app's one token source
    // (`app.tokens()`, the owner's `gh` login). The review writer (`app.writer()`) is built from that
    // same source.
    if (review.status === 404) return 'touched'
    if (review.status !== 200 || !isObject(review.body)) return 'unknown'
    const reviewState = review.body['state']
    if (typeof reviewState !== 'string') return 'unknown'
    return reviewState === 'PENDING' ? 'untouched' : 'touched'
  } catch {
    return 'unknown'
  }
}
