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

export type SubmitReview = PullRef & { reviewId: number; event: 'COMMENT' | 'APPROVE' }
export type DismissReview = PullRef & { reviewId: number; message: string }
export type DeletePendingReview = PullRef & { reviewId: number }

export type ReviewWriter = {
  /** Leaves a pending review: a draft, not submitted. */
  createPendingReview(input: CreatePendingReview): Promise<WriteResult<{ reviewId: number }>>
  submitReview(input: SubmitReview): Promise<WriteResult<{ reviewId: number; state: string }>>
  dismissReview(input: DismissReview): Promise<WriteResult<{ reviewId: number; state: string }>>
  deletePendingReview(input: DeletePendingReview): Promise<WriteResult<Record<never, never>>>
}

/** The call that leaves a draft: it leaves drafts and nothing else. */
export type DraftWriter = Pick<ReviewWriter, 'createPendingReview'>

/**
 * What the publish step may make: a draft, and the submit of that draft as a Comment. The submit
 * names no event, so it cannot send anything but COMMENT: no approval, no request for changes.
 */
export type CommentWriter = DraftWriter & {
  submitComment(
    input: PullRef & { reviewId: number },
  ): Promise<WriteResult<{ reviewId: number; state: string }>>
}

/** The Comment-only view of a writer: only the create call and a submit pinned to COMMENT leave it. */
export function commentWriter(full: ReviewWriter): CommentWriter {
  return {
    createPendingReview: (input) => full.createPendingReview(input),
    submitComment: (input) =>
      full.submitReview({
        repo: input.repo,
        number: input.number,
        reviewId: input.reviewId,
        event: 'COMMENT',
      }),
  }
}
