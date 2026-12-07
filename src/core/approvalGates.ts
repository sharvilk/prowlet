// The gates an approval has to pass, as one pure function over facts. The publication policy runs it
// when a review ends; the publisher's last look and the head-move pass's re-decision run it again over
// facts read fresh, so all three agree on what an approval needs. It reads nothing and writes nothing.
//
//   switches (code, owner) ─┐
//   repository opt-in ──────┤
//   pause, skip, request ───┤
//   label, intent lens ─────┼─► approvalBlock ──► null (every gate holds) | the first gate that does not
//   head ───────────────────┤
//   pull request state ─────┤      state blockers: a conflict, checks not passing, a base that needs an
//   stale-approval rule ────┘      up-to-date branch, merge gates, a draft or closed pull request
//
// Gates run in a fixed order and the first that fails is the answer, so the reason a short Comment gives
// is always the first thing standing in the way. `state` is last: a review that comes back `state` was
// blocked by the pull request's state alone, which is the only block that can lift by itself.

import { stateBlocks } from './prState.js'
import type { PrState, StateNote } from './prState.js'

/** The label that keeps a pull request from being approved. */
export const NO_APPROVE_LABEL = 'no-ai-approve'

/** Why an otherwise clean review was not approved. */
export type NotApprovedWhy =
  | 'switch_off'
  | 'owner_switch_off'
  | 'not_opted_in'
  | 'not_posting'
  | 'paused'
  | 'skipped'
  | 'not_requested'
  | 'label'
  | 'lens'
  | 'head_moved'
  | 'unreadable'
  | 'stale_rule'
  | 'state'
  | 'dropped'
  | 'not_logged'

export const NOT_APPROVED_WHY: readonly NotApprovedWhy[] = [
  'switch_off',
  'owner_switch_off',
  'not_opted_in',
  'not_posting',
  'paused',
  'skipped',
  'not_requested',
  'label',
  'lens',
  'head_moved',
  'unreadable',
  'stale_rule',
  'state',
  'dropped',
  'not_logged',
]

/** The short Comment's reason for each; `state` is worded from the state notes (see `stateReason`). */
export const NOT_APPROVED_SENTENCES: Readonly<Record<NotApprovedWhy, string>> = {
  switch_off: 'approving is not switched on in PRowlet',
  owner_switch_off: 'approvals are turned off (`prowlet approvals on` turns them back on)',
  not_opted_in: 'approving is not turned on for this repository',
  not_posting: 'this repository leaves private drafts, so PRowlet does not approve there',
  paused: 'PRowlet is paused',
  skipped: 'the pull request or its author is on a skip list',
  not_requested: 'you are no longer a requested reviewer',
  label: `the pull request has the ${NO_APPROVE_LABEL} label`,
  lens: 'the intent check did not run',
  head_moved: 'the pull request changed after it was reviewed',
  unreadable: "the pull request's state could not be read",
  stale_rule:
    'the base branch does not dismiss approvals on new commits and this repository has not accepted that',
  state: "the pull request's state is not ready for an approval",
  dropped: 'the verifier dropped a finding it could not confirm, which PRowlet leaves to you',
  not_logged: 'PRowlet could not record the approval before posting it',
}

export type ApprovalGateFacts = {
  /** The switch in code, or the override a test passes. */
  codeSwitch: boolean
  /** The owner's `prowlet approvals` switch. */
  ownerSwitch: boolean
  /** The repository's entry says `approve = true` and its pinned id is the pull request's repository. */
  optedIn: boolean
  /** The repository's `publish` is `post`. */
  posting: boolean
  paused: boolean
  /** A skip label or skipped author is on the pull request now. */
  skipped: boolean
  /** The owner is still a requested reviewer. */
  requested: boolean
  /** The pull request carries `no-ai-approve`. */
  labelBlocks: boolean
  /** The intent lens ran in the review. */
  intentRan: boolean
  /** The head the review read. */
  reviewedHead: string
  /** The head the pull request has now. */
  currentHead: string
  /** The pull request's state at the reviewed head; null when it could not be read. */
  state: PrState | null
  /** The repository's `accept_stale_approval`. */
  staleAcknowledged: boolean
}

/** The first gate that does not hold, or null when every one does. */
export function approvalBlock(f: ApprovalGateFacts): NotApprovedWhy | null {
  if (!f.codeSwitch) return 'switch_off'
  if (!f.ownerSwitch) return 'owner_switch_off'
  if (!f.optedIn) return 'not_opted_in'
  if (!f.posting) return 'not_posting'
  if (f.paused) return 'paused'
  if (f.skipped) return 'skipped'
  if (!f.requested) return 'not_requested'
  if (f.labelBlocks) return 'label'
  if (!f.intentRan) return 'lens'
  if (f.currentHead !== f.reviewedHead) return 'head_moved'
  if (f.state === null) return 'unreadable'
  if (f.state.headSha !== f.reviewedHead) return 'head_moved'
  if (f.state.staleApprovalRule !== 'on' && !f.staleAcknowledged) return 'stale_rule'
  if (stateBlocks(f.state).length > 0) return 'state'
  return null
}

/** The sentence for a short Comment's reason; for `state` the first blocking note's own clause. */
export function notApprovedSentence(why: NotApprovedWhy, notes: readonly StateNote[]): string {
  if (why !== 'state') return NOT_APPROVED_SENTENCES[why]
  const first = notes.find((note) => note.blocks && note.because !== undefined)
  return first?.because ?? NOT_APPROVED_SENTENCES.state
}
