// What the review writer offers and what it answers. The writer itself is in the ports folder (githubWriter);
// these types are here so the code that decides what to publish can depend on them without
// importing from a port.

/** Why a write did not happen. Each kind has one fixed sentence. */
export type WriteFailureKind =
  | 'bad_request'
  | 'token_unavailable'
  | 'auth'
  | 'forbidden'
  | 'rate_limited'
  | 'not_found'
  | 'pending_review_exists'
  | 'line_not_in_diff'
  | 'commit_not_in_pull_request'
  | 'rejected'
  | 'server'
  | 'network'
  | 'bad_response'
  | 'internal'
  /** A stop was requested before the attempt's first write was sent: nothing reached GitHub. */
  | 'refused_after_stop'

/** Write failures after which GitHub may still have made the review, so the caller looks before it says it was not written. */
export const AMBIGUOUS: ReadonlySet<WriteFailureKind> = new Set<WriteFailureKind>([
  'network',
  'server',
  'bad_response',
  'internal',
])

export type WriteFailure = {
  ok: false
  kind: WriteFailureKind
  /** A fixed sentence; never GitHub's own text and never the token. */
  message: string
  /** GitHub's HTTP status, when it answered. */
  status?: number
  /** When GitHub said how long to wait. */
  retryAfterMs?: number
  /** Set when GitHub's reply showed that a review exists although it was not the expected kind. */
  reviewId?: number
}

export type WriteResult<T> = ({ ok: true } & T) | WriteFailure

export type ReviewSide = 'LEFT' | 'RIGHT'

/** One inline comment. A comment on several lines gives `startLine` (below `line`) and may give `startSide`. */
export type ReviewComment = {
  path: string
  line: number
  side: ReviewSide
  body: string
  startLine?: number
  startSide?: ReviewSide
}

/** The most inline comments one review may carry; the writer refuses more and the publisher stays under it. */
export const MAX_COMMENTS = 100

/** `owner/name`, as the rest of PRowlet writes a repository. */
type PullRef = { repo: string; number: number }

export type CreatePendingReview = PullRef & {
  /** The commit that was reviewed: 40 hex digits. */
  commitId: string
  body: string
  comments: readonly ReviewComment[]
}

export type DismissReview = PullRef & { reviewId: number; message: string }
export type DeletePendingReview = PullRef & { reviewId: number }
/** The pending review is submitted on the commit it was written on, so the caller names that commit: 40 hex digits. */
export type SubmitPendingReview = PullRef & { reviewId: number; commitId: string }

export type ReviewWriter = {
  /** Leaves a pending review: a draft, not submitted. */
  createPendingReview(input: CreatePendingReview): Promise<WriteResult<{ reviewId: number }>>
  /** Posts a review in one request, submitted as a Comment (the event is fixed): nothing is left pending. */
  createCommentReview(input: CreatePendingReview): Promise<WriteResult<{ reviewId: number }>>
  /**
   * Posts a review in one request, submitted as an approval (the event is fixed). It succeeds only when GitHub
   * answers that the review is approved and names the commit that was sent.
   */
  createApprovalReview(input: CreatePendingReview): Promise<WriteResult<{ reviewId: number }>>
  /**
   * Posts a review in one request, submitted as a request for changes (the event is fixed). The text must not be
   * empty, as GitHub requires it. It succeeds only when GitHub answers that the review is a standing request for
   * changes and names the commit that was sent.
   */
  createChangesReview(input: CreatePendingReview): Promise<WriteResult<{ reviewId: number }>>
  /**
   * Submits a pending review that already exists as a Comment (the event is fixed). It succeeds only when GitHub
   * answers that this review is now commented, on the commit the caller named.
   */
  submitPendingReview(input: SubmitPendingReview): Promise<WriteResult<{ reviewId: number }>>
  dismissReview(input: DismissReview): Promise<WriteResult<{ reviewId: number; state: string }>>
  deletePendingReview(input: DeletePendingReview): Promise<WriteResult<Record<never, never>>>
}

/** The call that leaves a draft: it leaves drafts and nothing else. */
export type DraftWriter = Pick<ReviewWriter, 'createPendingReview'>

/**
 * What the publish step may call: a draft, or one review submitted as a Comment in the same request.
 * Neither takes an event, so nothing it offers can approve or request changes.
 */
export type CommentWriter = Pick<ReviewWriter, 'createPendingReview' | 'createCommentReview'>

/**
 * What the approval path may call: everything a Comment offers, and the one fixed-event approval. The
 * publish step and the held-approval re-decision are the only code that holds it.
 */
export type ApprovalWriter = Pick<
  ReviewWriter,
  'createPendingReview' | 'createCommentReview' | 'createApprovalReview'
>

/**
 * What the request path may call: the one fixed-event request for changes and nothing else. It is a separate object
 * from the approval path's writer, made for the publisher alone: the publish step only carries it to the publisher
 * beside the approval path's writer (whose draft and Comment calls a held or failed request falls back on), and the
 * head-move pass and the approval commands never hold it.
 */
export type RequestWriter = Pick<ReviewWriter, 'createChangesReview'>

/** The one call that takes an approval back: PRowlet's own approval, dismissed with a fixed message. */
export type WithdrawWriter = Pick<ReviewWriter, 'dismissReview'>

/** What the head-move pass holds: it dismisses PRowlet's own approval and posts a held approval once what held it back lifts. */
export type PassWriter = WithdrawWriter & Pick<ReviewWriter, 'createApprovalReview'>

/** The one call that posts a draft PRowlet left: the owner's pending review, submitted as a Comment, nothing else. */
export type SubmitWriter = Pick<ReviewWriter, 'submitPendingReview'>
