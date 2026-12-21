// What a start does about the `claude` runs a killed service left behind. Every pass is written down when it starts (its
// process group, the folder it runs in, the service that started it) and struck out when it ends, whatever way it ends. A
// service that dies without running its handlers (SIGKILL, an out-of-memory kill, a crash, power loss) leaves its notes,
// its folder and, because a pass leads its own process group, a `claude` that keeps running and spending. The next start
// reads the notes against the machine's process table and decides here, with no side effects, what each note means:
//
//   note ──► the service that wrote it is still running? ─► leave it alone
//        └─► nothing runs in its group ───────────────────► strike it out (its folder is removed)
//        └─► the group's leader is another program ───────► strike it out, signal nothing (the number was reused)
//        └─► the group is ours and still runs ────────────► end it (ports/passReclaim.ts), then remove its folder
//
// A program is told apart from another that got its number by when it started: a process that started well after the
// pass could have ended is not that pass's, and one that started before the pass is not the service that ran it. A group
// whose leader is gone is the pass's own only when every member started while the pass could have had descendants.

import type { Timeouts } from './giveUp.js'

/** One row of the process table: a process, its group and when it started (epoch milliseconds). */
export type ProcessRow = { pid: number; pgid: number; startedAt: number }

/** What is written down when a pass starts. */
export type PassNote = {
  version: 1
  /** The process group the pass leads; the same number as its process id. */
  pgid: number
  /** When the pass started, epoch milliseconds, read from the clock just after the program was spawned. */
  startedAt: number
  /** The process id of the service that started the pass. */
  servicePid: number
  /** The review job the pass belongs to; null for a pass that belongs to none (a chat answer, the limit check). */
  jobId: number | null
  /** The folder the pass ran in: a checkout's `tree` folder, or a `check-*` folder. */
  folder: string
}

/**
 * A program starts before the service notes it, and the process table shows its start only to the second (cut down), so
 * a pass's leader started between this long before the note and one second after it.
 */
export const LEADER_START_BEFORE_MS = 6_000
export const LEADER_START_AFTER_MS = 1_000

/** A service started before the pass it ran; the table's seconds are cut down, so one second of slack. */
export const SERVICE_START_SLACK_MS = 1_000

/** Slack on top of the longest pass time for a member that started late in a pass (clock steps, a slow spawn). */
export const MEMBER_START_SLACK_MS = 60_000

/**
 * How old a `run-*` or `check-*` folder no note of this state folder owns must be before it is removed: longer than a whole
 * review (several passes, each at most its own timeout), because another PRowlet with its own state folder may be using the
 * same temp folder and its notes are not ours to read.
 */
export const UNOWNED_FOLDER_AGE_MS = 6 * 60 * 60_000

export type PassVerdict =
  /** The service that started the pass still runs (or is this very process): nothing is touched. */
  | { kind: 'service-alive' }
  /** The note names a group that is never signalled: 0, 1, not a whole number, or this process's own. */
  | { kind: 'refused' }
  /** Nothing runs in the group any more. */
  | { kind: 'gone' }
  /** The group's leader is another program that got the number later. */
  | { kind: 'reused' }
  /** The pass's group still has processes and is PRowlet's own: end it. */
  | { kind: 'end-group' }

/** The members of one process group. */
export function groupMembers(rows: readonly ProcessRow[], pgid: number): ProcessRow[] {
  return rows.filter((row) => row.pgid === pgid)
}

export type JudgeFacts = {
  /** This process's id. */
  ownPid: number
  /** The longest a pass can run: a member of a leaderless group must have started within it. */
  maxRunMs: number
  /** True when the noted service's id answers a signal-0 probe even though the table has no row for it (a row that could not be parsed). */
  servicePidAnswers: boolean
}

export function judgePass(
  note: PassNote,
  rows: readonly ProcessRow[],
  { ownPid, maxRunMs, servicePidAnswers }: JudgeFacts,
): PassVerdict {
  if (note.servicePid === ownPid) return { kind: 'service-alive' }
  const service = rows.find((row) => row.pid === note.servicePid)
  if (service !== undefined && service.startedAt <= note.startedAt + SERVICE_START_SLACK_MS) {
    return { kind: 'service-alive' }
  }
  if (service === undefined && servicePidAnswers) return { kind: 'service-alive' }
  if (!Number.isSafeInteger(note.pgid) || note.pgid <= 1) return { kind: 'refused' }
  const members = groupMembers(rows, note.pgid)
  if (members.some((row) => row.pid === ownPid)) return { kind: 'refused' }
  if (members.length === 0) return { kind: 'gone' }
  const leader = members.find((row) => row.pid === note.pgid)
  if (leader !== undefined) {
    // A leader that is there must have started when the pass did.
    const when = leader.startedAt
    return when < note.startedAt - LEADER_START_BEFORE_MS ||
      when > note.startedAt + LEADER_START_AFTER_MS
      ? { kind: 'reused' }
      : { kind: 'end-group' }
  }
  // No leader: while the group has a member its number cannot become another group's, but the note may be old and the
  // number may have been reused since, so every member must have started while the pass could have had descendants.
  const earliest = note.startedAt - LEADER_START_BEFORE_MS
  const latest = note.startedAt + maxRunMs + MEMBER_START_SLACK_MS
  return members.every((row) => row.startedAt >= earliest && row.startedAt <= latest)
    ? { kind: 'end-group' }
    : { kind: 'reused' }
}

/** The longest a single pass or checkout can run at these settings; an unowned folder younger than this is left alone. */
export function longestPassMs(timeouts: Timeouts): number {
  return Math.max(
    timeouts.traceMs,
    timeouts.lensMs,
    timeouts.topupMs,
    timeouts.crossMs,
    timeouts.verifyMs,
    timeouts.tiebreakMs,
    timeouts.askMs,
  )
}

/** What a start did about a killed service's leftovers. */
export type ReclaimReport = {
  /** Process groups that still had processes and were ended. */
  ended: number
  /** Notes struck out with nothing to end (the group was gone, the number was reused, or the note could not be read). */
  cleared: number
  /** Workspace folders removed: the ones the notes named and the old ones nothing owns. */
  foldersRemoved: number
  /** Notes left for the next start: their service still runs, their group would not end, or the process table could not be read. */
  kept: number
  /** The review jobs of the notes that were kept: each stays as it is, and is not put back in the queue, while a run it left may still be going. */
  heldJobs: number[]
  /** One sentence for each thing that could not be done. */
  problems: string[]
}

export const NOTHING_RECLAIMED: ReclaimReport = {
  ended: 0,
  cleared: 0,
  foldersRemoved: 0,
  kept: 0,
  heldJobs: [],
  problems: [],
}

/** The history line for a report with something in it; null when a start found nothing. */
export function reclaimSentence(report: ReclaimReport): string | null {
  const parts: string[] = []
  if (report.ended > 0) {
    parts.push(
      `ended ${report.ended} review ${report.ended === 1 ? 'process' : 'processes'} a service that was killed left running`,
    )
  }
  if (report.foldersRemoved > 0) {
    parts.push(
      `removed ${report.foldersRemoved} leftover workspace ${report.foldersRemoved === 1 ? 'folder' : 'folders'}`,
    )
  }
  if (report.heldJobs.length > 0) {
    const n = report.heldJobs.length
    parts.push(
      `${n} ${n === 1 ? 'review was' : 'reviews were'} left as ${n === 1 ? 'it is' : 'they are'}, not put back in the queue, because a run left for ${n === 1 ? 'it' : 'them'} may still be going; the next start tries again`,
    )
  }
  if (report.problems.length > 0) parts.push(report.problems.join('; '))
  return parts.length === 0 ? null : parts.join('; ')
}
