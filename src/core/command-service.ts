// `prowlet service install|remove`: put the background service in place (or repair it after Node
// or PRowlet moved), or take it out. The settings and history are never touched. The steps are in
// service.ts.
//
//   install  ─► the startup file (written if it differs) ─► loaded ─► look for life (below)
//   remove   ─► stopped ─► the startup file deleted
//
// `prowlet restart` is the restart step alone: a live installed service is restarted whatever version it
// is, then the same look for life runs. Nothing is written.
//
// Both are safe to repeat. A startup file PRowlet did not write is never replaced or deleted.
// Exit codes: 0 done; 1 refused or failed, with one stderr line saying why; 2 a usage error.

import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, usage } from './command-common.js'
import {
  confirmRunning,
  describeLiveness,
  installService,
  lingerNote,
  removeService,
  restartService,
} from './service.js'

const SYNOPSIS = 'service install|remove'
const RESTART_SYNOPSIS = 'restart'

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
  const { args, io, ports } = context
  if (args.length !== 0) return usage(context, RESTART_SYNOPSIS)
  const stop = (reason: string): number => {
    io.err(`prowlet: ${reason}\n`)
    return EXIT_FAILED
  }

  const since = ports.clock.now()
  const restarted = await restartService(ports)
  if (restarted.ok === false) return stop(restarted.reason)
  if (restarted.ok === 'foreground') {
    const held = describeLiveness({ kind: 'foreground', pid: restarted.pid }, ports.app.paths.log)
    io.out(`${held.line} Nothing was restarted.\n`)
    return EXIT_OK
  }
  io.out(`${restarted.message}\n`)
  const alive = describeLiveness(
    await confirmRunning(ports, since, { change: 'reloaded', kind: restarted.kind }),
    ports.app.paths.log,
  )
  if (!alive.ok) return stop(alive.line)
  io.out(`${alive.line}\n`)
  return EXIT_OK
}
