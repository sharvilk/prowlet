// `prowlet doctor [--json]`: check everything a first unattended review depends on, and say what
// to do about what is not right.
//
//   Node version and platform ─ sign-ins and expiry ─ token scopes ─ the service ─ config.toml and the state folder
//     ─ version-manager shims ─ hooks, plugins and read rules in Claude settings
//     ─ Claude Code version ─ leftover run-* and check-* workspaces
//
// Each check ends ok, warn or fail with one fixed sentence and, for a warning or a failure, what
// to do. Warnings do not fail the run. The security choices that are the owner's (refusing to run
// with hooks, failing on a broad token, the read sandbox) are listed at the end
// as information with their options. Nothing is changed, deleted or run as a review; no token
// or address is printed (the review model's name is, since it is a short plain value).
//
// Exit codes: 0 nothing failed; 1 something failed; 2 a usage error.

import { CHOICES, runDoctor } from './doctor-checks.js'
import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, usage } from './command-common.js'
import { STATE_UNREADABLE } from './doctor-types.js'
import type { CheckResult, StateView } from './doctor-types.js'

export const DOCTOR_SYNOPSIS = 'doctor [--json]'

const MARK = { ok: '✔', warn: '!', fail: '✘' } as const

type Opened = { store: (StateView & { close(): void }) | null; failure: string | null }

/**
 * The state database when it exists and opens, read-only; doctor never creates, changes or migrates
 * it. An open that fails (a folder that cannot be written, a lock) is reported as a short code.
 */
async function openIfThere(context: CommandContext): Promise<Opened> {
  const { app, setup } = context.ports
  if (!(await setup.files.exists(app.paths.state))) return { store: null, failure: null }
  let store: Awaited<ReturnType<typeof app.openStateReadOnly>> | undefined
  try {
    store = await app.openStateReadOnly()
    store.getState()
    store.listJobs(['reviewing'])
    return { store, failure: null }
  } catch (error) {
    store?.close()
    const code = (error as { code?: unknown }).code
    if (store !== undefined && code === undefined) return { store: null, failure: STATE_UNREADABLE }
    // SQLite's "not a database" (26) and "corrupt" (11): the file is not a PRowlet state database
    if (code === 'sqlite-26' || code === 'sqlite-11')
      return { store: null, failure: STATE_UNREADABLE }
    return {
      store: null,
      failure: typeof code === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(code) ? code : 'error',
    }
  }
}

export async function doctorCommand(context: CommandContext): Promise<number> {
  const { args, io, ports } = context
  const json = args.length === 1 && args[0] === '--json'
  if (args.length > 0 && !json) return usage(context, DOCTOR_SYNOPSIS)

  const { store, failure } = await openIfThere(context)
  let results: CheckResult[]
  try {
    results = await runDoctor(ports, store, failure)
  } finally {
    store?.close()
  }
  const failed = results.filter((r) => r.status === 'fail').length
  const warned = results.filter((r) => r.status === 'warn').length

  if (json) {
    io.out(
      `${JSON.stringify({
        ok: failed === 0,
        checks: results.map(({ id, status, message, fix, details }) => ({
          id,
          status,
          message,
          fix,
          details,
        })),
        choices: CHOICES,
      })}\n`,
    )
  } else {
    for (const r of results) {
      io.out(`${MARK[r.status]} ${r.message}\n`)
      for (const line of r.details) io.out(`    ${line}\n`)
      if (r.fix !== null) io.out(`    -> ${r.fix}\n`)
    }
    io.out('\nYour choices (doctor reports them and decides none):\n')
    for (const c of CHOICES) {
      io.out(`  - ${c.message}\n`)
      for (const o of c.options) io.out(`      * ${o}\n`)
    }
    io.out(
      `\n${results.length - failed - warned} ok, ${warned} warning${warned === 1 ? '' : 's'}, ${failed} failed\n`,
    )
  }
  return failed === 0 ? EXIT_OK : EXIT_FAILED
}
