// The two approval switches that are not a repository setting. The switch in code, `APPROVAL_ENABLED`, is a constant,
// on, and a change to it is a change the owner approves; `codeSwitch` is the one way to read it, and a test may pass
// an override. On does not mean approving everywhere: every other gate still has to hold. The owner's switch
// (`prowlet approvals off | on`) is kept in the state database; a stored value that is not exactly `false` counts as
// off, so a damaged value never approves.
//
// Both switches stop NEW approvals only. Turning one off, pausing PRowlet, or the code switch being off never
// dismisses an approval that is already standing: that is taken back by a moved head, a stop signal on the pull
// request, or a close, and by nothing else.
//
// Neither switch takes a standing request for changes back either: the request switch (requestSwitch.ts) stops new
// requests only.

import type { WatchState } from './watch-types.js'

/** Whether PRowlet may approve at all. On; a repository still has to opt in and every other gate has to hold. */
export const APPROVAL_ENABLED = true

/** The switch in code, or the override a test passes. */
export function codeSwitch(override?: boolean): boolean {
  return override ?? APPROVAL_ENABLED
}

export function approvalsOn(state: Pick<WatchState, 'approvalsOff'>): boolean {
  return state.approvalsOff === false
}
