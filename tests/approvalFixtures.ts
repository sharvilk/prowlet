// Fixtures the approval tests share: a pull request state with nothing in the way, and the policy's approval input.

import type { PrState } from '../src/core/prState.js'
import type { StandingRequest } from '../src/core/prStateReviews.js'
import type { ApprovalInput } from '../src/core/publication-types.js'

/** A state at `head` with nothing to report: no conflict, checks passing, up to date, and a base that dismisses stale approvals. */
export function clearState(head: string, over: Partial<PrState> = {}): PrState {
  return {
    headSha: head,
    baseRef: 'main',
    state: 'open',
    draft: false,
    conflicts: 'clean',
    behind: false,
    requiresUpToDate: 'no',
    checks: 'passing',
    mergeGates: false,
    requiredWorkflow: null,
    checkUnclassified: false,
    staleApprovalRule: 'on',
    changeRequestedBy: [],
    ...over,
  }
}

/** A standing request for changes by `login`, as the state reader lists it; `reviewId` is the review that makes it. */
export const standing = (login: string, reviewId: number | null = null): StandingRequest => ({
  login,
  reviewId,
})

/** The policy's approval input with every gate open for `head`. */
export function openApproval(head: string, over: Partial<ApprovalInput> = {}): ApprovalInput {
  return {
    state: clearState(head),
    acceptStaleApproval: false,
    holdForOthers: true,
    ownerSwitch: true,
    reviewedBaseRef: 'main',
    ...over,
  }
}
