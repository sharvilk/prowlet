// A request for changes of PRowlet's own, after it is written: how it is proved to be PRowlet's, when it stands and when
// it is taken back, and what the head-move pass does with it. Nothing here writes a request: this is the half that
// tracks and clears one. The owner and PRowlet are one GitHub account, so a request by the owner's own hand looks
// exactly like PRowlet's; the ledger (`change_requests`) is the only thing that tells them apart, and nothing is ever
// dismissed that the ledger and the review itself do not both vouch for.
//
//   ledger row ──► proveOwnRequest(row, the reviews) ──► clearable | settle (nothing to write) | unsure (say so, keep it)
//   what the pull request and the stored findings say now ──► decideRequestStep ──► one step (table below)
//   clearRequest = read the reviews once, prove, dismiss with a fixed message, settle the row
//
//   row `writing`                      reconcile (read only): find its marked review, or give it up
//   another repository now             unprovable: say so, write nothing
//   PRowlet paused                     wait (a paused PRowlet writes nothing)
//   merged                             settle, no write
//   closed, not merged                 kept (it cannot merge); clear on a fix or your dismissal; after it has stayed
//                                      closed for the retention time, settle the row and leave the review on GitHub
//   told to stop (setting off, skip)   clear (stopped); settings unreadable: wait
//   the newest review lets go          clear (fixed; can_follow when a later review lists a problem as one that
//                                      can follow and none asks; owner_dismissed for your dismissals alone): see `mayTakeBack`
//   the head moved                     one re-review of the new head, after the quiet wait
//   otherwise                          keep

import { dismissalReach, fingerprintOf, keyOfKept } from './earlierFindings.js'
import { canFollow, holdsRequest } from './changeRequest.js'
import type { Candidate, RequestLevels } from './changeRequest.js'
import { SEVERITIES, isSecurityFinding } from './findings.js'
import { liveDismissals } from './findingDismissals.js'
import type { HeadMoveReview } from './headMoves.js'
import { asciiLower, readMarker } from './marker.js'
import type { PanelResult } from './panelResult.js'
import { listReviews, readLivePull } from './publishFacts.js'
import { standingChangeRequests } from './prStateReviews.js'
import { WRITTEN_UP_TO_BETA_25 } from './reviewLines.js'
import { REQUESTED_TITLE, titleLine } from './reviewText.js'
import type { WithdrawWriter, WriteFailureKind } from './review-writer-types.js'
import type {
  ChangeRequestSettled,
  GithubHttp,
  StoredChangeRequest,
  StoredDismissal,
  StoredReviewRecord,
  WatchStore,
} from './watch-ports.js'
import { withdrawRequest } from './withdraw.js'
import type { RequestWithdrawReason } from './withdraw.js'

/** A `writing` row nobody found a review for is given up after this long. */
export const REQUEST_GIVE_UP_MS = 24 * 60 * 60_000
/** A `writing` row whose pull request's reviews cannot be read whole (more than the pages read, or a page that fails) is given up after this long. */
export const REQUEST_UNREADABLE_GIVE_UP_MS = 72 * 60 * 60_000

/**
 * Whether a review body opens PRowlet's own request: its title as the first line, or the headline as versions up to
 * 0.1.0-beta.25 wrote it, after at most each line they could put before a headline, once and in either order: that the owner asked for the review again, and that it took back an earlier
 * request in the same breath. Anything else before it, a review the owner wrote by hand included, is not.
 */
export function isOwnRequestBody(body: string): boolean {
  const lines = body.replace(/^(?:[ \t]*\r?\n)+/, '').split(/\r?\n/)
  if (lines[0]?.trimEnd() === titleLine(REQUESTED_TITLE)) return true
  const before: string[] = [WRITTEN_UP_TO_BETA_25.askedAgain, WRITTEN_UP_TO_BETA_25.tookBack]
  let at = 0
  for (let step = 0; step < 2; step++) {
    const found = before.findIndex((line) => lines[at]?.trim() === line)
    if (found < 0) break
    before.splice(found, 1)
    at++
    while (lines[at]?.trim() === '') at++
  }
  return (lines[at] ?? '').trimStart().startsWith(WRITTEN_UP_TO_BETA_25.requestPrefix)
}

/** What the viewer's reviews say of one ledger row. */
export type RequestProof =
  | { kind: 'clearable'; reviewId: number }
  /** Nothing to write: the review is already dismissed, or the viewer's latest opinion is another review (the owner's own). */
  | { kind: 'settle'; why: 'already_dismissed' | 'superseded' }
  | {
      kind: 'unsure'
      reason:
        | 'no_review_id'
        | 'review_missing'
        | 'review_ambiguous'
        | 'author_not_viewer'
        | 'state_unexpected'
        | 'marker_mismatch'
        | 'not_a_request_body'
    }

/**
 * Proves that the ledger row is PRowlet's own request still standing, from the reviews as they are now. All of these
 * must hold before a dismissal is allowed: the row has a review id and exactly one review has it; the viewer wrote it;
 * it is still `CHANGES_REQUESTED`; its marker names the row's head and its body opens with the request's headline; and it
 * is still the viewer's latest opinion (a later review of the owner's, by hand, is theirs and is never touched).
 * Anything missing means `unsure`: nothing is written, the row stays and the owner is told.
 */
export function proveOwnRequest(
  row: Pick<StoredChangeRequest, 'reviewId' | 'headSha'>,
  reviews: readonly HeadMoveReview[],
  viewer: string,
): RequestProof {
  const id = row.reviewId
  if (id === null) return { kind: 'unsure', reason: 'no_review_id' }
  const matching = reviews.filter((review) => review.id === id)
  const [review] = matching
  if (review === undefined) return { kind: 'unsure', reason: 'review_missing' }
  if (matching.length > 1) return { kind: 'unsure', reason: 'review_ambiguous' }
  if (review.authorLogin === null || asciiLower(review.authorLogin) !== asciiLower(viewer)) {
    return { kind: 'unsure', reason: 'author_not_viewer' }
  }
  if (review.state === 'DISMISSED') return { kind: 'settle', why: 'already_dismissed' }
  if (review.state !== 'CHANGES_REQUESTED') return { kind: 'unsure', reason: 'state_unexpected' }
  const body = review.body ?? ''
  if (readMarker(body, review.authorLogin, viewer) !== row.headSha) {
    return { kind: 'unsure', reason: 'marker_mismatch' }
  }
  if (!isOwnRequestBody(body)) return { kind: 'unsure', reason: 'not_a_request_body' }
  const standing = standingChangeRequests(
    reviews.map((review) => ({ login: review.authorLogin, state: review.state, id: review.id })),
  )
  const latest = standing.some(
    (request) => request.reviewId === id && request.login === asciiLower(viewer),
  )
  if (!latest) return { kind: 'settle', why: 'superseded' }
  return { kind: 'clearable', reviewId: id }
}

/**
 * The viewer's request for changes of PRowlet's own on `head` that the ledger vouches for, from the reviews listed: its
 * id, or null when none is there or more than one cannot be told apart. `earlier` are the review ids of PRowlet's earlier
 * requests on the pull request (a request settled by the owner's own review stays listed as a request on the same head),
 * which are never the one looked for.
 */
export function findOwnRequestReview(
  reviews: readonly HeadMoveReview[],
  viewer: string,
  head: string,
  earlier: readonly number[] = [],
): number | null {
  const look = lookOwnRequestReview(reviews, viewer, head, earlier)
  return typeof look === 'number' ? look : null
}

/** `findOwnRequestReview`, telling "none" from "more than one": two marked requests on one head cannot be told apart, so neither is the one looked for. */
export function lookOwnRequestReview(
  reviews: readonly HeadMoveReview[],
  viewer: string,
  head: string,
  earlier: readonly number[] = [],
): number | 'none' | 'ambiguous' {
  const found = reviews.filter(
    (review) =>
      !earlier.includes(review.id) &&
      review.state === 'CHANGES_REQUESTED' &&
      review.authorLogin !== null &&
      asciiLower(review.authorLogin) === asciiLower(viewer) &&
      readMarker(review.body ?? '', review.authorLogin, viewer) === head &&
      isOwnRequestBody(review.body ?? ''),
  )
  if (found.length > 1) return 'ambiguous'
  return found[0]?.id ?? 'none'
}

/**
 * The viewer's request of PRowlet's own on `head` that a person has dismissed, though no ledger row has its id: what an
 * asked request that landed just before a crash leaves behind once somebody dismisses it. Its id, or null when none is
 * there. `earlier` are the review ids of PRowlet's earlier requests on the pull request, which are never the one looked for.
 */
export function findOwnDismissedRequest(
  reviews: readonly HeadMoveReview[],
  viewer: string,
  head: string,
  earlier: readonly number[] = [],
): number | null {
  const found = reviews.filter(
    (review) =>
      !earlier.includes(review.id) &&
      review.state === 'DISMISSED' &&
      review.authorLogin !== null &&
      asciiLower(review.authorLogin) === asciiLower(viewer) &&
      readMarker(review.body ?? '', review.authorLogin, viewer) === head &&
      isOwnRequestBody(review.body ?? ''),
  )
  return found.length === 1 ? (found[0]?.id ?? null) : null
}

/** What a look for a request of PRowlet's own that no ledger row knows of found. */
export type OrphanLook =
  | { kind: 'none' }
  /** One request, with the head its marker names. */
  | { kind: 'found'; reviewId: number; headSha: string }

/**
 * A request for changes of PRowlet's own that stands on the pull request although no ledger row has its id: the viewer's
 * latest opinion, still `CHANGES_REQUESTED`, carrying PRowlet's marker and opening with the request's headline. It is what
 * a request GitHub made after answering that it had not leaves behind. `known` are the review ids of every ledger row of
 * the pull request; `head`, when given, is the head its marker must name. The reviews must be a whole list.
 */
export function findOrphanRequest(
  reviews: readonly HeadMoveReview[],
  viewer: string,
  known: readonly number[],
  head?: string,
): OrphanLook {
  const standing = standingChangeRequests(
    reviews.map((review) => ({ login: review.authorLogin, state: review.state, id: review.id })),
  ).filter((request) => request.login === asciiLower(viewer))
  const found = reviews.filter((review) => {
    if (known.includes(review.id) || review.state !== 'CHANGES_REQUESTED') return false
    if (review.authorLogin === null || asciiLower(review.authorLogin) !== asciiLower(viewer)) {
      return false
    }
    if (!standing.some((request) => request.reviewId === review.id)) return false
    const marked = readMarker(review.body ?? '', review.authorLogin, viewer)
    if (marked === null || (head !== undefined && marked !== head)) return false
    return isOwnRequestBody(review.body ?? '')
  })
  // GitHub keeps one standing opinion per reviewer, so at most one review can be the viewer's latest
  const [one] = found
  if (one === undefined) return { kind: 'none' }
  return {
    kind: 'found',
    reviewId: one.id,
    headSha: readMarker(one.body ?? '', one.authorLogin, viewer) ?? '',
  }
}

/**
 * How the findings a request rests on stand: how many are still open, how many were settled by a cited fix, and, when
 * there are any, how many are still there but were answered "it can follow after the merge" (`later`) and how many the
 * owner's dismissal or a note set aside (`aside`), which says nothing about the commit.
 */
export type RequestStanding = { open: number; fixed: number; later?: number; aside?: number }

/** One finding key's state: answered fixed with a founded citation, set aside (dismissed by the owner or by a note), answered "it can follow", or still in force. */
type KeyState = 'fixed' | 'aside' | 'later' | 'open'

/** What the "it can follow" rule reads of one finding of a review. */
type Answerable = Pick<Candidate, 'mustFix'> & {
  id: string
  /** The finding it was linked to as one problem. */
  sameAs?: string | null | undefined
}

/**
 * Whether the answer "it can follow" lets a listed problem go: every finding of that key, and every finding linked to
 * one of them as the same problem, was answered so. One of them with no answer, or with "it must be fixed", keeps it.
 */
function answeredLater(found: readonly Answerable[], all: readonly Answerable[]): boolean {
  if (found.length === 0) return false
  const ids = new Set(found.map((finding) => finding.id))
  const to = new Set(found.flatMap((finding) => (finding.sameAs == null ? [] : [finding.sameAs])))
  const linked = all.filter(
    (finding) => to.has(finding.id) || (finding.sameAs != null && ids.has(finding.sameAs)),
  )
  return [...found, ...linked].every(canFollow)
}

/**
 * What one review shows that decides whether a standing request may be taken back. The publish step fills it from the
 * review it is writing up, the head-move pass from the newest stored record.
 */
export type TakeBackFacts = {
  /** How the findings the request rests on stand. */
  standing: RequestStanding
  /** Something the review found, old or new, holds a request (`holdsRequest`). */
  asking: boolean
  /** A later review's deeper reading did not finish, so it cannot say nothing new is there. */
  deepReadFailed: boolean
  /** The safety scan matched this commit, so the review's answers may have been steered. */
  scanHeld: boolean
}

/** The one rule for taking a request back on a review: everything it rests on is settled and nothing else asks. */
export function mayTakeBack(facts: TakeBackFacts): boolean {
  return facts.standing.open === 0 && !facts.asking && !facts.deepReadFailed && !facts.scanHeld
}

/**
 * Whether the branch a review was made against is the one the pull request is to merge into now. A review of the diff
 * against another branch takes nothing back, and a branch that is not known is another one.
 */
export const sameBase = (read: string | undefined, now: string | undefined): boolean =>
  read !== undefined && read !== '' && read === now

/** Whether the owner's live dismissal, or a note the owner still has, sets this stored finding aside. */
function setAside(
  finding: StoredReviewRecord['findings'][number],
  dismissal: StoredDismissal | undefined,
  noteIds: ReadonlySet<string> | null,
): boolean {
  if (finding.noteAside !== undefined && noteIds?.has(finding.noteAside) === true) return true
  const severity = SEVERITIES.find((word) => word === finding.severity)
  return (
    dismissal !== undefined &&
    severity !== undefined &&
    dismissalReach(dismissal, {
      severity,
      security: isSecurityFinding(finding.category, finding.lens),
    }) === 'covers'
  )
}

/** Whether any finding of a stored review keeps a request standing under these levels and has not been set aside. */
export function asksInRecord(
  record: Pick<StoredReviewRecord, 'findings'>,
  dismissals: readonly StoredDismissal[],
  noteIds: ReadonlySet<string> | null,
  levels: RequestLevels,
): boolean {
  const live = liveDismissals(dismissals)
  return record.findings.some(
    (finding) =>
      holdsRequest(finding, levels) && !setAside(finding, live.get(keyOfKept(finding)), noteIds),
  )
}

/** Whether a stored review's deeper reading was started and did not finish. */
export function deepReadFailed(record: Partial<Pick<StoredReviewRecord, 'lenses'>>): boolean {
  return (record.lenses ?? []).some((lens) => lens.lens === 'deep-trace' && !lens.ran)
}

function standingOf(keys: readonly string[], stateOf: (key: string) => KeyState): RequestStanding {
  const standing = { open: 0, fixed: 0 }
  let later = 0
  let aside = 0
  for (const key of keys) {
    const state = stateOf(key)
    if (state === 'open') standing.open++
    else if (state === 'fixed') standing.fixed++
    else if (state === 'later') later++
    else aside++
  }
  return {
    ...standing,
    ...(later === 0 ? {} : { later }),
    ...(aside === 0 ? {} : { aside }),
  }
}

/**
 * How the findings the request rests on stand in the newest stored review of the pull request, or null when it cannot
 * say. A request is never taken back on a guess, so a finding counts as settled only on positive evidence:
 * - the owner's dismissal covers it now (a live dismissal that still reaches the finding at its severity; a record's own
 *   mark of "dismissed" counts for nothing once the dismissal is undone), or a note the owner still has, and that a review
 *   is given, set it aside (`noteIds`; a mark of a note that is gone, or when the notes could not be read, counts for nothing);
 * - it is gone from a record of a LATER review at the head the pull request is at, whose follow-up check ran and whose own
 *   answers (`coverage.answeredFixed`) name it as fixed with a founded citation. A finding that merely stops appearing
 *   (a review that never asked about it, a record that lost it) is not settled: the request stays and the owner can
 *   dismiss it.
 * A finding a LATER review still lists is let go too when its answer to "must this be fixed before merging?" is "it can
 * follow" (the answer "it must" is only replaced after something the finding is about has changed). The request's own
 * record lets nothing go that way: nothing was looked at since.
 * Everything else leaves it open: still in the record (confirmed, unverified, a question, refuted, below the level),
 * a record whose follow-up did not run, the request's own record (nothing was checked since), a finding that is gone while a
 * dismissal stands but the record was not checked (a review that still reached it would have kept it, set aside). A request
 * that rests on no findings cannot be shown settled, and a record that cannot say (unreadable, a review that stopped, one
 * handed to the owner unread or on a notice that it needs them) is no evidence.
 */
export function requestStandingFromRecord(
  row: Pick<StoredChangeRequest, 'jobId' | 'findingKeys'> &
    Partial<Pick<StoredChangeRequest, 'fixedKeys'>>,
  record: Pick<StoredReviewRecord, 'jobId' | 'findings' | 'gate'> &
    Partial<Pick<StoredReviewRecord, 'lenses' | 'findingsUnreadable' | 'coverage'>>,
  dismissals: readonly StoredDismissal[],
  noteIds: ReadonlySet<string> | null = null,
): RequestStanding | null {
  if (row.findingKeys.length === 0) return null
  if (record.findingsUnreadable === true || record.gate === 'STOP') return null
  if (record.coverage?.handedOver === true) return null
  const later = record.jobId > row.jobId
  const checked =
    later && (record.lenses ?? []).some((lens) => lens.lens === 'followup' && lens.ran)
  const live = liveDismissals(dismissals)
  const answeredFixed = new Set(record.coverage?.answeredFixed ?? [])
  const present = new Map<string, StoredReviewRecord['findings']>()
  for (const finding of record.findings) {
    const key = keyOfKept(finding)
    present.set(key, [...(present.get(key) ?? []), finding])
  }
  return standingOf(row.findingKeys, (key) => {
    const dismissal = live.get(key)
    const found = present.get(key)
    if (found === undefined) {
      return checked && (answeredFixed.has(key) || row.fixedKeys?.includes(key) === true)
        ? 'fixed'
        : 'open'
    }
    if (found.every((finding) => setAside(finding, dismissal, noteIds))) return 'aside'
    return later && answeredLater(found, record.findings) ? 'later' : 'open'
  })
}

/**
 * How the findings the request rests on stand in the review that is being published: `fixed` for an earlier finding the
 * follow-up check answered fixed with a founded citation, `aside` for one the owner's dismissal or a note set aside,
 * `later` for one still there and answered "it can follow", open for everything else (still there with no such answer,
 * not asked about, not mentioned). No keys is never settled.
 */
export function requestStandingFromPanel(
  row: Pick<StoredChangeRequest, 'findingKeys'> & Partial<Pick<StoredChangeRequest, 'fixedKeys'>>,
  panel: Pick<PanelResult, 'earlier' | 'dismissed' | 'noteAside'> &
    Partial<Pick<PanelResult, 'blocking' | 'dropped' | 'nits'>>,
): RequestStanding | null {
  if (row.findingKeys.length === 0) return null
  const fixed = new Set(fixedKeysAfter(row, panel))
  const aside = new Set(
    [...(panel.dismissed ?? []), ...(panel.noteAside ?? [])].map(({ finding }) =>
      fingerprintOf(finding.path, finding.category, finding.title),
    ),
  )
  const all = [panel.blocking, panel.dropped, panel.nits]
    .flatMap((list) => list ?? [])
    .map((finding) => ({
      id: finding.id,
      sameAs: finding.sameAs ?? finding.examiner?.sameAs,
      mustFix: finding.mustFix,
      key: fingerprintOf(finding.path, finding.category, finding.title),
    }))
  return standingOf(row.findingKeys, (key) => {
    if (fixed.has(key)) return 'fixed'
    if (aside.has(key)) return 'aside'
    const found = all.filter((finding) => finding.key === key)
    return answeredLater(found, all) ? 'later' : 'open'
  })
}

/**
 * Which of the findings a request rests on are fixed once this review is in: the ones it answered fixed with a cited fix,
 * and the ones an earlier review did, unless this review shows the finding again (one it answered fixed and raised
 * again under the same title is not fixed either). A review is asked only about what the
 * one before still listed, so without the earlier answers a problem fixed in one push would read as open after the next.
 */
export function fixedKeysAfter(
  row: Pick<StoredChangeRequest, 'findingKeys'> & Partial<Pick<StoredChangeRequest, 'fixedKeys'>>,
  panel: Pick<PanelResult, 'earlier'> & Partial<Pick<PanelResult, 'blocking' | 'dropped' | 'nits'>>,
): string[] {
  const entries = panel.earlier?.entries ?? []
  const keysOf = (entry: (typeof entries)[number]): string[] => [
    entry.key,
    ...(entry.alsoKeys ?? []),
  ]
  const answered = new Set(entries.filter((entry) => entry.status === 'fixed').flatMap(keysOf))
  const found = [panel.blocking, panel.dropped, panel.nits].flatMap((list) => list ?? [])
  const keyOf = (finding: (typeof found)[number]): string =>
    fingerprintOf(finding.path, finding.category, finding.title)
  const shown = new Set([
    ...entries.filter((entry) => entry.status !== 'fixed').flatMap(keysOf),
    ...found.map(keyOf),
  ])
  // raised again by this very review and not refuted: it is judged as the finding it is, never as fixed
  const again = new Set(found.filter((finding) => finding.verdict !== 'refuted').map(keyOf))
  return row.findingKeys.filter(
    (key) =>
      (answered.has(key) && !again.has(key)) ||
      (row.fixedKeys?.includes(key) === true && !shown.has(key)),
  )
}

/** Why PRowlet takes a request back. */
export type ClearWhy = 'fixed' | 'owner_dismissed' | 'can_follow' | 'stopped'

/**
 * Why a review takes the request back, from how its findings stand once nothing holds it. `fixed` says that the commit
 * no longer has the problems, so it takes every one of them being fixed; `can_follow` is true of any mix.
 */
export function takeBackWhy(standing: RequestStanding): Exclude<ClearWhy, 'stopped'> {
  if (standing.later !== undefined) return 'can_follow'
  if (standing.aside === undefined) return 'fixed'
  return standing.fixed > 0 ? 'can_follow' : 'owner_dismissed'
}

const REASON_OF: Readonly<Record<ClearWhy, RequestWithdrawReason>> = {
  fixed: 'request_fixed',
  owner_dismissed: 'request_owner_dismissed',
  can_follow: 'request_can_follow',
  stopped: 'request_stopped',
}

/** The fixed words of the history line for a request taken back. */
export const CLEARED_LINES: Readonly<Record<ClearWhy, string>> = {
  fixed:
    'PRowlet took back its request for changes: the new commit no longer has the problems it rested on',
  owner_dismissed:
    'PRowlet took back its request for changes: you dismissed the findings it rested on',
  can_follow:
    'PRowlet took back its request for changes: none of the problems it rested on is a reason to ask for changes now',
  stopped:
    'PRowlet took back its request for changes: it was told to stop requesting changes on this pull request',
}

/** What the pass knows of the pull request, the settings and the stored findings when it decides one row's step. */
export type RequestStepFacts = {
  row: Pick<StoredChangeRequest, 'state' | 'headSha' | 'repositoryId'>
  paused: boolean
  pull: {
    state: 'open' | 'closed' | 'merged'
    headSha: string
    draft: boolean
    repositoryId: string
  }
  /** `unreadable` when the configuration could not be read; otherwise whether PRowlet was told to stop requesting changes here. */
  settings: 'unreadable' | { stop: boolean }
  /**
   * What the newest review record of the pull request shows, or `none` when it shows nothing that can be relied on (no
   * record, an unreadable one, a record of another commit). `own`: the owner set every problem of the request aside;
   * `later`: its problems are settled, but not each of them by a fix (`takeBackWhy`).
   */
  evidence: 'none' | { requesting: boolean; own: boolean; later?: true }
  /** The pull request's head has been its head for the quiet wait. */
  headSettled: boolean
  /** The pull request has stayed closed, not merged, for the retention time. */
  closedTooLong?: boolean
}

export type RequestStep =
  | { kind: 'reconcile' }
  | { kind: 'unprovable' }
  | { kind: 'wait'; reason: 'paused' | 'settings_unreadable' | 'draft' | 'quiet' }
  /** `closed`: it stayed closed for the retention time; nothing is written, so the review stays on GitHub. */
  | { kind: 'settle'; why: 'merged' | 'closed' }
  /** `reReviewAfter`: the head also moved, so the new head's one re-review is queued once the request is gone. */
  | { kind: 'clear'; why: ClearWhy; reReviewAfter: boolean }
  | { kind: 're_review' }
  | { kind: 'keep' }

const clearWhy = (evidence: { own: boolean; later?: true }): ClearWhy =>
  evidence.later === true ? 'can_follow' : evidence.own ? 'owner_dismissed' : 'fixed'

/** One row's step: the first condition that matches decides. Pure. */
export function decideRequestStep(f: RequestStepFacts): RequestStep {
  if (f.row.state === 'writing') return { kind: 'reconcile' }
  if (f.pull.repositoryId !== f.row.repositoryId) return { kind: 'unprovable' }
  if (f.paused) return { kind: 'wait', reason: 'paused' }
  if (f.pull.state === 'merged') return { kind: 'settle', why: 'merged' }
  if (f.pull.state === 'closed') {
    // a closed pull request cannot merge, so closing it takes nothing back
    if (f.evidence !== 'none' && !f.evidence.requesting) {
      return { kind: 'clear', why: clearWhy(f.evidence), reReviewAfter: false }
    }
    return f.closedTooLong === true ? { kind: 'settle', why: 'closed' } : { kind: 'keep' }
  }
  if (f.settings === 'unreadable') return { kind: 'wait', reason: 'settings_unreadable' }
  const moved = asciiLower(f.pull.headSha) !== asciiLower(f.row.headSha)
  const reReviewAfter = moved && !f.pull.draft && f.headSettled
  if (f.settings.stop) return { kind: 'clear', why: 'stopped', reReviewAfter: false }
  if (f.evidence !== 'none' && !f.evidence.requesting) {
    // the owner's word on the request's own review, with a pushed head nobody has looked at: let the head settle first,
    // so the request goes and the new head's one review is queued in the same step
    if (f.evidence.own && moved && !f.pull.draft && !f.headSettled) {
      return { kind: 'wait', reason: 'quiet' }
    }
    return { kind: 'clear', why: clearWhy(f.evidence), reReviewAfter }
  }
  if (!moved) return { kind: 'keep' }
  if (f.pull.draft) return { kind: 'wait', reason: 'draft' }
  if (!f.headSettled) return { kind: 'wait', reason: 'quiet' }
  return { kind: 're_review' }
}

/** Whether a `writing` row whose review nobody found is given up: its head moved, the pull request closed, or it is old. */
export function givesUp(f: {
  now: number
  loggedAt: number
  headMoved: boolean
  closed: boolean
}): boolean {
  return f.headMoved || f.closed || f.now - f.loggedAt >= REQUEST_GIVE_UP_MS
}

/** What `clearRequest` reads and writes. */
export type ClearEnv = {
  http: GithubHttp
  /** The writer, built only when a dismissal is about to be sent; it throws once a stop was asked for. */
  writer: () => WithdrawWriter
  store: Pick<WatchStore, 'settleChangeRequest' | 'refuseChangeRequest' | 'markOwnDismissal'>
  now: number
  /** The signed-in account: the owner's, which PRowlet writes as. */
  viewer: string
  /** Whether PRowlet is paused right now; read again right before the dismissal. It throws when the database cannot be read, which counts as paused. */
  pausedNow: () => boolean
}

/** Writes a failed dismissal as a refusal (the review will not go: say so, and block new requests) or as a fault that will pass. */
const REFUSALS: ReadonlySet<WriteFailureKind | 'not_dismissed'> = new Set([
  'forbidden',
  'rejected',
  'not_found',
  'bad_request',
  'not_dismissed',
])

export type ClearResult =
  /** The request was dismissed and the row settled. */
  | { kind: 'cleared' }
  /** Nothing was written: the row was settled because the review is already dismissed or the owner's own review came after it. */
  | { kind: 'settled'; why: 'already_dismissed' | 'superseded' }
  /** The reviews could not be read; nothing was done. */
  | { kind: 'unreadable' }
  /** PRowlet was paused at the last look (or the pause could not be read): nothing was written. */
  | { kind: 'paused' }
  /** The review is not provably PRowlet's own request: nothing was written. */
  | { kind: 'unsure'; reason: Extract<RequestProof, { kind: 'unsure' }>['reason'] }
  /** The head is not the one this was decided on, or could not be read again right before the write: nothing was written. */
  | { kind: 'moved' }
  /** The dismissal failed. `refused`: GitHub answered and refused it (the row is stuck); otherwise a fault that passes. */
  | { kind: 'failed'; failure: WriteFailureKind | 'not_dismissed'; refused: boolean }

/**
 * Takes a request back: the viewer's reviews are read once and the row is proved against them; only a proven request is
 * dismissed, with the fixed message for `why`, and then the row is settled. A row with no id, or whose review is not
 * provably the request, writes nothing. The pull request is read again right before the dismissal: a head other than
 * `decidedOn`, the one the caller judged, means commits nobody has looked at, and nothing is written.
 */
export async function clearRequest(
  env: ClearEnv,
  row: StoredChangeRequest,
  why: ClearWhy,
  decidedOn: string,
): Promise<ClearResult> {
  const reviews = await listReviews(env.http, row.repo, row.number)
  if (reviews === null) return { kind: 'unreadable' }
  const proof = proveOwnRequest(row, reviews, env.viewer)
  if (proof.kind === 'unsure') return { kind: 'unsure', reason: proof.reason }
  if (proof.kind === 'settle') {
    env.store.settleChangeRequest(row.jobId, proof.why, env.now)
    return { kind: 'settled', why: proof.why }
  }
  let writer: WithdrawWriter
  try {
    writer = env.writer()
  } catch {
    return { kind: 'failed', failure: 'refused_after_stop', refused: false }
  }
  let head: string | undefined
  try {
    head = (await readLivePull(env.http, row.repo, row.number))?.headSha
  } catch {
    head = undefined
  }
  if (head === undefined || asciiLower(head) !== asciiLower(decidedOn)) return { kind: 'moved' }
  // the last thing before the write: a pause set while the reviews were read still stops the dismissal
  try {
    if (env.pausedNow()) return { kind: 'paused' }
  } catch {
    return { kind: 'paused' }
  }
  // a dismissed review that follows is PRowlet's own doing, not the owner's, whatever happens to this call
  try {
    env.store.markOwnDismissal(row.jobId)
  } catch {
    return { kind: 'failed', failure: 'internal', refused: false }
  }
  const done = await withdrawRequest(writer, {
    repo: row.repo,
    number: row.number,
    reviewId: proof.reviewId,
    why: REASON_OF[why],
  })
  if (!done.ok) {
    const refused = REFUSALS.has(done.kind)
    if (refused) {
      // GitHub refuses the second of two dismissals of one review: look once more before calling it a refusal
      const again = await listReviews(env.http, row.repo, row.number)
      if (again !== null) {
        const proof = proveOwnRequest(row, again, env.viewer)
        if (proof.kind === 'settle' && proof.why === 'already_dismissed') {
          env.store.settleChangeRequest(row.jobId, proof.why, env.now)
          return { kind: 'settled', why: proof.why }
        }
      }
      env.store.refuseChangeRequest(row.jobId, env.now)
    }
    return { kind: 'failed', failure: done.kind, refused }
  }
  env.store.settleChangeRequest(row.jobId, why satisfies ChangeRequestSettled, env.now)
  return { kind: 'cleared' }
}

/** What `settleIfGone` found. */
export type GoneResult =
  /** The request is no longer on the pull request: dismissed there, or replaced by a later review of the owner's own. The row is settled. */
  | { kind: 'settled'; why: 'already_dismissed' | 'superseded' }
  /** The row is still PRowlet's request, or cannot be proved either way: nothing changed. */
  | { kind: 'standing' }
  /** The reviews could not be read: nothing changed. */
  | { kind: 'unreadable' }

/**
 * Settles a standing row whose request is gone from GitHub: dismissed there by hand, or replaced by a later review of the
 * owner's own. One read, no write on GitHub. A reviews list that cannot be read, a review that does not prove (missing,
 * changed, not the viewer's) and a row that is not standing settle nothing.
 */
export async function settleIfGone(
  env: Pick<ClearEnv, 'http' | 'viewer' | 'now'> & {
    store: Pick<WatchStore, 'settleChangeRequest'>
  },
  row: Pick<StoredChangeRequest, 'jobId' | 'repo' | 'number' | 'state' | 'reviewId' | 'headSha'>,
): Promise<GoneResult> {
  if (row.state !== 'standing') return { kind: 'standing' }
  const reviews = await listReviews(env.http, row.repo, row.number)
  if (reviews === null) return { kind: 'unreadable' }
  const proof = proveOwnRequest(row, reviews, env.viewer)
  if (proof.kind !== 'settle') return { kind: 'standing' }
  if (!env.store.settleChangeRequest(row.jobId, proof.why, env.now)) return { kind: 'standing' }
  return { kind: 'settled', why: proof.why }
}

/** The wait before the first new try at a dismissal GitHub refused; it then grows with the time since the first refusal. */
export const REFUSED_RETRY_FIRST_MS = 10 * 60_000
/** The longest wait between tries at a refused dismissal: once a day. */
export const REFUSED_RETRY_LAST_MS = 24 * 60 * 60_000

/**
 * When a dismissal GitHub refused is tried again: the wait equals the time since it was first refused (so the tries are
 * ten minutes, then about as far apart as the refusal is old), never shorter than ten minutes and never longer than a day.
 */
export function nextRefusedCheck(firstRefusedAt: number, now: number): number {
  const waited = Math.max(0, now - firstRefusedAt)
  return now + Math.min(REFUSED_RETRY_LAST_MS, Math.max(REFUSED_RETRY_FIRST_MS, waited))
}

/** The fixed sentences the owner is told; nothing from GitHub or the pull request is in them. */
export const REQUEST_NOTICES = {
  failed:
    'PRowlet could not take back its request for changes on this pull request, so check it yourself; it tries again at the next pass.',
  refused:
    'PRowlet could not take back its request for changes on this pull request, so check it yourself; it tries again less and less often, down to once a day. GitHub refused the dismissal; your account may not be allowed to dismiss reviews on this branch. PRowlet requests no more changes in this repository until this one is gone.',
  unsure:
    'PRowlet cannot confirm its earlier request for changes on this pull request, so it needs your own look.',
  adopted:
    "PRowlet's request for changes did land on GitHub after all; it is now tracked and will be taken back like any other.",
  unreadable:
    'PRowlet could not read all the reviews on this pull request to find the request for changes it tried to write, so check the pull request yourself. If one landed, it stands as a request of yours, holds every approval here and PRowlet will not take it back: dismiss it yourself.',
  lost: 'PRowlet could not find the request for changes it tried to write on this pull request. If one landed late, it stands as a request of yours, holds every approval here and PRowlet will not take it back: dismiss it yourself.',
  unprovable:
    'This pull request is no longer in the repository PRowlet requested changes in, so it needs your own look.',
  stayed_closed:
    'PRowlet stopped watching its request for changes: the pull request stayed closed. The request is still on it, so dismiss it yourself if the pull request is opened again.',
} as const

/** The pull requests' standing requests as `owner/repo#12, ...`: at most ten, then `and N more`. */
export function standingList(
  rows: readonly Pick<StoredChangeRequest, 'repo' | 'number'>[],
): string {
  const shown = rows.slice(0, 10).map((r) => `${r.repo}#${r.number}`)
  const more = rows.length - shown.length
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ')
}

/** The sentence `pause` and `status` print for the standing requests; empty when none stands. */
export function standingSentence(
  rows: readonly Pick<StoredChangeRequest, 'repo' | 'number'>[],
  paused: boolean,
): string {
  if (rows.length === 0) return ''
  const n = rows.length
  const what = `${n} ${n === 1 ? 'request' : 'requests'} for changes of yours`
  return paused
    ? `${what} still ${n === 1 ? 'stands' : 'stand'} and ${n === 1 ? 'is' : 'are'} not taken back while PRowlet is paused: ${standingList(rows)}`
    : `standing requests for changes: ${standingList(rows)}`
}
