// The two approval switches that are not a repository setting. The switch in code, `APPROVAL_ENABLED`, is a constant
// that changes only in a change the owner approves, after the live test; `codeSwitch` is the one way to read it, and
// a test may pass an override. The owner's switch (`prowlet approvals off | on`) is kept in the state database; a
// stored value that is not exactly `false` counts as off, so a damaged value never approves.
//
// Both switches stop NEW approvals only. Turning one off, pausing PRowlet, or the code switch being off never
// dismisses an approval that is already standing: that is taken back by a moved head, a stop signal on the pull
// request, or a close, and by nothing else.

import type { WatchState } from './watch-types.js'

/** Whether PRowlet may approve at all. False until the owner has proved the approval path on a throwaway repository. */
export const APPROVAL_ENABLED = false

/** The switch in code, or the override a test passes. */
export function codeSwitch(override?: boolean): boolean {
  return override ?? APPROVAL_ENABLED
}

export function approvalsOn(state: Pick<WatchState, 'approvalsOff'>): boolean {
  return state.approvalsOff === false
}
