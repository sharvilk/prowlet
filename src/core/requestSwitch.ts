// The owner's switch for requesting changes (`prowlet request-changes off | on | status`), kept in the state database.
// It is one of three keys: the repository's own exact entry (`request_changes = true` with `publish = "post"`), this
// switch, and the pause (a paused PRowlet drafts, it does not post). There is no switch in code: the lint that pins the
// one call, the repository's opt-in and this switch are the keys.
//
// Off stops NEW requests only. A review that would have requested changes is the Comment it would have been, and a
// request that already stands is never taken back by this switch: it is taken back by its own rules (the findings are
// gone, the owner dismissed them, the repository stopped asking, the pull request closed). A stored value that is not
// exactly `false` counts as off, so a damaged value never requests.

import type { WatchState } from './watch-types.js'

export function requestChangesOn(state: Pick<WatchState, 'requestChangesOff'>): boolean {
  return state.requestChangesOff === false
}
