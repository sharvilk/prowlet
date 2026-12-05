// Finds out whether the owner has a Claude Code session open, from `ps`, the process table and
// nothing else. `ps` is asked only for process, parent and group numbers and each program's name
// (`comm`); never `args` or the environment, which can carry secrets, and never `~/.claude`.
//
//   ps ax -o pid=,ppid=,pgid=,comm=  ──parseProcessTable──►  rows  ──interactiveState──►  open | closed
//   ps missing, failing or printing something else  ──────────────────────────────────►  unknown
//
// An unknown answer is the caller's to interpret (the setting `interactive_unknown`).

import type { InteractiveState, OwnProcesses } from '../core/interactive.js'
import { interactiveState, parseProcessTable } from '../core/interactive.js'
import type { ProcessPort } from '../core/ports.js'
import type { SessionDetector } from '../core/scheduling.js'

const PS_ARGS = ['ax', '-o', 'pid=,ppid=,pgid=,comm='] as const
const PS_FILES = ['/bin/ps', '/usr/bin/ps'] as const
const PS_TIMEOUT_MS = 5000

export function psSessionDetector(deps: {
  processes: ProcessPort
  /** PRowlet's own process id. */
  selfPid: number
  /** Process ids and groups PRowlet recorded for the reviews it started, read at each check. */
  own?: () => Pick<OwnProcesses, 'pids' | 'groups'>
  files?: readonly string[]
}): SessionDetector {
  return {
    async detect(): Promise<InteractiveState> {
      for (const file of deps.files ?? PS_FILES) {
        let ran
        try {
          ran = await deps.processes.run(file, PS_ARGS, {
            cwd: '/',
            env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
            timeoutMs: PS_TIMEOUT_MS,
          })
        } catch {
          continue // not at this path: try the next
        }
        if (ran.exit.code !== 0 || ran.timedOut || ran.truncated) return 'unknown'
        const table = parseProcessTable(ran.stdout)
        if (table === null) return 'unknown'
        return interactiveState(table, { selfPid: deps.selfPid, ...deps.own?.() })
      }
      return 'unknown'
    },
  }
}
