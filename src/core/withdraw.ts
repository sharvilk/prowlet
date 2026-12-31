// Takes PRowlet's own approval, or its own request for changes, back: one dismissal of one review, with a fixed message.
// The head-move pass calls it when the head moved, the owner told PRowlet to stop, or (an approval) the base branch moved or the pull request was closed, and the
// live-test script calls it to prove the same code dismisses a real approval. It never decides anything:
// the caller has already proved the review is PRowlet's own (headMoves.ts for an approval, changeRequests.ts for a request).
//
//   { repo, number, reviewId, why } ─► dismissReview(fixed message) ─► ok: GitHub says DISMISSED
//                                                                   └ failed: a fixed failure kind, nothing else

import type { WithdrawWriter, WriteFailureKind } from './review-writer-types.js'
import { takenBack } from './reviewText.js'

/** Why PRowlet takes its own approval back; the head-move decision carries it and the message follows it. */
export type WithdrawReason =
  | 'head_moved_approval_proven'
  | 'base_moved_approval_proven'
  | 'stopped_approval_proven'
  | 'closed_approval_proven'

/** The message GitHub shows beside the dismissed review; one fixed sentence per reason, nothing from the pull request. */
export const WITHDRAW_MESSAGES: Readonly<Record<WithdrawReason, string>> = {
  head_moved_approval_proven: takenBack('approval', 'there are new commits since'),
  base_moved_approval_proven: takenBack('approval', 'the base branch changed'),
  stopped_approval_proven: takenBack('approval', 'it was told to stop'),
  closed_approval_proven: takenBack('approval', 'the pull request was closed without merging'),
}

/** Why PRowlet takes its own request for changes back; a request never carries an approval's message, nor the reverse. */
export type RequestWithdrawReason =
  'request_fixed' | 'request_owner_dismissed' | 'request_can_follow' | 'request_stopped'

export const REQUEST_WITHDRAW_MESSAGES: Readonly<Record<RequestWithdrawReason, string>> = {
  request_fixed: takenBack('request', 'the new commit no longer has the problems it rested on'),
  request_owner_dismissed: takenBack('request', 'its owner dismissed the findings'),
  request_can_follow: takenBack(
    'request',
    'none of the problems it rested on is a reason to ask for changes now',
  ),
  request_stopped: takenBack('request', 'it was told to stop'),
}

export type WithdrawResult =
  | { ok: true }
  /** `not_dismissed`: GitHub answered, but the review is not in the DISMISSED state. */
  | { ok: false; kind: WriteFailureKind | 'not_dismissed' }

async function dismiss(
  writer: WithdrawWriter,
  target: { repo: string; number: number; reviewId: number },
  message: string,
): Promise<WithdrawResult> {
  try {
    const result = await writer.dismissReview({
      repo: target.repo,
      number: target.number,
      reviewId: target.reviewId,
      message,
    })
    if (!result.ok) return { ok: false, kind: result.kind }
    return result.state === 'DISMISSED' ? { ok: true } : { ok: false, kind: 'not_dismissed' }
  } catch {
    return { ok: false, kind: 'internal' }
  }
}

export function withdrawApproval(
  writer: WithdrawWriter,
  target: { repo: string; number: number; reviewId: number; why: WithdrawReason },
): Promise<WithdrawResult> {
  return dismiss(writer, target, WITHDRAW_MESSAGES[target.why])
}

/** Takes PRowlet's own request for changes back; the caller has proved the review is its own (`proveOwnRequest`). */
export function withdrawRequest(
  writer: WithdrawWriter,
  target: { repo: string; number: number; reviewId: number; why: RequestWithdrawReason },
): Promise<WithdrawResult> {
  return dismiss(writer, target, REQUEST_WITHDRAW_MESSAGES[target.why])
}
