// What every stateful command does first: read the configuration, open the state database, and
// turn what can go wrong into one fixed stderr line and an exit code. A command's own work runs
// inside `withState`, which closes the database afterwards.

import { lookAt } from './lastLook.js'
import { describeIssue, resolveConfig } from './config.js'
import type { ProwletConfig } from './config.js'
import type { CommandContext } from './commands.js'
import { errorCodeOf } from './engineTypes.js'
import type { PullRef } from './github-parse.js'
import type { StopSignal } from './ports.js'
import { HOST_REFUSED, ISSUE_LINK_REFUSED, parsePullReference } from './github-ref.js'
import type { WatchStore } from './watch-ports.js'

/** Exit codes, as in `cli.ts` (kept here so commands do not import the router). */
export const EXIT_OK = 0
export const EXIT_FAILED = 1
export const EXIT_USAGE = 2
/** Exit codes after a stop request, by the shell convention 128 + signal number. */
export const EXIT_SIGHUP = 129
export const EXIT_SIGINT = 130
export const EXIT_SIGTERM = 143

/** The exit code for a stop request. */
export const stopCode = (signal: StopSignal): number =>
  signal === 'SIGINT' ? EXIT_SIGINT : signal === 'SIGHUP' ? EXIT_SIGHUP : EXIT_SIGTERM

export type State = { config: ProwletConfig; store: WatchStore; context: CommandContext }

export function usage(context: CommandContext, synopsis: string): number {
  context.io.err(`prowlet: usage: prowlet ${synopsis}\n`)
  return EXIT_USAGE
}

/** The settings, or the lines that say what is wrong with the file. */
export async function loadConfig(
  context: CommandContext,
): Promise<{ ok: true; config: ProwletConfig } | { ok: false; code: number }> {
  const { app } = context.ports
  const file = await app.readConfig()
  if (file.kind === 'unreadable') {
    context.io.err(`prowlet: ${app.paths.config} could not be read\n`)
    return { ok: false, code: EXIT_FAILED }
  }
  const resolved = resolveConfig(
    file.kind === 'text' ? file.text : '',
    app.systemTimeZone(),
    file.kind === 'text' ? file : {},
  )
  if (resolved.ok) return { ok: true, config: resolved.config }
  for (const issue of resolved.issues) {
    context.io.err(`prowlet: ${app.paths.config}: ${describeIssue(issue)}\n`)
  }
  return { ok: false, code: EXIT_FAILED }
}

/** The one stderr line for a lock that could not be taken, by what went wrong; never the error's own message. */
export function lockFailureSentence(error: unknown): string {
  if (error instanceof Error && error.name === 'LockError') {
    return 'the lock could not be taken (it kept changing); try again'
  }
  switch (errorCodeOf(error)) {
    case 'EACCES':
    case 'EPERM':
      return 'the state folder cannot be written (permission denied)'
    case 'EROFS':
      return 'the state folder cannot be written (read-only file system)'
    case 'ENOTDIR':
    case 'EEXIST':
      return 'the state folder is not a folder'
    default:
      return `failed unexpectedly (${errorCodeOf(error)})`
  }
}

/** Runs `work` with the settings and the open state database. */
export async function withState(
  context: CommandContext,
  work: (state: State) => Promise<number>,
): Promise<number> {
  const loaded = await loadConfig(context)
  if (!loaded.ok) return loaded.code
  let store: WatchStore
  try {
    store = await context.ports.app.openStore()
  } catch (error) {
    if (error instanceof Error && error.name === 'StoreError') {
      context.io.err(`prowlet: ${lookAt(error.message).text}\n`)
    } else {
      context.io.err(`prowlet: the state database could not be opened (${errorCodeOf(error)})\n`)
    }
    return EXIT_FAILED
  }
  context.ports.app.pinAccount(loaded.config.github.account)
  try {
    store.setRetention(loaded.config.limits)
    return await work({ config: loaded.config, store, context })
  } catch (error) {
    // one line for each error, so that a second one does not hide the first
    for (const one of error instanceof AggregateError ? error.errors : [error]) {
      context.io.err(`prowlet: failed unexpectedly (${errorCodeOf(one)})\n`)
    }
    return EXIT_FAILED
  } finally {
    store.close()
  }
}

/**
 * The pull request a command's argument names, in any form `parsePullReference` accepts. When it is not one, the
 * refusal is already printed (the fixed sentence for an issue link or another host, else the usage line) and null comes back.
 */
export function readPullRef(
  context: CommandContext,
  text: string | undefined,
  synopsis: string,
): PullRef | null {
  const result = text === undefined ? null : parsePullReference(text)
  if (result !== null && result.ok) return result.ref
  if (result !== null && result.why === 'issue') context.io.err(`prowlet: ${ISSUE_LINK_REFUSED}\n`)
  else if (result !== null && result.why === 'host') context.io.err(`prowlet: ${HOST_REFUSED}\n`)
  else usage(context, synopsis)
  return null
}
