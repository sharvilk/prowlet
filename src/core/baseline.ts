// Whether a request counts as "already there at the first start" (the backlog) or as new. Decided
// from times, not from whether a full listing ever finished, so a failing or cut-off first search
// cannot turn every later request into backlog.
//
//   previously backlog ─────────────────────────────► backlog   (stays: it waits for `prowlet review`)
//   listed by the first-start search ───────────────► backlog   (it was open at the first start; a later
//                                                                notification, a push for example, does not
//                                                                make that request new) ... unless the first
//                                                                search only succeeded after the first start
//                                                                and GitHub dated the request after it
//   GitHub dated the request (a review_requested
//     notification's updated_at) ────────────────────► backlog iff it is before the first start
//   the first search was complete for this repository
//     and did not list it ────────────────────────────► new
//   otherwise: the pull request's creation time ────► backlog iff it is before the first start

export type BaselineEvidence = {
  /** The pull request's earlier accepted decision was backlog. */
  previouslyBaseline: boolean
  /** Listed by the first-start search. */
  listed: boolean
  /** ISO time GitHub gave for the review request, or null. */
  requestAt: string | null
  /** The pull request's `created_at` (ISO). */
  pullCreatedAt: string
  firstStartAt: number
  /** The first search succeeded later than the first pass: what it listed may have been requested in between. */
  listingDelayed: boolean
  /** The first search was complete and covered this repository's allow-list entry. */
  listingCoversRepo: boolean
}

export function isBaseline(e: BaselineEvidence): boolean {
  if (e.previouslyBaseline) return true
  const dated = e.requestAt === null ? null : Date.parse(e.requestAt)
  // A delayed first search lists whatever is open when it finally succeeds, including a request
  // GitHub dated after the first start: that one is new.
  if (e.listed && !(e.listingDelayed && dated !== null && dated >= e.firstStartAt)) return true
  if (dated !== null) return dated < e.firstStartAt
  if (e.listingCoversRepo) return false
  return Date.parse(e.pullCreatedAt) < e.firstStartAt
}
