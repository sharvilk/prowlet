// "Now" on the Changes asked and Approved lists: what has happened to a pull request since PRowlet spoke on it, said
// from rows PRowlet already holds. Pure: the store read is an argument, and nothing here asks GitHub.
//
//   a posted or approved row (its job, its head) ─┐
//   head_seen: the head last seen, the state read  ├─► one word
//   the pull request's newest jobs and their outcomes ┘
//
// The first rule that holds wins, in this order:
//
//   merged / closed       the head-move pass read the pull request that way
//   approved after the fix a follow-up review of a newer head ended in an approval that still stands
//   approval withdrawn     the row's approval (or the follow-up's) was dismissed or found dismissed
//   follow-up reviewed     a follow-up review of a newer head ended without approving
//   follow-up queued       a follow-up review is queued or running
//   new commits since      the head the pass last saw is not the head PRowlet spoke on
//   no change              the pass read the pull request and the head is the same
//
// A pull request the pass has never read says nothing (null): Changes asked is read only when follow-up reviews are on,
// so a quiet word there would be a guess. Every word carries the time of the read it rests on.

import type { PullSince, PullSinceJob } from './watch-ports.js'

export type SinceWord =
  | 'merged'
  | 'closed'
  | 'approved after the fix'
  | 'approval withdrawn'
  | 'follow-up reviewed'
  | 'follow-up queued'
  | 'new commits since'
  | 'no change'

export type Since = {
  word: SinceWord
  /** When the stored state was read: the pass's last read of the pull request. */
  asOf: string
}

/** The row a word is for: the kind it lists, the job that wrote it and the head it was written on. */
export type SinceRow = { kind: 'posted' | 'approved'; jobId: number | null; headSha: string | null }

const sameHead = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

const iso = (ms: number): string => new Date(ms).toISOString()

/** The newest follow-up job: a later job of the pull request, on another head, queued as a re-review. */
function followUpOf(row: SinceRow, facts: PullSince): PullSinceJob | undefined {
  return facts.jobs.find(
    (j) =>
      j.rereview &&
      j.state !== 'superseded' &&
      j.state !== 'dropped' &&
      (row.jobId === null || j.id > row.jobId) &&
      (row.headSha === null || !sameHead(j.headSha, row.headSha)),
  )
}

/** What happened to the pull request since PRowlet spoke; null when nothing was read to say it from. */
export function sinceOf(row: SinceRow, facts: PullSince): Since | null {
  const seen = facts.seen
  if (seen === null) return null
  const asOf = iso(seen.stateAt ?? seen.lastReadAt)
  const say = (word: SinceWord): Since => ({ word, asOf })
  if (seen.state === 'merged') return say('merged')
  if (seen.state === 'closed') return say('closed')
  const own = row.jobId === null ? undefined : facts.jobs.find((j) => j.id === row.jobId)
  const followUp = followUpOf(row, facts)
  if (followUp !== undefined && followUp.outcome === 'approved') {
    return say(followUp.approvalSettled ? 'approval withdrawn' : 'approved after the fix')
  }
  if (row.kind === 'approved' && own?.approvalSettled === true) return say('approval withdrawn')
  if (followUp !== undefined) {
    return say(
      followUp.state === 'queued' || followUp.state === 'reviewing'
        ? 'follow-up queued'
        : 'follow-up reviewed',
    )
  }
  if (row.headSha !== null && seen.head !== '' && !sameHead(seen.head, row.headSha)) {
    return say('new commits since')
  }
  return say('no change')
}

/** The Approved list's tiles, counted over its listed rows. */
export type SinceTiles = {
  /** Approvals that still stand: nothing changed, or a follow-up was approved after the fix. */
  standing: number
  merged: number
  withdrawn: number
}

export function tilesOf(rows: readonly { since: Since | null }[]): SinceTiles {
  const tiles: SinceTiles = { standing: 0, merged: 0, withdrawn: 0 }
  for (const { since } of rows) {
    if (since === null) continue
    if (since.word === 'merged') tiles.merged += 1
    else if (since.word === 'approval withdrawn') tiles.withdrawn += 1
    else if (since.word === 'no change' || since.word === 'approved after the fix')
      tiles.standing += 1
  }
  return tiles
}
