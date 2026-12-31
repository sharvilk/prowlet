// Where PRowlet's request for changes on one pull request stands now, in the words every screen shares. Pure: it reads
// one ledger row and says what it is; the screens draw the two sentences and add nothing of their own.
//
//   newest ledger row of the pull request ─► requestNowOf ─► { stands, label, detail }
//
//   standing        "Request stands"        PRowlet's request for changes on commit abc1234 is still on the pull request.
//   writing         "Request not confirmed" PRowlet is writing a request for changes on commit abc1234 ...
//   cleared         "Request taken back"    ... because <the fixed words of why>
//   lost            "Request not found"     PRowlet could not find the request for changes it tried to write ...

import { shortSha } from './history.js'
import type { ChangeRequestSettled, StoredChangeRequest } from './watch-ports.js'

export type RequestNow = {
  /** A request of PRowlet's own is on the pull request now (`standing`; one that is still being written is not known to be). */
  stands: boolean
  /** Two or three words: "Request stands", "Request taken back", "Request not confirmed", "Request not found". */
  label: string
  /** One sentence: the commit it was written on and, for one taken back, why. */
  detail: string
  /** The commit the request was written on, in full. */
  head: string
  /** When the row last changed: settled, else standing, else logged. Milliseconds since 1970. */
  at: number
}

/** Why a request was taken back or left the ledger, after "because". */
export const SETTLED_WORDS: Readonly<Record<ChangeRequestSettled, string>> = {
  fixed: 'the problems it rested on are no longer in the pull request',
  owner_dismissed: 'you dismissed the findings it rested on',
  can_follow: 'none of the problems it rested on is a reason to ask for changes now',
  stopped: 'PRowlet was told to stop requesting changes on this pull request',
  closed: 'the pull request was closed without merging',
  merged: 'the pull request was merged',
  superseded: 'a later review of yours replaced it',
  already_dismissed: 'it was already dismissed on GitHub',
  not_found: 'it could not be found on GitHub',
}

export function requestNowOf(row: StoredChangeRequest | null): RequestNow | null {
  if (row === null) return null
  const head = shortSha(row.headSha)
  const at = row.settledAt ?? row.standingAt ?? row.loggedAt
  const base = { head: row.headSha, at }
  if (row.state === 'standing') {
    return {
      ...base,
      stands: true,
      label: 'Request stands',
      detail: `PRowlet's request for changes on commit ${head} is still on the pull request.`,
    }
  }
  if (row.state === 'writing') {
    return {
      ...base,
      stands: false,
      label: 'Request not confirmed',
      detail: `PRowlet was writing a request for changes on commit ${head} and has not confirmed it yet.`,
    }
  }
  if (row.state === 'lost') {
    return {
      ...base,
      stands: false,
      label: 'Request not found',
      detail: `PRowlet could not find the request for changes it tried to write on commit ${head}; nothing is standing from it.`,
    }
  }
  const words = row.settledWhy === null ? undefined : SETTLED_WORDS[row.settledWhy]
  const why = words === undefined ? '' : `: ${words}`
  return {
    ...base,
    stands: false,
    label: 'Request taken back',
    detail: `PRowlet's request for changes on commit ${head} is taken back${why}.`,
  }
}
