// The service checks of `doctor`: the startup file is there and PRowlet's, it is loaded, it points
// at the node and the `prowlet` command running now, its PATH finds the same `claude`, `gh` and
// `git` the shell does, the running process was started by this PRowlet, and the service is alive:
// it finished a watch pass in the last 15 minutes or has a review under way (claimed less than
// the longest a review can honestly take ago).
//
//   startup file ─► written by PRowlet? ─► loaded? ─► program paths ─► PATH ─► started by this
//     PRowlet? ─► alive (a recent pass, or a review under way)
//
// The file is read as text and only three facts are taken from it (the two program paths and the
// PATH value); nothing else in it is looked at or repeated.

import { STATE_UNREADABLE, result } from './doctor-types.js'
import type { CheckResult } from './doctor-types.js'
import { watchFailureDetail } from './history.js'
import type { Ports } from './ports.js'
import {
  configuredTimeouts,
  reviewLimitMs,
  EXIT_TIMEOUT_SECONDS,
  detectManager,
  isOurs,
  serviceFacts,
  serviceFile,
  servicePid,
  stableNodePath,
} from './service.js'
import type { ServiceKind } from './service.js'
import type { StateView } from './doctor-types.js'
import { NEWER_SCHEMA_CODE } from './watch-types.js'
import type { WatchState } from './watch-types.js'

/** A watch pass older than this means the service is not running, or the machine was asleep. */
export const HEARTBEAT_STALE_MS = 15 * 60_000

const REINSTALL = 'Run `prowlet service install`.'
const TOOLS = ['claude', 'gh', 'git'] as const

const unxml = (text: string): string =>
  text
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')

const unquote = (text: string): string =>
  text.replaceAll('%%', '%').replaceAll('\\"', '"').replaceAll('\\\\', '\\')

/** Whether a LaunchAgent file gives launchd at least `EXIT_TIMEOUT_SECONDS` between SIGTERM and SIGKILL. */
function hasExitTimeOut(text: string): boolean {
  const found = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(text)
  return found !== null && Number(found[1]) >= EXIT_TIMEOUT_SECONDS
}

type FileFacts = { nodePath: string; cliPath: string; path: string }

/** The two program paths and the PATH value a startup file holds; null when it is not in the shape `service install` writes. */
export function readStartupFile(kind: ServiceKind, text: string): FileFacts | null {
  if (kind === 'launchd') {
    const programs =
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>\s*<string>([^<]*)<\/string>/.exec(
        text,
      )
    const path = /<key>PATH<\/key>\s*<string>([^<]*)<\/string>/.exec(text)
    if (programs === null || path === null) return null
    return {
      nodePath: unxml(programs[1] as string),
      cliPath: unxml(programs[2] as string),
      path: unxml(path[1] as string),
    }
  }
  const programs = /^ExecStart="((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)" start$/m.exec(text)
  const path = /^Environment="PATH=((?:[^"\\]|\\.)*)"$/m.exec(text)
  if (programs === null || path === null) return null
  return {
    nodePath: unquote(programs[1] as string),
    cliPath: unquote(programs[2] as string),
    path: unquote(path[1] as string),
  }
}

/** Warns when the live process was started by another PRowlet (version, node or `prowlet` command) than this one; doctor never restarts it. */
async function versionCheck(
  ports: Pick<Ports, 'processes' | 'setup' | 'app' | 'clock' | 'sleeper'>,
  store: StateView,
): Promise<CheckResult[]> {
  const { setup } = ports
  let started
  try {
    started = store.getState().startedWith
  } catch {
    return []
  }
  if (started === null || started === undefined) return []
  const kind = (await detectManager(setup)).kind
  if (kind === 'none' || (await servicePid(ports, kind)) === null) return []
  const nodes = [setup.nodePath, await stableNodePath(setup)]
  const same =
    started.version === setup.version &&
    started.cliPath === setup.cliPath &&
    nodes.includes(started.nodePath)
  return [
    same
      ? result('service.version', 'ok', 'The running service was started by this PRowlet.')
      : result(
          'service.version',
          'warn',
          'The service is running an older PRowlet than this one.',
          'Run `prowlet service install` to restart it.',
        ),
  ]
}

/** `a`, `b` and `c`. */
const list = (items: string[]): string =>
  items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`

export async function serviceChecks(
  ports: Pick<Ports, 'processes' | 'setup' | 'app' | 'clock' | 'sleeper'>,
  store: StateView | null,
  openFailure: string | null = null,
  /** `[window] enabled` as config.toml says now; null when the file cannot be read. */
  windowEnabled: boolean | null = true,
): Promise<CheckResult[]> {
  const { setup } = ports
  const manager = await detectManager(setup)
  if (manager.kind === 'none') {
    return [
      result(
        'service.installed',
        'warn',
        `There is no background service on this machine: ${manager.why}.`,
        'Run it with `prowlet start` in a terminal, or `prowlet run --once` from cron.',
      ),
    ]
  }
  const facts = await serviceFacts(ports)
  if (facts.kind === 'absent' || facts.kind === 'unsupported' || facts.kind === 'unavailable') {
    return [
      result('service.installed', 'fail', 'The background service is not installed.', REINSTALL),
    ]
  }
  if (facts.kind === 'foreign') {
    return [
      result(
        'service.installed',
        'fail',
        "The service's startup file exists but PRowlet did not write it.",
        'Move it aside, then run `prowlet service install`.',
      ),
    ]
  }
  const out: CheckResult[] = [
    result('service.installed', 'ok', "The service's startup file is in place and is PRowlet's."),
    facts.loaded
      ? result('service.loaded', 'ok', 'The service is loaded.')
      : result('service.loaded', 'fail', 'The service is installed but not loaded.', REINSTALL),
  ]

  if (facts.loaded && store !== null) out.push(...(await versionCheck(ports, store)))

  let text: string | undefined
  try {
    text = await setup.files.read(serviceFile(setup, manager.kind))
  } catch {
    text = undefined
  }
  const file =
    text !== undefined && isOurs(text, manager.kind) ? readStartupFile(manager.kind, text) : null
  if (file === null) {
    out.push(
      result(
        'service.paths',
        'fail',
        "The service's startup file could not be read for its program paths.",
        REINSTALL,
      ),
    )
  } else {
    const nodes = [setup.nodePath, await stableNodePath(setup)]
    const wrong = [
      ...(nodes.includes(file.nodePath) ? [] : ['node']),
      ...(file.cliPath === setup.cliPath ? [] : ['the `prowlet` command']),
    ]
    out.push(
      wrong.length === 0
        ? result('service.paths', 'ok', 'The service points at this node and this `prowlet`.')
        : result(
            'service.paths',
            'fail',
            `The service points at a different ${wrong.join(' and ')} than the one running now.`,
            REINSTALL,
          ),
    )
    if (manager.kind === 'launchd' && !hasExitTimeOut(text ?? '')) {
      out.push(
        result(
          'service.stop_wait',
          'warn',
          `The service's startup file does not give macOS ${EXIT_TIMEOUT_SECONDS} seconds to finish a GitHub write when it stops the service, so a logout or restart can cut one short.`,
          REINSTALL,
        ),
      )
    }
    const here = setup.env['PATH'] ?? ''
    const differ: string[] = []
    const compared: string[] = []
    for (const name of TOOLS) {
      const mine = await setup.programs.find(name, here)
      if (mine === undefined) continue
      compared.push(`\`${name}\``)
      if ((await setup.programs.find(name, file.path)) !== mine) differ.push(`\`${name}\``)
    }
    out.push(
      compared.length === 0
        ? result(
            'service.path',
            'warn',
            "Your shell's PATH finds none of `claude`, `gh` and `git`, so the service's PATH was not compared.",
            null,
          )
        : differ.length === 0
          ? result(
              'service.path',
              'ok',
              `The service's PATH finds the same ${list(compared)} as your shell.`,
            )
          : result(
              'service.path',
              'fail',
              `The service's PATH finds ${differ.join(', ')} differently from your shell.`,
              REINSTALL,
            ),
    )
  }

  const now = ports.clock.now()
  let state: WatchState | undefined
  let reviewing = false
  let unreadable = false
  const reviewLimit = reviewLimitMs(await configuredTimeouts(ports.app))
  try {
    state = store?.getState()
    reviewing =
      store?.listJobs(['reviewing']).some((job) => now - job.updatedAt <= reviewLimit) ?? false
  } catch {
    unreadable = true
  }
  const last = state?.lastPassAt
  if (unreadable) {
    out.push(
      result(
        'service.heartbeat',
        'warn',
        'The last watch pass cannot be checked because the state database does not read.',
        null,
      ),
    )
  } else if (store === null && openFailure === STATE_UNREADABLE) {
    out.push(
      result(
        'service.heartbeat',
        'warn',
        'The last watch pass cannot be checked because the state database does not read.',
        null,
      ),
    )
  } else if (store === null && openFailure === NEWER_SCHEMA_CODE) {
    out.push(
      result(
        'service.heartbeat',
        'warn',
        'The last watch pass cannot be checked because the state database is from a newer PRowlet.',
        null,
      ),
    )
  } else if (store === null && openFailure !== null) {
    out.push(
      result(
        'service.heartbeat',
        'warn',
        `Could not open the state database (${openFailure}), so the last watch pass cannot be checked.`,
        'Check that the state folder is writable by you and that no other program holds the database, then run `prowlet doctor` again.',
      ),
    )
  } else if (store === null) {
    out.push(
      result(
        'service.heartbeat',
        'warn',
        'There is no state database yet, so the last watch pass cannot be checked.',
        'Run `prowlet init`, then `prowlet service install`.',
      ),
    )
  } else if (reviewing) {
    out.push(result('service.heartbeat', 'ok', 'The service is busy with a review.'))
  } else if (last === null || last === undefined) {
    out.push(
      result(
        'service.heartbeat',
        'warn',
        'The service has not finished a watch pass yet.',
        'Wait a minute and run `prowlet doctor` again; if it stays so, read the service log.',
      ),
    )
  } else if (now - last > HEARTBEAT_STALE_MS) {
    out.push(
      result(
        'service.heartbeat',
        'fail',
        'The last watch pass was more than 15 minutes ago.',
        'The service is not running, or the machine was asleep: wait a few minutes and run `prowlet doctor` again; if it is still stale, read the service log and run `prowlet service install`.',
      ),
    )
  } else if (state?.lastFailure != null) {
    out.push(
      result(
        'service.heartbeat',
        'fail',
        `The service's last watch pass failed: ${watchFailureDetail(state.lastFailure)}.`,
        'Fix that, then wait a few minutes and run `prowlet doctor` again; the service log has more.',
      ),
    )
  } else {
    out.push(
      result(
        'service.heartbeat',
        'ok',
        'The service finished a watch pass in the last 15 minutes.',
      ),
    )
  }
  const window = state?.windowStatus
  // The window line is a courtesy: with no status recorded the lock is not read, and a lock that cannot be read
  // leaves the line out instead of failing the whole check.
  const holder = window == null ? undefined : await ports.app.lock.inspect().catch(() => undefined)
  if (window != null && holder?.held === true && window.pid === holder.pid) {
    out.push(
      window.error === 'off'
        ? result(
            'service.window',
            'ok',
            windowEnabled === null
              ? 'The window was switched off when the service started; `config.toml` cannot be read, so whether it is on now is not known.'
              : windowEnabled
                ? `The window is off: it was switched off when the service started, and config.toml has it on now. Run \`prowlet service install\` to restart the service.`
                : 'The window is switched off (`[window] enabled = false`); that is a choice, not a problem.',
          )
        : window.error === null
          ? result(
              'service.window',
              'ok',
              windowEnabled === false
                ? `The window's local API listens on 127.0.0.1:${window.port}, but config.toml now has the window switched off. Run \`prowlet service install\` to restart the service and apply it.`
                : `The window's local API listens on 127.0.0.1:${window.port}.`,
            )
          : window.error === 'no_page'
            ? result(
                'service.window',
                'warn',
                'The window is unavailable: its page files are missing from this install.',
                'Reinstall PRowlet, then run `prowlet service install` to restart the service.',
              )
            : result(
                'service.window',
                'warn',
                window.error === 'in_use'
                  ? `The window is unavailable: port ${window.port} is in use by another program.`
                  : `The window is unavailable: the service could not listen on port ${window.port}.`,
                'Set window.port in config.toml to a free port (1024 to 65535), then run `prowlet service install` to restart the service.',
              ),
    )
  }
  return out
}
