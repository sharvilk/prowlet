// What a start does about the `claude` runs a killed service left behind. Every pass is written down when it starts (its
// process group, the folder it runs in, the service that started it) and struck out when it ends, whatever way it ends. A
// service that dies without running its handlers (SIGKILL, an out-of-memory kill, a crash, power loss) leaves its notes,
// its folder and, because a pass leads its own process group, a `claude` that keeps running and spending. The next start
// reads the notes against the machine's process table and decides here, with no side effects, what each note means:
//
//   note ──► the service that wrote it is still running? ─► leave it alone
//        └─► the note is older than this boot ────────────► strike it out, signal nothing (every number has been reused)
//        └─► nothing runs in its group ───────────────────► strike it out (its folder is removed)
//        └─► the group has no leader ─────────────────────► strike it out, signal nothing (the leader is `claude`, the
//                                                            only process that spends; its folder is left to the age rule)
//        └─► the group's leader is another program ───────► strike it out, signal nothing (the number was reused)
//        └─► the group's leader started with the pass ────► end the group (ports/passReclaim.ts), then remove its folder
//
// A group is ended only when its leader, the `claude` the note names, is there and started when the pass did: while the
// leader holds the number no other program can have it. Start times alone never prove a leaderless group is ours, because
// a process id counter wraps in minutes under load and after a reboot every process started since boot is a candidate.

import { askedAgainLimitMs } from './giveUp.js'
import type { Timeouts } from './giveUp.js'
import { TOPUP_MAX_BATCHES } from './topUp.js'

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

/**
 * The least a `run-*` or `check-*` folder no note of this state folder owns must have gone unchanged before it is removed:
 * longer than a whole review, because another PRowlet with its own state folder may be using the same temp folder and its
 * notes are not ours to read.
 */
export const UNOWNED_FOLDER_MIN_AGE_MS = 6 * 60 * 60_000

/** An hour on top of the passes' own timeouts: checkouts, retries and a slow machine. */
const WHOLE_REVIEW_MARGIN_MS = 60 * 60_000

/**
 * How long an unowned folder must have gone unchanged: the larger of the floor and a whole review at the configured
 * timeouts (the trace, four lenses, the top-up's passes, the cross-examination, the verifier, the tie-break, the second check, the passes asked again
 * and a chat answer, each at its own limit) plus a margin, so raising a timeout raises this too.
 */
export function unownedFolderAgeMs(timeouts: Timeouts): number {
  const wholeReview =
    timeouts.traceMs +
    4 * timeouts.lensMs +
    TOPUP_MAX_BATCHES * timeouts.topupMs +
    timeouts.crossMs +
    timeouts.verifyMs +
    timeouts.tiebreakMs +
    // the second check before a request for changes
    timeouts.verifyMs +
    askedAgainLimitMs(timeouts) +
    // the second reading before an approval, with its own checks
    timeouts.traceMs +
    timeouts.crossMs +
    timeouts.verifyMs +
    timeouts.tiebreakMs +
    timeouts.askMs +
    WHOLE_REVIEW_MARGIN_MS
  return Math.max(UNOWNED_FOLDER_MIN_AGE_MS, wholeReview)
}

export type PassVerdict =
  /** The service that started the pass still runs (or is this very process): nothing is touched. */
  | { kind: 'service-alive' }
  /** The note names a group that is never signalled: 0, 1, not a whole number, or this process's own. */
  | { kind: 'refused' }
  /** The note was written before this boot: no process from then runs, and every number has been reused. */
  | { kind: 'stale' }
  /** Nothing runs in the group any more. */
  | { kind: 'gone' }
  /** The group has members but no leader: nothing is spending, and nothing proves the members are the pass's. */
  | { kind: 'no-leader' }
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
  /** When this machine booted (epoch ms), from the process table's first process; null when the table has none. */
  bootAt: number | null
  /** True when the noted service's id answers a signal-0 probe even though the table has no row for it (a row that could not be parsed). */
  servicePidAnswers: boolean
}

export function judgePass(
  note: PassNote,
  rows: readonly ProcessRow[],
  { ownPid, bootAt, servicePidAnswers }: JudgeFacts,
): PassVerdict {
  // First: a note from before this boot names a service that is gone, even when the new service got the same id.
  if (bootAt !== null && note.startedAt < bootAt) return { kind: 'stale' }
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
  if (leader === undefined) return { kind: 'no-leader' }
  // The leader is `claude`: it must have started when the pass did (the table shows starts to the second).
  return leader.startedAt < note.startedAt - LEADER_START_BEFORE_MS ||
    leader.startedAt > note.startedAt + LEADER_START_AFTER_MS
    ? { kind: 'reused' }
    : { kind: 'end-group' }
}

/** When the machine booted: the start of the first process (process 1), or null when the table does not show it. */
export function bootTimeOf(rows: readonly ProcessRow[]): number | null {
  return rows.find((row) => row.pid === 1)?.startedAt ?? null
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
