// Whose request for changes still stands on a pull request, from the review list the publisher's reader
// already gives. GitHub keeps one standing opinion per reviewer: their latest review that approves, requests
// changes or was dismissed. A plain comment review changes nothing, and a pending review is never anyone
// else's. Nothing here reads or sends anything.

import { asciiLower } from './marker.js'

/** The fields of a review this needs; `ReviewEntry` (publishFacts.ts) has them. */
export type ReviewOpinion = { login: string | null; state: string; id: number | null }

/**
 * The key prefix of a reviewer GitHub gave no name for (a deleted account); no real login contains a colon. Each
 * such review stands on its own, keyed by its id, since nothing says two of them are one person.
 */
export const UNNAMED_REVIEWER = 'unnamed:'

/** A standing request for changes: the reviewer (lower-case) and the id of the review that makes it, null when the list gave none. */
export type StandingRequest = { login: string; reviewId: number | null }

/**
 * The standing requests for changes: for each reviewer whose latest approving, changes-requesting or dismissed review
 * is a request for changes, who and which review. Reviews are taken in id order (GitHub's own order, oldest first; the
 * list order when any id is missing), so the last opinion of a reviewer wins. An unnamed reviewer's request is cleared
 * only by that same review being dismissed.
 */
export function standingChangeRequests(reviews: readonly ReviewOpinion[]): StandingRequest[] {
  const ordered = reviews.every((r) => typeof r.id === 'number')
    ? [...reviews].sort((a, b) => (a.id as number) - (b.id as number))
    : reviews
  const latest = new Map<string, { state: string; id: number | null }>()
  for (const { login, state, id } of ordered) {
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED') continue
    latest.set(login === null ? `${UNNAMED_REVIEWER}${id ?? ''}` : asciiLower(login), { state, id })
  }
  return [...latest]
    .filter(([, opinion]) => opinion.state === 'CHANGES_REQUESTED')
    .map(([login, opinion]) => ({ login, reviewId: opinion.id }))
}

/**
 * Whether one of the standing requests holds an approval back: any but the pull request's author's, and any but one of
 * PRowlet's own. The viewer is the owner's account, which PRowlet reviews as, so a request of that account is PRowlet's
 * only when its review id is one of `ownIds` (the ledger's); the owner's own request by hand holds. An unnamed
 * reviewer's request is another's.
 */
export function othersRequestChanges(
  requests: readonly StandingRequest[],
  excluded: { author: string | null; viewer: string | null; ownIds: readonly number[] },
): boolean {
  const lower = (l: string | null): string | null => (l === null || l === '' ? null : asciiLower(l))
  const author = lower(excluded.author)
  const viewer = lower(excluded.viewer)
  return requests.some(({ login, reviewId }) => {
    if (login.startsWith(UNNAMED_REVIEWER)) return true
    const who = asciiLower(login)
    if (who === author) return false
    if (who === viewer) return reviewId === null || !excluded.ownIds.includes(reviewId)
    return true
  })
}
