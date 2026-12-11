// `prowlet reset [--yes]`: start fresh. The history (the state database with its write-ahead and shared-memory files,
// and the service log) is moved into `<state folder>/backups/reset-<local time>/`; the settings, the GitHub sign-in
// and the repository clones stay. Nothing is deleted.
//
//   ask (terminal, unless --yes) ─► stop the background service (it stays installed) ─► take the single-instance lock
//        │                                                                                   │ held by a foreground PRowlet:
//        │ no / empty / not a terminal: nothing changes                                      │ nothing changes, one sentence
//        ▼                                                                                   ▼
//   read the pause switch ─► move the history aside ─► open a fresh database (its migrations run)
//        │                      │ a failed move puts back what moved   │ a failure puts the old history back
//        ▼                      ▼
//   set the pause switch the old database had ─► release the lock ─► start the service again, wait for its first check
//
// A fresh database is a first run: the pull requests already waiting become the backlog and none is reviewed on its
// own. Exit codes: 0 done (or declined); 1 refused or failed, with one stderr line saying why; 2 a usage error.

import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, lockFailureSentence, usage } from './command-common.js'
import { errorCodeOf } from './engineTypes.js'
import { describeLiveness, startService, stopService, waitForHeartbeat } from './service.js'
import type { ServiceKind } from './service.js'
import { localParts } from './zonedTime.js'

const SYNOPSIS = 'reset [--yes]'
const DATABASE = 'state.db'

const yes = (answer: string | null): boolean => /^\s*y(es)?\s*$/i.test(answer ?? '')
const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

/** `YYYYMMDD-HHMMSS` in the given time zone. */
function stampOf(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone)
  return `${pad(p.year, 4)}${pad(p.month)}${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`
}

const heldSentence = (pid: number): string =>
  `another PRowlet is running in this state folder (process ${pid}), so nothing was changed; stop it (press Ctrl-C in its terminal, or run \`kill ${pid}\`), then run \`prowlet reset\` again`

type Stopped = { kind: ServiceKind; file: string } | null

export async function resetCommand(context: CommandContext): Promise<number> {
  const { args, io, ports } = context
  const { app, setup } = ports
  let confirmed = false
  for (const arg of args) {
    if (arg !== '--yes') return usage(context, SYNOPSIS)
    confirmed = true
  }
  const say = (line: string): void => io.out(`${line}\n`)
  const stop = (reason: string): number => {
    io.err(`prowlet: ${reason}\n`)
    return EXIT_FAILED
  }

  let present: string[]
  try {
    present = await app.history.present()
  } catch (error) {
    return stop(`the state folder could not be read (${errorCodeOf(error)})`)
  }
  if (present.length === 0) {
    say(`Nothing to reset: ${app.paths.folder} holds no history yet.`)
    return EXIT_OK
  }

  const stamp = stampOf(ports.clock.now(), app.systemTimeZone())
  if (!confirmed) {
    if (!setup.terminal.interactive) {
      return stop(
        'reset changes your history and nothing asked about it: not at a terminal; add --yes',
      )
    }
    say("This moves PRowlet's history aside. Nothing is deleted.")
    say(`  moves   ${present.join(', ')}`)
    say(`  from    ${app.paths.folder}`)
    say(`  to      ${app.paths.folder}/backups/reset-${stamp}/`)
    say(
      '  stays   config.toml and its .bak files, clones/, the window token and everything else in that folder',
    )
    say(
      'Reviews stay paused if they are paused now, and a running background service is stopped and started again.',
    )
    say('Every pull request waiting for you becomes the backlog; none is reviewed until you ask.')
    if (!yes(await setup.terminal.ask('Reset? [y/N] '))) {
      say('Left everything as it was.')
      return EXIT_OK
    }
  }

  const stopped = await stopService(ports)
  if (stopped.ok === false) {
    return stop(`${stopped.reason}; nothing was moved; check \`prowlet status\``)
  }
  if (stopped.ok === 'foreground') return stop(heldSentence(stopped.pid))
  const serviceWas: Stopped = stopped.state === 'stopped' ? stopped : null

  /** Starts a service this command stopped; with `wait`, waits for its first check. */
  const bringBack = async (wait: boolean): Promise<{ line: string; ok: boolean }> => {
    if (serviceWas === null) {
      return {
        ok: true,
        line:
          stopped.state === 'idle'
            ? 'The background service is installed but was not running, and still is not (`prowlet service install` loads it).'
            : 'No background service is set up here, so none was stopped or started.',
      }
    }
    const since = ports.clock.now()
    const started = await startService(ports, serviceWas)
    if (!started.ok) {
      return {
        ok: false,
        line: `The background service is stopped (${started.reason}); \`prowlet service install\` starts it.`,
      }
    }
    if (!wait) return { ok: true, line: 'The background service is running again.' }
    const heartbeat = await waitForHeartbeat(ports, since)
    if (heartbeat.kind === 'none') {
      return {
        ok: false,
        line: `The background service was started but has not finished a check yet; check \`prowlet status\` and ${app.paths.log}.`,
      }
    }
    const alive = describeLiveness(heartbeat, app.paths.log)
    return {
      ok: alive.ok,
      line: `The background service was stopped and started again. ${alive.line}.`,
    }
  }

  let lock
  try {
    lock = await app.lock.acquire()
  } catch (error) {
    const back = await bringBack(false)
    return stop(`${lockFailureSentence(error)}; nothing was moved. ${back.line}`)
  }
  if (!lock.ok) {
    const back = await bringBack(false)
    return stop(`${heldSentence(lock.heldBy)}. ${back.line}`)
  }

  let result:
    | { ok: true; folder: string; moved: readonly string[]; paused: boolean }
    | { ok: false; sentence: string }
  try {
    result = await moveAndRenew(context, present.includes(DATABASE), stamp)
  } catch (error) {
    result = { ok: false, sentence: `failed unexpectedly (${errorCodeOf(error)})` }
  }
  let released = true
  try {
    await lock.release()
  } catch (error) {
    released = false
    io.err(`prowlet: the lock file could not be removed (${errorCodeOf(error)})\n`)
  }

  if (!result.ok) {
    const back = await bringBack(false)
    return stop(`${result.sentence}. ${back.line}`)
  }
  const back = await bringBack(true)
  say('Reset done. PRowlet starts from a clean history.')
  say(`  moved to   ${result.folder}/  (${result.moved.join(', ')})`)
  say('  deleted    nothing; delete that folder by hand when you no longer want the old history')
  say('  kept       config.toml and its .bak files, clones/, the window token')
  say(
    result.paused
      ? '  reviews    paused, as before; `prowlet resume` starts them'
      : '  reviews    not paused; pull requests already waiting are the backlog, `prowlet review <owner/repo#N>` asks for one',
  )
  say(`  service    ${back.line}`)
  if (!back.ok)
    return stop('the history was reset, but the background service is not running as it should')
  return released ? EXIT_OK : EXIT_FAILED
}

/** Reads the pause switch, moves the history aside and opens a fresh database that starts paused when the old one was. */
async function moveAndRenew(
  context: CommandContext,
  hadDatabase: boolean,
  stamp: string,
): Promise<
  | { ok: true; folder: string; moved: readonly string[]; paused: boolean }
  | { ok: false; sentence: string }
> {
  const { app } = context.ports
  let paused = false
  let pausedAt: number | null = null
  if (hadDatabase) {
    try {
      const old = await app.openStateReadOnly()
      try {
        const state = old.getState()
        paused = state.paused
        pausedAt = state.pausedAt
      } finally {
        old.close()
      }
    } catch (error) {
      return {
        ok: false,
        sentence: `the old state database could not be read to find out whether reviews are paused (${errorCodeOf(error)}), so nothing was moved`,
      }
    }
  }

  let moved
  try {
    moved = await app.history.moveAside(stamp)
  } catch (error) {
    const restored = (error as { restored?: unknown }).restored
    const where = (error as { folder?: unknown }).folder
    const folder = typeof where === 'string' ? where : 'the backup folder'
    return {
      ok: false,
      sentence: `the history could not be moved (${errorCodeOf(error)}); ${restored === false ? `some files could not be put back and are in ${folder}` : 'what was moved was put back and nothing changed'}`,
    }
  }

  try {
    const fresh = await app.openStore()
    try {
      if (paused) fresh.patchState({ paused: true, pausedAt })
    } finally {
      fresh.close()
    }
  } catch (error) {
    const back = await moved.undo().catch(() => false)
    return {
      ok: false,
      sentence: `a fresh state database could not be made (${errorCodeOf(error)}); ${back ? 'the old history was put back and nothing changed' : `the old history could not all be put back and is in ${moved.folder}`}`,
    }
  }
  return { ok: true, folder: moved.folder, moved: moved.moved, paused }
}
