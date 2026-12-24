// `prowlet service install|remove`: put the background service in place (or repair it after Node
// or PRowlet moved), or take it out. The settings and history are never touched. The steps are in
// service.ts.
//
//   install  ─► the startup file (written if it differs) ─► loaded ─► look for life (below)
//   remove   ─► stopped ─► the startup file deleted
//
// `prowlet restart` restarts a live installed service whatever version it is, first rewriting its startup file
// when this PRowlet would write a different one, then waits for the new process. It never sets a service up.
//
// All three are safe to repeat. A startup file PRowlet did not write is never replaced or deleted.
// Exit codes: 0 done; 1 refused or failed, with one stderr line saying why; 2 a usage error.

import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, usage } from './command-common.js'
import { progress, shortReason, takePlain } from './progress.js'
import type { Progress } from './progress.js'
import {
  BOOTOUT_TIMEOUT_MS,
  confirmRunning,
  describeLiveness,
  installService,
  lingerNote,
  lookThat,
  removeService,
  restartService,
  waitForHeartbeat,
} from './service.js'
import type { Liveness } from './service.js'

const SYNOPSIS = 'service install|remove'
const RESTART_SYNOPSIS = 'restart'
const lookUnfinished = (liveness: Liveness): string =>
  `PRowlet was restarted, but its ${lookThat(liveness)}. Run \`prowlet status\` to see where it stands, or \`prowlet doctor\` to see why.`

export async function serviceCommand(context: CommandContext): Promise<number> {
  const { args, io, ports } = context
  if (args.length !== 1) return usage(context, SYNOPSIS)
  const say = (line: string): void => io.out(`${line}\n`)
  const stop = (reason: string): number => {
    io.err(`prowlet: ${reason}\n`)
    return EXIT_FAILED
  }

  if (args[0] === 'remove') {
    const removed = await removeService(ports)
    if (!removed.ok) return stop(removed.reason)
    say(removed.message)
    return EXIT_OK
  }

  const since = ports.clock.now()
  const installed = await installService(ports)
  if (!installed.ok) return stop(installed.reason)
  say(installed.message)
  const alive = describeLiveness(await confirmRunning(ports, since, installed), ports.app.paths.log)
  if (!alive.ok) return stop(alive.line)
  say(alive.line)
  const linger = await lingerNote(ports, installed.kind)
  if (linger !== null) say(linger)
  return EXIT_OK
}

export async function restartCommand(context: CommandContext): Promise<number> {
  const { io, ports } = context
  const { plain, args } = takePlain(context.args)
  if (args.length !== 0) return usage(context, RESTART_SYNOPSIS)
  const view = progress({
    io,
    clock: ports.clock,
    env: ports.setup.env,
    terminal: ports.live,
    plain,
    home: ports.setup.home,
  })
  let restarted = true
  try {
    view.begin('Restarting PRowlet', [
      {
        id: 'restart',
        name: 'Restart the service',
        why: 'It finishes what it is writing to GitHub first.',
        maxMs: BOOTOUT_TIMEOUT_MS,
      },
      {
        id: 'look',
        name: 'First look at GitHub',
        why: 'Reading which pull requests ask for you.',
        maxMs: ports.setup.heartbeat.waitMs,
      },
    ])
    const code = await restart(context, view, () => (restarted = false))
    view.end(code, restarted ? { title: 'PRowlet is back' } : {})
    return code
  } finally {
    view.dispose()
  }
}

async function restart(
  context: CommandContext,
  view: Progress,
  nothingToDo: () => void,
): Promise<number> {
  const { ports } = context
  const stop = (step: string, reason: string, advice?: string): number => {
    view.failed(step, shortReason(reason))
    view.error(`prowlet: ${reason}`, advice)
    return EXIT_FAILED
  }

  view.start('restart')
  const since = ports.clock.now()
  const restarted = await restartService(ports)
  if (restarted.ok === false) return stop('restart', restarted.reason, restarted.advice)
  if (restarted.ok === 'foreground') {
    const held = describeLiveness({ kind: 'foreground', pid: restarted.pid }, ports.app.paths.log)
    view.line(`${held.line} Nothing was restarted.`)
    nothingToDo()
    return EXIT_OK
  }
  const { message, note } = restarted
  if (view.live && note !== undefined) view.line(`${note}.`)
  else view.chatter(note === undefined ? message : `${message}. ${note}`)
  view.done('restart', 'restarted')
  view.start('look')
  const heartbeat = await waitForHeartbeat(ports, since)
  if (heartbeat.kind === 'none') {
    return stop(
      'look',
      `restarted, but it has not finished a check or claimed a review yet; check \`prowlet status\` and ${ports.app.paths.log}`,
      lookUnfinished(heartbeat),
    )
  }
  const alive = describeLiveness(heartbeat, ports.app.paths.log)
  if (!alive.ok) return stop('look', alive.line, lookUnfinished(heartbeat))
  view.chatter(alive.line)
  view.done('look', alive.line.replace(/^PRowlet (is |was )?/, ''))
  return EXIT_OK
}
