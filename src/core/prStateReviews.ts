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

/**
 * The reviewers, lower-case, whose latest approving, changes-requesting or dismissed review is a request for
 * changes. Reviews are taken in id order (GitHub's own order, oldest first; the list order when any id is
 * missing), so the last opinion of a reviewer wins. An unnamed reviewer's request is cleared only by that same
 * review being dismissed.
 */
export function standingChangeRequests(reviews: readonly ReviewOpinion[]): string[] {
  const ordered = reviews.every((r) => typeof r.id === 'number')
    ? [...reviews].sort((a, b) => (a.id as number) - (b.id as number))
    : reviews
  const latest = new Map<string, string>()
  for (const { login, state, id } of ordered) {
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED') continue
    latest.set(login === null ? `${UNNAMED_REVIEWER}${id ?? ''}` : asciiLower(login), state)
  }
  return [...latest].filter(([, state]) => state === 'CHANGES_REQUESTED').map(([login]) => login)
}

/**
 * Whether one of the standing requests is another reviewer's: not the pull request's author, and not the
 * viewer (the owner's account, which is also the one PRowlet reviews as). An unnamed reviewer is another's.
 */
export function othersRequestChanges(
  requesters: readonly string[],
  excluded: { author: string | null; viewer: string | null },
): boolean {
  const skip = [excluded.author, excluded.viewer]
    .filter((l): l is string => l !== null && l !== '')
    .map(asciiLower)
  return requesters.some(
    (login) => login.startsWith(UNNAMED_REVIEWER) || !skip.includes(asciiLower(login)),
  )
}
