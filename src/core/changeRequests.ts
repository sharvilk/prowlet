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
//   closed, not merged                 clear (closed)
//   told to stop (setting off, skip)   clear (stopped); settings unreadable: wait
//   the newest review shows no problem clear (fixed, or owner_dismissed when it is the request's own review)
//   the head moved                     one re-review of the new head, after the quiet wait
//   otherwise                          keep

import { dismissalReach, keyOfKept } from './earlierFindings.js'
import { requests } from './changeRequest.js'
import type { RequestLevels } from './changeRequest.js'
import { SEVERITIES, isSecurityFinding } from './findings.js'
import { liveDismissals } from './findingDismissals.js'
import type { HeadMoveReview } from './headMoves.js'
import { asciiLower, readMarker } from './marker.js'
import { listReviews } from './publishFacts.js'
import { standingChangeRequests } from './prStateReviews.js'
import { AGAIN_LINE, REQUEST_HEADLINE_PREFIX } from './reviewLines.js'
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

/** Whether a review body opens PRowlet's own request: its headline, after at most the line for a review asked for again. */
export function isOwnRequestBody(body: string): boolean {
  const lines = body.replace(/^(?:[ \t]*\r?\n)+/, '').split(/\r?\n/)
  let at = 0
  if (lines[at]?.trim() === AGAIN_LINE) {
    at++
    while (lines[at]?.trim() === '') at++
  }
  return (lines[at] ?? '').trimStart().startsWith(REQUEST_HEADLINE_PREFIX)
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

/** The viewer's request for changes of PRowlet's own on `head` that the ledger vouches for, from the reviews listed: its id, or null when none is there. */
export function findOwnRequestReview(
  reviews: readonly HeadMoveReview[],
  viewer: string,
  head: string,
): number | null {
  const found = reviews.filter(
    (review) =>
      review.state === 'CHANGES_REQUESTED' &&
      review.authorLogin !== null &&
      asciiLower(review.authorLogin) === asciiLower(viewer) &&
      readMarker(review.body ?? '', review.authorLogin, viewer) === head &&
      isOwnRequestBody(review.body ?? ''),
  )
  return found.length === 1 ? (found[0]?.id ?? null) : null
}

/**
 * The ids of the findings of a stored review that still ask for changes under the levels, or null when the record cannot
 * say (its findings are unreadable, or the review stopped). Only findings that are in force count: kept, not dismissed by
 * the owner, not set aside by a note, not covered by a live dismissal now. A stored `confirmed` counts only in a record that
 * kept its verdicts. This is the evidence that clears a request: a record that cannot say clears nothing.
 */
export function requestingFromRecord(
  record: Pick<StoredReviewRecord, 'findings' | 'gate'> &
    Partial<Pick<StoredReviewRecord, 'coverage' | 'findingsUnreadable'>>,
  dismissals: readonly StoredDismissal[],
  levels: RequestLevels,
): string[] | null {
  if (record.findingsUnreadable === true || record.gate === 'STOP') return null
  const verdictsKept = record.coverage?.verdictsKept === true
  const live = liveDismissals(dismissals)
  const ids: string[] = []
  for (const finding of record.findings) {
    if (!finding.kept || finding.dismissed === true || finding.noteAside !== undefined) continue
    const dismissal = live.get(keyOfKept(finding))
    const severity = SEVERITIES.find((word) => word === finding.severity)
    if (
      dismissal !== undefined &&
      severity !== undefined &&
      dismissalReach(dismissal, {
        severity,
        security: isSecurityFinding(finding.category, finding.lens),
      }) === 'covers'
    ) {
      continue
    }
    if (requests({ ...finding, verdict: verdictsKept ? finding.verdict : 'unverified' }, levels)) {
      ids.push(finding.id)
    }
  }
  return ids
}

/** Why PRowlet takes a request back. */
export type ClearWhy = 'fixed' | 'owner_dismissed' | 'stopped' | 'closed'

const REASON_OF: Readonly<Record<ClearWhy, RequestWithdrawReason>> = {
  fixed: 'request_fixed',
  owner_dismissed: 'request_owner_dismissed',
  stopped: 'request_stopped',
  closed: 'request_closed',
}

/** The fixed words of the history line for a request taken back. */
export const CLEARED_LINES: Readonly<Record<ClearWhy, string>> = {
  fixed:
    'PRowlet took back its request for changes: the new commit no longer has the problems it listed',
  owner_dismissed:
    'PRowlet took back its request for changes: you dismissed the findings it rested on',
  stopped:
    'PRowlet took back its request for changes: it was told to stop requesting changes on this pull request',
  closed: 'PRowlet took back its request for changes: the pull request was closed without merging',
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
   * record, an unreadable one, a record of another commit). `own` is the record of the request's own review.
   */
  evidence: 'none' | { requesting: boolean; own: boolean }
  /** The pull request's head has been its head for the quiet wait. */
  headSettled: boolean
}

export type RequestStep =
  | { kind: 'reconcile' }
  | { kind: 'unprovable' }
  | { kind: 'wait'; reason: 'paused' | 'settings_unreadable' | 'draft' | 'quiet' }
  | { kind: 'settle'; why: 'merged' }
  /** `reReviewAfter`: the head also moved, so the new head's one re-review is queued once the request is gone. */
  | { kind: 'clear'; why: ClearWhy; reReviewAfter: boolean }
  | { kind: 're_review' }
  | { kind: 'keep' }

/** One row's step: the first condition that matches decides. Pure. */
export function decideRequestStep(f: RequestStepFacts): RequestStep {
  if (f.row.state === 'writing') return { kind: 'reconcile' }
  if (f.pull.repositoryId !== f.row.repositoryId) return { kind: 'unprovable' }
  if (f.paused) return { kind: 'wait', reason: 'paused' }
  if (f.pull.state === 'merged') return { kind: 'settle', why: 'merged' }
  if (f.pull.state === 'closed') return { kind: 'clear', why: 'closed', reReviewAfter: false }
  if (f.settings === 'unreadable') return { kind: 'wait', reason: 'settings_unreadable' }
  const moved = asciiLower(f.pull.headSha) !== asciiLower(f.row.headSha)
  const reReviewAfter = moved && !f.pull.draft && f.headSettled
  if (f.settings.stop) return { kind: 'clear', why: 'stopped', reReviewAfter: false }
  if (f.evidence !== 'none' && !f.evidence.requesting) {
    return { kind: 'clear', why: f.evidence.own ? 'owner_dismissed' : 'fixed', reReviewAfter }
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
  store: Pick<WatchStore, 'settleChangeRequest' | 'refuseChangeRequest'>
  now: number
  /** The signed-in account: the owner's, which PRowlet writes as. */
  viewer: string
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
  /** The review is not provably PRowlet's own request: nothing was written. */
  | { kind: 'unsure'; reason: Extract<RequestProof, { kind: 'unsure' }>['reason'] }
  /** The dismissal failed. `refused`: GitHub answered and refused it (the row is stuck); otherwise a fault that passes. */
  | { kind: 'failed'; failure: WriteFailureKind | 'not_dismissed'; refused: boolean }

/**
 * Takes a request back: the viewer's reviews are read once and the row is proved against them; only a proven request is
 * dismissed, with the fixed message for `why`, and then the row is settled. A row with no id, or whose review is not
 * provably the request, writes nothing.
 */
export async function clearRequest(
  env: ClearEnv,
  row: StoredChangeRequest,
  why: ClearWhy,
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
  const done = await withdrawRequest(writer, {
    repo: row.repo,
    number: row.number,
    reviewId: proof.reviewId,
    why: REASON_OF[why],
  })
  if (!done.ok) {
    const refused = REFUSALS.has(done.kind)
    if (refused) env.store.refuseChangeRequest(row.jobId, env.now)
    return { kind: 'failed', failure: done.kind, refused }
  }
  env.store.settleChangeRequest(row.jobId, why satisfies ChangeRequestSettled, env.now)
  return { kind: 'cleared' }
}

/** The fixed sentences the owner is told; nothing from GitHub or the pull request is in them. */
export const REQUEST_NOTICES = {
  failed:
    'PRowlet could not take back its request for changes on this pull request, so check it yourself; it tries again at the next pass.',
  refused:
    'PRowlet could not take back its request for changes on this pull request, so check it yourself; it tries again at the next pass. GitHub refused the dismissal; your account may not be allowed to dismiss reviews on this branch. PRowlet requests no more changes in this repository until this one is gone.',
  unsure:
    'PRowlet cannot confirm its earlier request for changes on this pull request, so it needs your own look.',
  lost: 'PRowlet could not find the request for changes it tried to write on this pull request; nothing is standing from it.',
  unprovable:
    'This pull request is no longer in the repository PRowlet requested changes in, so it needs your own look.',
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
