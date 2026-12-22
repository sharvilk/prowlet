// What a start does about the runs a killed service left (the rules are in core/passRecovery.ts). It runs before any review
// starts, so a requeued review never starts beside the `claude` the old one left running.
//
//   passes/*.json ──► process table (`ps`) ──► judgePass ──► every group to end: SIGTERM ─► one grace ─► SIGKILL the rest ─► one wait
//                                                          └─► each group gone: remove its folder, strike its note
//                                                          └─► each group still there: the note stays, its job is held
//   workspace folders no note owns, older than a whole review ──────────────────────────────────► removed
//
// Nothing is signalled unless a note PRowlet wrote names the group, the service that wrote it is gone, and the group's
// members started when the pass could have had them. When the process table cannot be read nothing is ended and the notes
// stay for the next start. Ending takes at most the grace plus one wait however many groups there are, and never more than
// the total deadline.

import { tmpdir } from 'node:os'

import {
  NOTHING_RECLAIMED,
  bootTimeOf,
  groupMembers,
  judgePass,
  unownedFolderAgeMs,
} from '../core/passRecovery.js'
import type { PassNote, ProcessRow, ReclaimReport } from '../core/passRecovery.js'
import type { ProcessPort } from '../core/ports.js'
import type { Timeouts } from '../core/giveUp.js'
import { errorCodeOf } from '../core/engineTypes.js'
import { nodePassLedger } from './passLedger.js'
import { END_GRACE_MS } from './process.js'
import { removeOldWorkspaceFolders, removePassFolder, workspaceFolderOf } from './workspace.js'

const TABLE_TIMEOUT_MS = 10_000
const POLL_MS = 250
/** After SIGKILL, how long the groups may take to disappear before they are reported as stuck. */
const KILL_WAIT_MS = 3_000
/** The most a start spends ending groups, whatever their number. */
export const TOTAL_DEADLINE_MS = 30_000
/** The most old unowned folders one start removes, oldest first, so the first start after an upgrade does not delete a whole backlog before it serves; the rest go at the next starts. */
export const MAX_OLD_FOLDERS_PER_START = 20

/** Reads one line of `ps -o pid=,pgid=,lstart=` run with `TZ=UTC0`: `  123  123 Mon Dec 21 10:00:00 2026`, in UTC. */
export function parseTableLine(line: string): ProcessRow | null {
  const match = /^\s*(\d+)\s+(\d+)\s+\S+\s+(\S+)\s+(\d+)\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})\s*$/.exec(
    line,
  )
  if (match === null) return null
  const [, pid, pgid, month, day, time, year] = match
  const startedAt = Date.parse(`${month} ${day}, ${year} ${time} UTC`)
  if (!Number.isFinite(startedAt)) return null
  return { pid: Number(pid), pgid: Number(pgid), startedAt }
}

/** Every process on the machine with its group and start; null when `ps` could not be read. */
export async function readProcessTable(
  processes: ProcessPort,
  timeoutMs: number = TABLE_TIMEOUT_MS,
): Promise<ProcessRow[] | null> {
  try {
    const ran = await processes.run('ps', ['-ax', '-o', 'pid=,pgid=,lstart='], {
      cwd: '/',
      // Starts are printed and read in UTC: in local time the repeated hour when clocks go back reads an hour early.
      env: { LC_ALL: 'C', PATH: '/bin:/usr/bin', TZ: 'UTC0' },
      timeoutMs: Math.max(1, Math.min(TABLE_TIMEOUT_MS, timeoutMs)),
    })
    if (ran.exit.code !== 0 || ran.timedOut || ran.truncated) return null
    const rows: ProcessRow[] = []
    for (const line of ran.stdout.split('\n')) {
      const row = parseTableLine(line)
      if (row !== null) rows.push(row)
    }
    return rows.length === 0 ? null : rows
  } catch {
    return null
  }
}

export type ReclaimDeps = {
  /** `<state folder>/passes`. */
  passesDir: string
  processes: ProcessPort
  now: () => number
  ownPid: number
  timeouts: Timeouts
  /** The temp location whose workspace folder is cleaned; the system's own unless a test names one. */
  tempParent?: string
  graceMs?: number
  /** The most time spent ending groups in all; `TOTAL_DEADLINE_MS` when omitted. */
  deadlineMs?: number
  /** Sends a signal to a whole process group; the real one is `signalGroup` below. */
  signalGroup?: (pgid: number, signal: NodeJS.Signals) => void
  /** Waits; the real one is a timer. */
  sleep?: (ms: number) => Promise<void>
  /** Whether a process id answers a signal-0 probe; the real one is `process.kill(pid, 0)`. */
  pidAnswers?: (pid: number) => boolean
}

/** Sends a signal to a whole process group; never to group 0, 1 or anything that is not a whole number above them. */
export function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return
  try {
    process.kill(-pgid, signal)
  } catch {
    // already gone
  }
}

/** Whether a process with this id answers a signal-0 probe (one that exists but is not ours answers too). */
export function realPidAnswers(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCodeOf(error) === 'EPERM'
  }
}

export async function reclaimKilledPasses(deps: ReclaimDeps): Promise<ReclaimReport> {
  const ledger = nodePassLedger({ dir: deps.passesDir, now: deps.now, servicePid: deps.ownPid })
  const stored = ledger.list()
  const tempParent = deps.tempParent ?? tmpdir()
  const send = deps.signalGroup ?? signalGroup
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const pidAnswers = deps.pidAnswers ?? realPidAnswers
  const report: ReclaimReport = { ...NOTHING_RECLAIMED, heldJobs: [], problems: [] }
  const owned = new Set<string>()
  const began = deps.now()
  let slept = 0
  const elapsed = (): number => Math.max(slept, deps.now() - began)
  const deadline = deps.deadlineMs ?? TOTAL_DEADLINE_MS

  const left = (): number => Math.max(0, deadline - elapsed())

  const table = stored.length === 0 ? [] : await readProcessTable(deps.processes, left())
  if (table === null) {
    report.problems.push(
      'the process table could not be read, so review processes a killed service left were not looked for',
    )
  }

  const keep = (note: PassNote): void => {
    const folder = workspaceFolderOf(note.folder, tempParent)
    if (folder !== null) owned.add(folder)
    report.kept++
    if (note.jobId !== null && !report.heldJobs.includes(note.jobId))
      report.heldJobs.push(note.jobId)
  }

  /** The groups of `pgids` that still have a member; all of them when the table cannot be read. */
  const stillThere = async (pgids: readonly number[]): Promise<number[]> => {
    // A table that cannot be read in the time left says the groups are still there.
    if (left() <= 0) return [...pgids]
    const rows = await readProcessTable(deps.processes, left())
    return rows === null ? [...pgids] : pgids.filter((g) => groupMembers(rows, g).length > 0)
  }
  const waitUntilGone = async (pgids: readonly number[], ms: number): Promise<number[]> => {
    const until = Math.min(elapsed() + ms, deadline)
    let left = await stillThere(pgids)
    while (left.length > 0 && elapsed() < until) {
      await sleep(POLL_MS)
      slept += POLL_MS
      left = await stillThere(left)
    }
    return left
  }

  const toEnd: { file: string; note: PassNote }[] = []
  for (const { file, note } of stored) {
    if (note === null) {
      // Not readable as a note: nothing says which group it was, so nothing is signalled.
      ledger.discard(file)
      report.cleared++
      continue
    }
    if (table === null) {
      keep(note)
      continue
    }
    const verdict = judgePass(note, table, {
      ownPid: deps.ownPid,
      bootAt: bootTimeOf(table),
      servicePidAnswers: pidAnswers(note.servicePid),
    })
    if (verdict.kind === 'service-alive') {
      keep(note)
    } else if (verdict.kind === 'end-group') {
      toEnd.push({ file, note })
    } else if (verdict.kind === 'no-leader') {
      // Nothing spends without its leader, and nothing proves the members are the pass's own: the note goes, the folder
      // is left to the age rule, and is not removed while the group has members.
      const folder = workspaceFolderOf(note.folder, tempParent)
      if (folder !== null) owned.add(folder)
      report.cleared++
      ledger.discard(file)
    } else {
      report.cleared++
      await settle(file, note)
    }
  }

  /** Removes a finished pass's folder and strikes its note out. */
  async function settle(file: string, note: PassNote): Promise<void> {
    try {
      if ((await removePassFolder(note.folder, tempParent)) === 'removed') report.foldersRemoved++
    } catch (error) {
      const folder = workspaceFolderOf(note.folder, tempParent)
      if (folder !== null) owned.add(folder)
      report.problems.push(
        `a leftover workspace folder could not be removed (${errorCodeOf(error)})`,
      )
    }
    ledger.discard(file)
  }

  if (toEnd.length > 0) {
    // Every group is asked to end at once and given one grace; what is left is killed and given one more wait.
    const groups = [...new Set(toEnd.map((t) => t.note.pgid))]
    for (const g of groups) send(g, 'SIGTERM')
    let remaining = await waitUntilGone(groups, deps.graceMs ?? END_GRACE_MS)
    if (remaining.length > 0) {
      for (const g of remaining) send(g, 'SIGKILL')
      remaining = await waitUntilGone(remaining, KILL_WAIT_MS)
    }
    for (const { file, note } of toEnd) {
      if (remaining.includes(note.pgid)) {
        keep(note)
        report.problems.push(
          `a review process a killed service left (group ${note.pgid}) would not end`,
        )
        continue
      }
      report.ended++
      await settle(file, note)
    }
  }

  const old = await removeOldWorkspaceFolders(
    owned,
    unownedFolderAgeMs(deps.timeouts),
    deps.now(),
    tempParent,
    MAX_OLD_FOLDERS_PER_START,
  )
  report.foldersRemoved += old.removed
  report.problems.push(...old.problems)
  return report
}

/**
 * `reclaimKilledPasses` that never rejects. When it fails part-way, nothing is known about the notes, so the job of every
 * note that can be read is held (not put back in the queue) and the failure is the report's one problem.
 */
export async function reclaimOrHold(deps: ReclaimDeps): Promise<ReclaimReport> {
  try {
    return await reclaimKilledPasses(deps)
  } catch (error) {
    const held: number[] = []
    try {
      const ledger = nodePassLedger({ dir: deps.passesDir, now: deps.now, servicePid: deps.ownPid })
      for (const { note } of ledger.list()) {
        if (note !== null && note.jobId !== null && !held.includes(note.jobId))
          held.push(note.jobId)
      }
    } catch {
      // the notes cannot be read either: nothing can be held
    }
    return {
      ...NOTHING_RECLAIMED,
      kept: held.length,
      heldJobs: held,
      problems: [`leftovers of a killed service could not be cleaned up (${errorCodeOf(error)})`],
    }
  }
}
