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
//   no change              a read stored the state open, and the head is the same
//
// "No change" needs a successful read that stored the state open. A pull request the pass never read, one whose only
// row came from a failed attempt, and one last read before the state was kept (a row from before it existed) have no
// state: they never say "no change", and when nothing else is known they say nothing (null). Changes asked is read only
// when follow-up reviews are on, so a quiet word there would be a guess. A word that rests on a stored read carries
// its time; one that rests on the jobs alone carries none. Only a follow-up that is queued, running or a finished
// review counts: a failed one, a backlog one and a dry run do not.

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
  /** When the read the word rests on was made (the last successful read that stored the state); null when the word rests on the jobs alone. */
  asOf: string | null
}

/** The row a word is for: the kind it lists, the job that wrote it and the head it was written on. */
export type SinceRow = { kind: 'posted' | 'approved'; jobId: number | null; headSha: string | null }

const sameHead = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

const iso = (ms: number): string => new Date(ms).toISOString()

/** The newest follow-up job that counts: a later re-review of another head that is queued, running or a finished non-dry review. */
function followUpOf(row: SinceRow, facts: PullSince): PullSinceJob | undefined {
  return facts.jobs.find(
    (j) =>
      j.rereview &&
      !j.dry &&
      (j.state === 'queued' || j.state === 'reviewing' || j.state === 'done') &&
      (row.jobId === null || j.id > row.jobId) &&
      (row.headSha === null || !sameHead(j.headSha, row.headSha)),
  )
}

/** What happened to the pull request since PRowlet spoke; null when nothing was read or stored to say it from. */
export function sinceOf(row: SinceRow, facts: PullSince): Since | null {
  const seen = facts.seen
  const asOf =
    seen === null || seen.state === null || seen.stateAt === null ? null : iso(seen.stateAt)
  const say = (word: SinceWord): Since => ({ word, asOf })
  if (seen?.state === 'merged') return say('merged')
  if (seen?.state === 'closed') return say('closed')
  const own = row.jobId === null ? undefined : facts.jobs.find((j) => j.id === row.jobId)
  const followUp = followUpOf(row, facts)
  if (followUp !== undefined && followUp.outcome === 'approved') {
    return say(followUp.approvalSettled ? 'approval withdrawn' : 'approved after the fix')
  }
  if (row.kind === 'approved' && own?.approvalSettled === true) return say('approval withdrawn')
  if (followUp !== undefined) {
    return say(followUp.state === 'done' ? 'follow-up reviewed' : 'follow-up queued')
  }
  if (seen === null) return null
  if (row.headSha !== null && seen.head !== '' && !sameHead(seen.head, row.headSha)) {
    return say('new commits since')
  }
  return seen.state === 'open' ? say('no change') : null
}

/** The Approved list's tiles, counted over its listed rows. */
export type SinceTiles = {
  /** Approvals that still stand: nothing changed, or a follow-up was approved after the fix. */
  standing: number
  merged: number
  withdrawn: number
  /** The oldest read behind the standing count; null when no standing row has a read time. */
  standingAsOf: string | null
}

export function tilesOf(rows: readonly { since: Since | null }[]): SinceTiles {
  const tiles: SinceTiles = { standing: 0, merged: 0, withdrawn: 0, standingAsOf: null }
  for (const { since } of rows) {
    if (since === null) continue
    if (since.word === 'merged') tiles.merged += 1
    else if (since.word === 'approval withdrawn') tiles.withdrawn += 1
    else if (since.word === 'no change' || since.word === 'approved after the fix') {
      tiles.standing += 1
      if (since.asOf !== null && (tiles.standingAsOf === null || since.asOf < tiles.standingAsOf)) {
        tiles.standingAsOf = since.asOf
      }
    }
  }
  return tiles
}
