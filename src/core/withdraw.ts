// Takes PRowlet's own approval back: one dismissal of one review, with a fixed message. The head-move
// pass calls it when the head moved, the owner told PRowlet to stop, or the pull request was closed, and the
// live-test script calls it to prove the same code dismisses a real approval. It never decides anything:
// the caller has already proved the review is PRowlet's own approval (headMoves.ts).
//
//   { repo, number, reviewId, why } ─► dismissReview(fixed message) ─► ok: GitHub says DISMISSED
//                                                                   └ failed: a fixed failure kind, nothing else

import type { WithdrawWriter, WriteFailureKind } from './review-writer-types.js'

/** Why PRowlet takes its own approval back; the head-move decision carries it and the message follows it. */
export type WithdrawReason =
  'head_moved_approval_proven' | 'stopped_approval_proven' | 'closed_approval_proven'

/** The message GitHub shows beside the dismissed review; one fixed sentence per reason, nothing from the pull request. */
export const WITHDRAW_MESSAGES: Readonly<Record<WithdrawReason, string>> = {
  head_moved_approval_proven:
    'PRowlet withdrew its approval because the pull request changed after the approval.',
  stopped_approval_proven:
    'PRowlet withdrew its approval because the reviewer asked it to stop approving this pull request.',
  closed_approval_proven:
    'PRowlet withdrew its approval because the pull request was closed without merging.',
}

export type WithdrawResult =
  | { ok: true }
  /** `not_dismissed`: GitHub answered, but the review is not in the DISMISSED state. */
  | { ok: false; kind: WriteFailureKind | 'not_dismissed' }

export async function withdrawApproval(
  writer: WithdrawWriter,
  target: { repo: string; number: number; reviewId: number; why: WithdrawReason },
): Promise<WithdrawResult> {
  try {
    const result = await writer.dismissReview({
      repo: target.repo,
      number: target.number,
      reviewId: target.reviewId,
      message: WITHDRAW_MESSAGES[target.why],
    })
    if (!result.ok) return { ok: false, kind: result.kind }
    return result.state === 'DISMISSED' ? { ok: true } : { ok: false, kind: 'not_dismissed' }
  } catch {
    return { ok: false, kind: 'internal' }
  }
}
