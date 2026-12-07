// The owner's approval switch (`prowlet approvals off | on`), kept in the state database. It is a second key
// beside the one in code and the per-repository `approve` setting: off makes every would-be approval a Comment at
// once, including at the last look right before one is posted. A stored value that is not exactly `false` counts
// as off, so a damaged value never approves.

import type { WatchState } from './watch-types.js'

export function approvalsOn(state: Pick<WatchState, 'approvalsOff'>): boolean {
  return state.approvalsOff === false
}
