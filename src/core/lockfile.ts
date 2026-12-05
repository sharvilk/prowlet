// One PRowlet process per state folder. The lock is a file holding the owner's process id and when
// that process started; whether a file left behind still means anything is decided here, from what
// the process table says about that id. Only the program's name and start time are looked at, never
// its arguments.
//
//   lock file ──parseLock──► { pid, started }          ps -p <pid> ──parseProbe──► { started, name } | none
//                                  └──────────── lockHolder ────────────┘
//                                       'live'  the process is there, is a PRowlet (node, prowlet, or MainThread for Node 24 on Linux),
//                                               and started when the lock says
//                                       'stale' anything else: no such process, another program, a
//                                               different start time, our own id from an earlier life,
//                                               or a file that is not a lock

export type LockRecord = { pid: number; started: string }

/** What the process table says about one process id. */
export type ProcessProbe = { started: string; name: string }

/**
 * The programs a running PRowlet appears as: the `prowlet` bin starts under Node. Node 24 on Linux names its main
 * thread `MainThread`, and Linux `ps -o comm=` prints that thread name instead of `node`.
 */
export const PROWLET_PROGRAMS: readonly string[] = ['node', 'prowlet', 'MainThread']

export function formatLock(record: LockRecord): string {
  return `${record.pid}\n${record.started}\n`
}

export function parseLock(text: string): LockRecord | null {
  const [first, second = ''] = text.split('\n')
  if (first === undefined || !/^[1-9][0-9]{0,9}$/.test(first)) return null
  return { pid: Number(first), started: second.trim() }
}

// `ps -p <pid> -o lstart=,comm=` prints `Tue Nov 25 10:00:00 2026 /opt/homebrew/bin/node`.
const PROBE = /^\s*([A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(\S.*?)\s*$/

export function parseProbe(text: string): ProcessProbe | null {
  const line = text.split('\n').find((l) => l.trim() !== '')
  const m = line === undefined ? null : PROBE.exec(line)
  if (m === null) return null
  return { started: (m[1] as string).replace(/ +/g, ' '), name: m[2] as string }
}

function baseName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1)
}

export function lockHolder(input: {
  record: LockRecord | null
  probe: ProcessProbe | null
  selfPid: number
}): 'live' | 'stale' {
  const { record, probe, selfPid } = input
  if (record === null || probe === null || record.pid === selfPid) return 'stale'
  if (!PROWLET_PROGRAMS.includes(baseName(probe.name))) return 'stale'
  if (record.started !== '' && record.started !== probe.started) return 'stale'
  return 'live'
}

/** Thrown when the lock file kept changing under a starter and it gave up. */
export class LockError extends Error {
  override name = 'LockError'
}

/** The single-instance lock, as the commands see it. */
export type LockPort = {
  /** Takes the lock, replacing a stale one; `heldBy` is the process that has it otherwise. */
  acquire(): Promise<{ ok: true; release(): Promise<void> } | { ok: false; heldBy: number }>
  /** Whether a live PRowlet holds the lock, without taking it. */
  inspect(): Promise<{ held: false } | { held: true; pid: number }>
}
