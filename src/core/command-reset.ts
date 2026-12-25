// `prowlet reset [--yes]`: start fresh. The history (the state database with its write-ahead and shared-memory files,
// and the service log) is moved into `<state folder>/backups/reset-<local time>/`; the settings, the GitHub sign-in
// and the repository clones stay. Nothing is deleted. What the owner switched (pause, approvals off) and what keeps
// an approval of PRowlet's own watched (its rows, the repository pins) is copied into the fresh database.
//
//   ask (terminal, unless --yes) ─► stop the background service (it stays installed) ─► take the single-instance lock
//        │ no / empty / not a terminal: nothing changes                    │ held by a foreground PRowlet: nothing changes
//        ▼                                                                  ▼
//   open the old database under the lock ─► the service's start-up recovery ─► WAL checkpoint ─► read the switches and the
//        │                                                  rows of every approval that may be on GitHub, and every approval record
//        │ cannot be opened, recovered, checkpointed or listed: nothing changes
//        │ empty, newer or damaged (also found during the recovery): go on, fresh and paused, approvals off, nothing carried
//        ▼
//   move the history aside ─► open a fresh database (its migrations run) ─► switches ─► copy the approvals' rows
//        │ a failed move puts back what moved   │ any failure puts the old history back, nothing changes
//        ▼
//   release the lock ─► start the service again (stop signals are held until it has started) ─► wait for its first check
//
// A stop signal that arrives before anything has moved cancels the reset: nothing moves, the service is started again and
// the command exits with the signal's code. One that arrives later is held until the service has started.
//
// A fresh database is a first run: the pull requests already waiting become the backlog and none is reviewed on its
// own. Exit codes: 0 done (or declined); 1 refused or failed, with one stderr line saying why; 2 a usage error.

import type { CommandContext } from './commands.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_SIGHUP,
  EXIT_SIGINT,
  EXIT_SIGTERM,
  lockFailureSentence,
  usage,
} from './command-common.js'
import { releaseInterruptedReviews } from './command-turn.js'
import { progress, shortReason, takePlain } from './progress.js'
import type { Progress, StepSpec } from './progress.js'
import { resolveConfig } from './config.js'
import { errorCodeOf } from './engineTypes.js'
import type { CarriedSwitches, OldHistory, StartOptions, UnrecordedApproval } from './ports.js'
import {
  BOOTOUT_TIMEOUT_MS,
  describeLiveness,
  recoverService,
  startService,
  stopService,
  waitForHeartbeat,
} from './service.js'
import type { Recovery, ServiceKind } from './service.js'
import { INITIAL_WATCH_STATE } from './watch-types.js'
import { localParts } from './zonedTime.js'

const SYNOPSIS = 'reset [--yes]'

const yes = (answer: string | null): boolean => /^\s*y(es)?\s*$/i.test(answer ?? '')
const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

/** `YYYYMMDD-HHMMSS` in the given time zone. */
function stampOf(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone)
  return `${pad(p.year, 4)}${pad(p.month)}${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`
}

const heldSentence = (pid: number): string =>
  `another PRowlet is running in this state folder (process ${pid}), so nothing was changed; stop it (press Ctrl-C in its terminal, or run \`kill ${pid}\`), then run \`prowlet reset\` again`

const stillExitingSentence = (pid: number): string =>
  `the background service was stopped but its process (${pid}) still holds the lock and has not exited yet, so nothing was moved; wait a minute for it to finish, then run \`prowlet reset\` again`

const heldAdvice = (pid: number): string =>
  `Another PRowlet is running in this state folder, as process ${pid}, so nothing was changed. Stop it with Ctrl-C in its terminal, then run \`prowlet reset\` again.`

const STILL_EXITING_ADVICE =
  'The background service was stopped but has not exited yet, so nothing was moved. Wait a minute, then run `prowlet reset` again.'

const linkSentence = (path: string): string =>
  `${path} is a symbolic link, and reset does not move links, so nothing was moved; replace it with the real file or folder, then run \`prowlet reset\` again`

const stoppedAdvice = (advice: string | undefined): string =>
  advice ?? 'Run `prowlet service install` to start the background service.'

const RECOVERY_LINE: Record<Exclude<Recovery['state'], 'start_failed'>, string> = {
  running: 'The background service is still running.',
  started: 'The background service is running again.',
  stopping:
    'The background service is still stopping and may end up stopped: when `prowlet status` shows it stopped, run `prowlet service install`.',
}

type Stopped = { kind: ServiceKind; file: string } | null

type Renewed =
  | {
      ok: true
      folder: string
      moved: readonly string[]
      paused: boolean
      pausedFor: CarriedSwitches['pausedFor']
      approvalsOff: boolean
      requestChangesOff: boolean
      kept: number
      /** How many requests for changes of PRowlet's own stood and were carried over. */
      requests: number
      pins: number
      flagged: string[]
      /** Pull requests whose interrupted approval could not be watched: the closed ones came across with their notice. */
      unwatched: UnrecordedApproval[]
      unreadable: 'empty' | 'corrupt' | 'newer' | null
    }
  | { ok: false; sentence: string; advice: string; stuck: boolean; cancelled?: true }

export async function resetCommand(context: CommandContext): Promise<number> {
  const { io, ports } = context
  const { app, setup } = ports
  const { plain, args } = takePlain(context.args)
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
    const path = (error as { path?: unknown }).path
    if (typeof path === 'string') return stop(linkSentence(path))
    return stop(`the state folder could not be read (${errorCodeOf(error)})`)
  }
  if (present.length === 0) {
    say(`Nothing to reset: ${app.paths.folder} holds no history yet.`)
    return EXIT_OK
  }

  if (!confirmed) {
    if (!setup.terminal.interactive) {
      return stop(
        'reset changes your history and nothing asked about it: not at a terminal; add --yes',
      )
    }
    say("This moves PRowlet's history aside. Nothing is deleted.")
    say(`  moves   ${present.join(', ')}`)
    say(`  from    ${app.paths.folder}`)
    say(`  to      ${app.paths.folder}/backups/reset-<the time of the reset>/`)
    say(
      '  stays   config.toml and its .bak files, clones/, the window token and everything else in that folder',
    )
    say(
      '  carried over   the pause switch, the approvals switch, the repository pins, and the records that keep each approval or request for changes PRowlet posted on a pull request still watched (for a request, also the record of the review that wrote it and your live dismissals of that pull request)',
    )
    say('A running background service is stopped for a moment and started again.')
    say('Every pull request waiting for you becomes the backlog; none is reviewed until you ask.')
    if (!yes(await setup.terminal.ask('Reset? [y/N] '))) {
      say('Left everything as it was.')
      return EXIT_OK
    }
  }

  const signals: string[] = []
  const unsubscribe = ports.signals.subscribe((signal) => {
    signals.push(signal)
  })
  let released = false
  const held: Held = {
    signals,
    reported: false,
    release: () => {
      if (released) return
      released = true
      unsubscribe()
    },
  }
  const view = progress({
    io,
    clock: ports.clock,
    env: setup.env,
    terminal: ports.live,
    plain,
    home: setup.home,
  })
  // on a terminal, whatever is printed while the list is up follows it
  const beside: CommandContext = view.live
    ? {
        ...context,
        io: {
          out: (text) => view.line(text.replace(/\n$/, '')),
          err: (text) => view.error(text.replace(/\n$/, '')),
        },
      }
    : context
  let code: number
  try {
    view.begin('Resetting PRowlet', resetSteps(setup.heartbeat.waitMs))
    code = await carryOut(beside, held, view)
    view.end(code, { title: 'PRowlet starts fresh' })
  } finally {
    view.dispose()
    held.release()
  }
  const signal = signals[0]
  if (signal === undefined || held.reported) return code
  io.err(
    code === EXIT_OK
      ? `prowlet: ${signal} was received while the reset ran; the reset was finished first\n`
      : `prowlet: ${signal} was received while the reset ran; it was held until the end, and the lines above say what state the files and the service are in\n`,
  )
  return code === EXIT_OK ? (SIGNAL_CODES[signal] ?? EXIT_FAILED) : code
}

function resetSteps(firstCheckMs: number): StepSpec[] {
  return [
    {
      id: 'stop',
      name: 'Stop the service',
      why: 'It finishes what it is writing to GitHub first.',
      maxMs: BOOTOUT_TIMEOUT_MS,
    },
    { id: 'move', name: 'Move the history aside' },
    { id: 'start', name: 'Start it again' },
    {
      id: 'look',
      name: 'First look at GitHub',
      why: 'Reading which pull requests ask for you.',
      maxMs: firstCheckMs,
    },
  ]
}

/** The stop signals caught from the stop on, and when to stop catching them. */
type Held = {
  signals: string[]
  /** Set when the cancelled path already said so. */
  reported: boolean
  release(): void
}

const SIGNAL_CODES: Record<string, number> = {
  SIGINT: EXIT_SIGINT,
  SIGTERM: EXIT_SIGTERM,
  SIGHUP: EXIT_SIGHUP,
}

/** Everything from the stop to the start: no stop signal ends it part-way (the caller holds them). */
async function carryOut(context: CommandContext, held: Held, view: Progress): Promise<number> {
  const { io } = context
  const { app } = context.ports
  const ports = context.ports
  // the service manager's tools lead their own process group, so a Ctrl-C or a hang-up in the terminal reaches only this command, which holds it
  const tools = {
    ...ports,
    processes: {
      run: (file: string, args: readonly string[], options: StartOptions) =>
        ports.processes.run(file, args, { ...options, group: true }),
    },
  }
  const say = (line: string): void => io.out(`${line}\n`)
  const stop = (reason: string, advice: string): number => {
    view.error(`prowlet: ${reason}`, advice)
    return EXIT_FAILED
  }

  view.start('stop')
  const stopped = await stopService(tools, {
    onStop: () =>
      view.chatter(
        'Stopping the background service; it first finishes any GitHub write it is in the middle of, which can take a few minutes...',
      ),
  })
  if (stopped.ok === false) {
    view.failed('stop', shortReason(stopped.reason))
    const advice = stopped.advice ?? `${stopped.reason}.`
    if (stopped.issued === undefined) {
      return stop(`${stopped.reason}; nothing was moved`, `${advice} Nothing was moved.`)
    }
    const back = await recoverService(tools, stopped.issued)
    const [line, said] =
      back.state === 'start_failed'
        ? [
            `The background service is stopped (${back.reason}); \`prowlet service install\` starts it.`,
            stoppedAdvice(back.advice),
          ]
        : [RECOVERY_LINE[back.state], RECOVERY_LINE[back.state]]
    return stop(
      `${stopped.reason}; nothing was moved. ${line}`,
      `${advice} Nothing was moved. ${said}`,
    )
  }
  if (stopped.ok === 'foreground') {
    view.failed('stop', 'another PRowlet is running')
    return stop(heldSentence(stopped.pid), heldAdvice(stopped.pid))
  }
  const serviceWas: Stopped = stopped.state === 'stopped' ? stopped : null
  view.done(
    'stop',
    stopped.state === 'stopped'
      ? 'stopped'
      : stopped.state === 'idle'
        ? 'was not running'
        : 'none set up here',
  )

  /** Starts a service this command stopped; with `wait`, waits for its first check. */
  const bringBack = async (
    wait: boolean,
  ): Promise<{ line: string; advice?: string; ok: boolean }> => {
    if (serviceWas === null) {
      view.done('start', 'not needed')
      view.done('look', 'not needed')
      return {
        ok: true,
        line:
          stopped.state === 'idle'
            ? 'The background service is installed but was not running, and still is not (`prowlet service install` loads it).'
            : 'No background service is set up here, so none was stopped or started.',
        ...(stopped.state === 'idle'
          ? {
              advice:
                'The background service was not running, and still is not. Run `prowlet service install` to load it.',
            }
          : {}),
      }
    }
    view.chatter('Starting the background service again...')
    view.start('start')
    const since = ports.clock.now()
    const started = await startService(tools, serviceWas)
    held.release()
    if (!started.ok) {
      view.failed('start', shortReason(started.reason))
      return {
        ok: false,
        line: `The background service is stopped (${started.reason}); \`prowlet service install\` starts it.`,
        advice: stoppedAdvice(started.advice),
      }
    }
    view.done('start', 'running')
    if (!wait) return { ok: true, line: 'The background service is running again.' }
    view.start('look')
    view.chatter(
      `Waiting up to ${Math.round(ports.setup.heartbeat.waitMs / 1000)} seconds for its first check...`,
    )
    const heartbeat = await waitForHeartbeat(ports, since)
    if (heartbeat.kind === 'none') {
      view.failed('look', 'no check finished yet')
      return {
        ok: false,
        line: `The background service was started but has not finished a check yet; check \`prowlet status\` and ${app.paths.log}.`,
      }
    }
    const alive = describeLiveness(heartbeat, app.paths.log)
    if (alive.ok) view.done('look', alive.line.replace(/^PRowlet (is |was )?/, ''))
    else view.failed('look', shortReason(alive.line))
    return {
      ok: alive.ok,
      line: `The background service was stopped and started again. ${alive.line}.`,
    }
  }

  const cancel = async (): Promise<number> => {
    const signal = held.signals[0] ?? ''
    view.failed('move', 'cancelled; nothing was moved')
    const back = await bringBack(false)
    held.reported = true
    const said = `${signal} was received before anything was moved, so nothing was moved.`
    view.error(`prowlet: ${said} ${back.line}`, `${said} ${back.advice ?? back.line}`)
    return SIGNAL_CODES[signal] ?? EXIT_FAILED
  }
  if (held.signals.length > 0) return cancel()

  /** A failure at the move: the old service is started again, and both are told. */
  const unmoved = async (reason: string, advice: string, joint: string): Promise<number> => {
    const back = await bringBack(false)
    return stop(`${reason}${joint}${back.line}`, `${advice} ${back.advice ?? back.line}`)
  }

  let lock
  try {
    lock = await app.lock.acquire()
  } catch (error) {
    view.failed('move', shortReason(lockFailureSentence(error)))
    return unmoved(
      `${lockFailureSentence(error)}; nothing was moved`,
      `PRowlet could not take its lock in ${app.paths.folder}, so nothing was moved. Check that you can write to that folder, then run \`prowlet reset\` again.`,
      '. ',
    )
  }
  if (!lock.ok) {
    view.failed('move', 'another PRowlet holds the lock')
    return serviceWas === null
      ? unmoved(heldSentence(lock.heldBy), heldAdvice(lock.heldBy), '. ')
      : unmoved(stillExitingSentence(lock.heldBy), STILL_EXITING_ADVICE, '. ')
  }

  view.start('move')
  let result: Renewed
  try {
    result = await moveAndRenew(context, view, serviceWas !== null, () => held.signals[0])
  } catch (error) {
    result = {
      ok: false,
      sentence: `failed unexpectedly (${errorCodeOf(error)})`,
      advice: 'The reset failed unexpectedly. Run `prowlet doctor` to see where things stand.',
      stuck: false,
    }
  }
  let released = true
  try {
    await lock.release()
  } catch (error) {
    released = false
    view.error(
      `prowlet: the lock file could not be removed (${errorCodeOf(error)})`,
      'PRowlet could not remove its lock file. Run `prowlet doctor` to check that all is well.',
    )
  }

  if (!result.ok) {
    if (result.cancelled) return cancel()
    view.failed('move', shortReason(result.sentence))
    if (result.stuck) {
      const note = serviceWas === null ? '' : 'The background service was not started'
      return stop(
        `${result.sentence}${note === '' ? '' : `. ${note}`}`,
        `${result.advice}${note === '' ? '' : ` ${note}.`}`,
      )
    }
    return unmoved(result.sentence, result.advice, '. ')
  }
  view.done('move', 'kept in backups/')
  const back = await bringBack(true)
  say('Reset done. PRowlet starts from a clean history.')
  say(`  moved to   ${result.folder}/  (${result.moved.join(', ')})`)
  say('  deleted    nothing; delete that folder by hand when you no longer want the old history')
  say(
    `  kept       config.toml and its .bak files, clones/, the window token${result.pins > 0 ? `, ${result.pins} repository pin${result.pins === 1 ? '' : 's'}` : ''}`,
  )
  if (result.unreadable !== null) {
    say(
      `  old state  could not be read (${result.unreadable}), so nothing was carried over and no approval or request for changes of PRowlet's is being watched; the old files are in the backup folder`,
    )
    say(
      '  reviews    paused, approving and requesting changes off until you have looked; `prowlet resume`, `prowlet approvals on` and `prowlet request-changes on` undo that',
    )
  } else {
    say(
      result.kept === 0
        ? "  approvals  none of PRowlet's approvals was standing, so none needs watching"
        : `  approvals  kept watching ${result.kept} approval${result.kept === 1 ? '' : 's'} PRowlet posted; a new commit still takes each back`,
    )
    if (result.requests > 0) {
      say(
        `  requests   kept watching ${result.requests} request${result.requests === 1 ? '' : 's'} for changes PRowlet made; each is taken back when its pull request closes or a review shows the problems gone`,
      )
    }
    say(
      result.paused
        ? result.pausedFor === 'usage-limit'
          ? '  reviews    paused by a usage limit, as before; `prowlet resume` starts them'
          : '  reviews    paused, as before; `prowlet resume` starts them'
        : '  reviews    not paused; pull requests already waiting are the backlog, `prowlet review <owner/repo#N>` asks for one',
    )
    if (result.approvalsOff) {
      say('  approving  off, as before; `prowlet approvals on` turns it on')
    }
    if (result.requestChangesOff) {
      say(
        '  requests   requesting changes is off, as before; `prowlet request-changes on` turns it on',
      )
    }
    for (const { pull, head, closed, notified } of result.unwatched) {
      const carried = !closed
        ? 'the review could not be closed, so no notice was written; it carries over only if it is a re-asked review on a standing pull request, and then the next start finishes it as watched'
        : notified
          ? 'its needs-you notice carries over'
          : 'its job carries over, but no notice could be written'
      say(
        `  UNWATCHED  ${pull}: a review that may have approved commit ${head} was interrupted and PRowlet cannot watch that approval; ${carried}. Open the pull request: if PRowlet's approval is there and the code has changed since that commit, dismiss it on GitHub`,
      )
    }
    for (const pull of result.flagged) {
      say(
        `  checking   ${pull}: a review that may have approved it was interrupted; PRowlet is looking for that approval on GitHub`,
      )
    }
  }
  say(`  service    ${back.line}`)
  if (!back.ok) {
    return stop(
      `the reset is DONE and must not be run again; the background service is not running as it should (see above): check \`prowlet status\` and ${app.paths.log}. Exit status 1 only tells a script that the service is not up`,
      'The reset is done, so do not run it again. The background service is not running as it should. Run `prowlet status` to see where it stands, or `prowlet doctor` to see why.',
    )
  }
  return released ? EXIT_OK : EXIT_FAILED
}

/** Only what differs from a database that was never used, so a reset with nothing to carry writes nothing. */
function changedFromStart(switches: Partial<CarriedSwitches>): Partial<CarriedSwitches> {
  return Object.fromEntries(
    Object.entries(switches).filter(
      ([key, value]) =>
        JSON.stringify(value) !== JSON.stringify(INITIAL_WATCH_STATE[key as keyof CarriedSwitches]),
    ),
  )
}

const UNREADABLE_CARRY = (now: number): Partial<CarriedSwitches> => ({
  paused: true,
  pausedAt: now,
  pausedFor: null,
  approvalsOff: true,
  requestChangesOff: true,
})

/** Reads the old database, moves the history aside, opens a fresh database with the switches and copies the standing approvals. */
async function moveAndRenew(
  context: CommandContext,
  view: Progress,
  hadService: boolean,
  signalled: () => string | undefined,
): Promise<Renewed> {
  const { app, clock } = context.ports
  const config = { schedule: { timeZone: await recoveryZone(context) } }
  const flagged: string[] = []
  const old: OldHistory = await app.history.readOld((store) => {
    const known = new Set(
      store.listApprovalHolds(null, Number.MAX_SAFE_INTEGER).map((h) => h.jobId),
    )
    const unrecorded = releaseInterruptedReviews({ config, store, context })
    for (const hold of store.listApprovalHolds(null, Number.MAX_SAFE_INTEGER)) {
      if (!known.has(hold.jobId)) flagged.push(`${hold.repo}#${hold.number}`)
    }
    return unrecorded
  })
  if (old.kind === 'failed') {
    const why: Record<typeof old.step, string> = {
      open: `the old state database could not be opened (${old.code}), so nothing was moved; if another program has it open or it is not yours, deal with that and run \`prowlet reset\` again`,
      recovery: `the old state database's interrupted reviews could not be settled (${old.code}), so nothing was moved`,
      checkpoint: `the old state database could not be checkpointed (${old.code}), so nothing was moved; close whatever has it open and run \`prowlet reset\` again`,
      approvals: `the old state database's approvals could not be listed (${old.code}), so nothing was moved`,
    }
    const said: Record<typeof old.step, string> = {
      open: 'PRowlet could not open its old history, so nothing was moved. Close any program that has it open, then run `prowlet reset` again.',
      recovery:
        'PRowlet could not settle the reviews that were interrupted, so nothing was moved. Run `prowlet doctor` to see why.',
      checkpoint:
        'PRowlet could not save its old history to disk, so nothing was moved. Close any program that has it open, then run `prowlet reset` again.',
      approvals:
        'PRowlet could not read its own approvals, so nothing was moved. Run `prowlet doctor` to see why.',
    }
    return { ok: false, stuck: false, sentence: why[old.step], advice: said[old.step] }
  }

  if (signalled() !== undefined) {
    return {
      ok: false,
      stuck: false,
      cancelled: true,
      sentence: 'a stop signal arrived',
      advice: 'A stop signal arrived.',
    }
  }
  view.chatter('Moving the history aside...')
  let moved
  try {
    moved = await app.history.moveAside(stampOf(clock.now(), app.systemTimeZone()))
  } catch (error) {
    const path = (error as { path?: unknown }).path
    if (typeof path === 'string') {
      return {
        ok: false,
        stuck: false,
        sentence: linkSentence(path),
        advice: `${path} is a link, and reset does not move links, so nothing was moved. Replace it with the real file or folder, then run \`prowlet reset\` again.`,
      }
    }
    const left = (error as { left?: unknown }).left
    const folder = (error as { folder?: unknown }).folder
    const movedCount = (error as { movedCount?: unknown }).movedCount
    const code = errorCodeOf(error)
    if (Array.isArray(left) && left.length > 0 && typeof folder === 'string') {
      return {
        ok: false,
        stuck: true,
        sentence: stuckSentence(app.paths.folder, folder, left, hadService),
        advice: stuckAdvice(app.paths.folder, folder, left, hadService),
      }
    }
    if (Array.isArray(left) && movedCount !== 0) {
      return {
        ok: false,
        stuck: false,
        sentence: `the history could not be moved (${code}); what was moved was put back and nothing changed`,
        advice:
          'PRowlet could not move its history, so it put everything back and nothing changed. Run `prowlet doctor` to see why.',
      }
    }
    return {
      ok: false,
      stuck: false,
      sentence: `the backup folder could not be made (${code}); nothing was moved`,
      advice: `PRowlet could not make the backup folder, so nothing was moved. Check that you can write to ${app.paths.folder}.`,
    }
  }

  const undo = async (reason: string, advice: string): Promise<Renewed> => {
    const left = await moved.undo().catch(() => [...moved.moved])
    return left.length === 0
      ? {
          ok: false,
          stuck: false,
          sentence: `${reason}; the old history was put back and nothing changed`,
          advice: `${advice} The old history was put back and nothing changed.`,
        }
      : {
          ok: false,
          stuck: true,
          sentence: `${reason}; ${stuckSentence(app.paths.folder, moved.folder, left, hadService)}`,
          advice: `${advice} ${stuckAdvice(app.paths.folder, moved.folder, left, hadService)}`,
        }
  }

  const switches: Partial<CarriedSwitches> =
    old.kind === 'read'
      ? old.switches
      : old.kind === 'unreadable'
        ? UNREADABLE_CARRY(clock.now())
        : {}
  try {
    const fresh = await app.openStore()
    try {
      fresh.patchState(changedFromStart(switches))
    } finally {
      fresh.close()
    }
  } catch (error) {
    return undo(
      `a fresh state database could not be made (${errorCodeOf(error)})`,
      'PRowlet could not start a new history.',
    )
  }
  let kept = 0
  let requests = 0
  let pins = 0
  if (old.kind === 'read') {
    try {
      const carried = await app.history.carryOver(old.carry)
      kept = carried.approvals
      requests = carried.requests
      pins = carried.pins
    } catch (error) {
      const pull = (error as { pull?: unknown }).pull
      return undo(
        `the records that keep ${typeof pull === 'string' ? `the approval on ${pull}` : 'the approvals'} watched could not be copied (${errorCodeOf(error)})`,
        'PRowlet could not carry its approvals over to the new history.',
      )
    }
  }
  return {
    ok: true,
    folder: moved.folder,
    moved: moved.moved,
    paused: switches.paused === true,
    pausedFor: switches.pausedFor ?? null,
    approvalsOff: switches.approvalsOff === true,
    requestChangesOff: switches.requestChangesOff === true,
    kept,
    requests,
    pins,
    flagged,
    unwatched: old.kind === 'read' ? (old.unrecorded ?? []) : [],
    unreadable: old.kind === 'unreadable' ? old.why : null,
  }
}

const stuckSentence = (
  folder: string,
  backup: string,
  left: readonly string[],
  hadService: boolean,
): string =>
  `the history could not be put back whole: ${left.join(', ')} ${left.length === 1 ? 'is' : 'are'} in ${backup}, and the rest is in ${folder}. Move ${left.length === 1 ? 'it' : 'each'} back into ${folder} by hand (for example \`mv ${backup}/${left[0]} ${folder}/\`; remove any new ${left.includes('state.db') ? 'state.db, state.db-wal and state.db-shm' : 'file of that name'} there first)${hadService ? ', then run `prowlet service install` to start the service' : ''}`

const stuckAdvice = (
  folder: string,
  backup: string,
  left: readonly string[],
  hadService: boolean,
): string =>
  `The history could not be put back whole. Move ${left.join(', ')} from ${backup} back into ${folder} by hand, after removing any new file of the same name there.${hadService ? ' Then run `prowlet service install` to start the service.' : ''}`

/** The time zone the start-up recovery counts days in: the settings', or the machine's when the settings cannot be read (a damaged config.toml must not block a reset). */
async function recoveryZone(context: CommandContext): Promise<string> {
  const { app } = context.ports
  const zone = app.systemTimeZone()
  try {
    const file = await app.readConfig()
    if (file.kind !== 'text') return zone
    const resolved = resolveConfig(file.text, zone, file)
    return resolved.ok ? resolved.config.schedule.timeZone : zone
  } catch {
    return zone
  }
}
