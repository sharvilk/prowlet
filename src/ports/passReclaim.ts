// What a start does about the runs a killed service left (the rules are in core/passRecovery.ts). It runs before any review
// starts, so a requeued review never starts beside the `claude` the old one left running.
//
//   passes/*.json ──► process table (`ps`) ──► judgePass ──► end the group (SIGTERM, grace, SIGKILL) ─► remove its folder ─► strike the note
//   workspace folders no note owns, older than the longest pass ────────────────────────────────────► removed
//
// Nothing is signalled unless a note PRowlet wrote names the group, the service that wrote it is gone, and the group's
// leader (when it is there) started when the pass did. When the process table cannot be read nothing is ended and the notes
// stay for the next start.

import { tmpdir } from 'node:os'

import { NOTHING_RECLAIMED, groupMembers, judgePass, longestPassMs } from '../core/passRecovery.js'
import type { ProcessRow, ReclaimReport } from '../core/passRecovery.js'
import type { ProcessPort } from '../core/ports.js'
import type { Timeouts } from '../core/giveUp.js'
import { errorCodeOf } from '../core/engineTypes.js'
import { nodePassLedger } from './passLedger.js'
import { END_GRACE_MS } from './process.js'
import { removeOldWorkspaceFolders, removePassFolder, workspaceFolderOf } from './workspace.js'

const TABLE_TIMEOUT_MS = 10_000
const POLL_MS = 250
/** After SIGKILL, how long a group may take to disappear before it is reported as stuck. */
const KILL_WAIT_MS = 3_000

/** Reads one line of `ps -o pid=,pgid=,lstart=`: `  123  123 Mon Dec 21 10:00:00 2026`. */
export function parseTableLine(line: string): ProcessRow | null {
  const match = /^\s*(\d+)\s+(\d+)\s+\S+\s+(\S+)\s+(\d+)\s+(\d{2}:\d{2}:\d{2})\s+(\d{4})\s*$/.exec(
    line,
  )
  if (match === null) return null
  const [, pid, pgid, month, day, time, year] = match
  const startedAt = new Date(`${month} ${day}, ${year} ${time}`).getTime()
  if (!Number.isFinite(startedAt)) return null
  return { pid: Number(pid), pgid: Number(pgid), startedAt }
}

/** Every process on the machine with its group and start; null when `ps` could not be read. */
export async function readProcessTable(processes: ProcessPort): Promise<ProcessRow[] | null> {
  try {
    const ran = await processes.run('ps', ['-ax', '-o', 'pid=,pgid=,lstart='], {
      cwd: '/',
      // `ps` prints the start in the time zone it is run in, and the text is read in this process's: both get the same.
      env: { LC_ALL: 'C', PATH: '/bin:/usr/bin', TZ: process.env['TZ'] },
      timeoutMs: TABLE_TIMEOUT_MS,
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
  /** Sends a signal to a whole process group; the real one is `process.kill(-pgid, signal)`. */
  signalGroup?: (pgid: number, signal: NodeJS.Signals) => void
  /** Waits; the real one is a timer. */
  sleep?: (ms: number) => Promise<void>
}

function realSignalGroup(pgid: number, signal: NodeJS.Signals): void {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return
  try {
    process.kill(-pgid, signal)
  } catch {
    // already gone
  }
}

export async function reclaimKilledPasses(deps: ReclaimDeps): Promise<ReclaimReport> {
  const ledger = nodePassLedger({ dir: deps.passesDir, now: deps.now, servicePid: deps.ownPid })
  const stored = ledger.list()
  const tempParent = deps.tempParent ?? tmpdir()
  const signalGroup = deps.signalGroup ?? realSignalGroup
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const report: ReclaimReport = { ...NOTHING_RECLAIMED, problems: [] }
  const owned = new Set<string>()

  const table = stored.length === 0 ? [] : await readProcessTable(deps.processes)
  if (table === null) {
    report.problems.push(
      'the process table could not be read, so review processes a killed service left were not looked for',
    )
  }

  /** Ends a group; true once nothing runs in it. */
  const endGroup = async (pgid: number): Promise<boolean> => {
    const gone = async (): Promise<boolean> => {
      const rows = await readProcessTable(deps.processes)
      return rows !== null && groupMembers(rows, pgid).length === 0
    }
    const waitFor = async (ms: number): Promise<boolean> => {
      for (let waited = 0; waited < ms; waited += POLL_MS) {
        await sleep(POLL_MS)
        if (await gone()) return true
      }
      return gone()
    }
    signalGroup(pgid, 'SIGTERM')
    if (await waitFor(deps.graceMs ?? END_GRACE_MS)) return true
    signalGroup(pgid, 'SIGKILL')
    return waitFor(KILL_WAIT_MS)
  }

  for (const { file, note } of stored) {
    if (note === null) {
      // Not readable as a note: nothing says which group it was, so nothing is signalled; the file only counts against the folder.
      ledger.discard(file)
      report.cleared++
      continue
    }
    if (table === null) {
      const held = workspaceFolderOf(note.folder, tempParent)
      if (held !== null) owned.add(held)
      report.kept++
      continue
    }
    const verdict = judgePass(note, table, deps.ownPid)
    const folder = workspaceFolderOf(note.folder, tempParent)
    if (verdict.kind === 'service-alive') {
      if (folder !== null) owned.add(folder)
      report.kept++
      continue
    }
    if (verdict.kind === 'end-group') {
      if (!(await endGroup(note.pgid))) {
        if (folder !== null) owned.add(folder)
        report.kept++
        report.problems.push(
          `a review process a killed service left (group ${note.pgid}) would not end`,
        )
        continue
      }
      report.ended++
    } else report.cleared++
    try {
      if ((await removePassFolder(note.folder, tempParent)) === 'removed') report.foldersRemoved++
    } catch (error) {
      if (folder !== null) owned.add(folder)
      report.problems.push(
        `a leftover workspace folder could not be removed (${errorCodeOf(error)})`,
      )
    }
    ledger.discard(file)
  }

  const old = await removeOldWorkspaceFolders(
    owned,
    longestPassMs(deps.timeouts),
    deps.now(),
    tempParent,
  )
  report.foldersRemoved += old.removed
  report.problems.push(...old.problems)
  return report
}
