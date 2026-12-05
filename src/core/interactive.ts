// Deciding from a process table whether the owner has a Claude Code session open. Only process
// numbers, parent and group numbers and the program's own name are looked at: never another
// program's arguments or environment, which can hold secrets.
//
//   ps table ──parseProcessTable──► rows ──interactiveState(own)──► 'open' | 'closed'
//
// A `claude` counts as the owner's unless it is PRowlet's own: PRowlet's process or a process
// group it recorded, or any descendant of those (a review's `claude` and what it started).
// Any other `claude` counts, whatever it is doing: an editor's panel, a terminal session or a
// script all draw on the same seat, and from the table alone they cannot be told apart.

export type ProcInfo = {
  pid: number
  ppid: number
  pgid: number
  /** The program's name or path as the table prints it (never its arguments). */
  name: string
}

/** `unknown`: the table could not be read, so nothing can be said. */
export type InteractiveState = 'open' | 'closed' | 'unknown'

export type OwnProcesses = {
  /** The PRowlet process itself. */
  selfPid: number
  /** Further process ids PRowlet started and recorded. */
  pids?: ReadonlySet<number>
  /** Process groups PRowlet started and recorded (a review's `claude` leads its own group). */
  groups?: ReadonlySet<number>
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/

/**
 * Reads the output of `ps ax -o pid=,ppid=,pgid=,comm=`. Lines that do not fit are skipped; null
 * when no line does, which is how a `ps` that printed something else (an error, another format)
 * is told from a table.
 */
export function parseProcessTable(text: string): ProcInfo[] | null {
  const rows: ProcInfo[] = []
  for (const line of text.split('\n')) {
    const m = ROW.exec(line)
    if (m === null) continue
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), name: m[4] as string })
  }
  return rows.length === 0 ? null : rows
}

/**
 * Whether a table entry is Claude Code: a program called `claude`, or one inside the native
 * installer's `claude/versions/` folder, where the real binary sits behind the `claude` link.
 */
export function isClaudeProgram(name: string): boolean {
  const base = name.slice(name.lastIndexOf('/') + 1)
  return base === 'claude' || /(^|\/)claude\/versions\/[^/]+$/.test(name)
}

/**
 * The recorded ids that still mean what they did. Process numbers are reused, so a recorded
 * process id counts only while the table holds a `claude` under that number. A recorded group
 * counts while some process is still in it and its leader, if the table still has the leader, is a
 * `claude` (the system does not reuse a number while a group of that number has members, so a
 * group whose leader has gone cannot have been taken over). Anything else is dropped, and must not
 * make another program look like PRowlet's own.
 */
export function pruneOwn(
  table: readonly ProcInfo[],
  own: Pick<OwnProcesses, 'pids' | 'groups'>,
): { pids: Set<number>; groups: Set<number> } {
  const byPid = new Map(table.map((p) => [p.pid, p]))
  const pids = [...(own.pids ?? [])].filter((id) => {
    const proc = byPid.get(id)
    return proc !== undefined && isClaudeProgram(proc.name)
  })
  const groups = [...(own.groups ?? [])].filter((id) => {
    if (!table.some((p) => p.pgid === id)) return false
    const leader = byPid.get(id)
    return leader === undefined || isClaudeProgram(leader.name)
  })
  return { pids: new Set(pids), groups: new Set(groups) }
}

const MAX_DEPTH = 64

function isOwn(proc: ProcInfo, byPid: ReadonlyMap<number, ProcInfo>, own: OwnProcesses): boolean {
  if (own.groups?.has(proc.pgid) === true) return true
  let current: ProcInfo | undefined = proc
  const seen = new Set<number>()
  for (let depth = 0; current !== undefined && depth < MAX_DEPTH; depth++) {
    if (current.pid === own.selfPid || own.pids?.has(current.pid) === true) return true
    if (seen.has(current.pid)) return false
    seen.add(current.pid)
    current = byPid.get(current.ppid)
  }
  return false
}

export function interactiveState(
  table: readonly ProcInfo[],
  recorded: OwnProcesses,
): InteractiveState {
  const own = { selfPid: recorded.selfPid, ...pruneOwn(table, recorded) }
  const byPid = new Map(table.map((p) => [p.pid, p]))
  const open = table.some((p) => isClaudeProgram(p.name) && !isOwn(p, byPid, own))
  return open ? 'open' : 'closed'
}
