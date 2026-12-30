// `prowlet doctor [--json] [--share]`: check everything a first unattended review depends on, and say what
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
import { resolveConfigFile } from './doctor-config.js'
import { shareable } from './doctor-share.js'
import { rememberAccount } from './seatLook.js'
import type { Known } from './doctor-share.js'
import type { DoctorStage } from './doctor-checks.js'
import { OWN_CHECK_ID } from './doctor-own.js'
import { CHECK_TIMEOUT_MS } from './init-checks.js'
import { progress, shortReason, takePlain } from './progress.js'
import type { Progress, StepSpec } from './progress.js'
import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, usage } from './command-common.js'
import { STATE_UNREADABLE } from './doctor-types.js'
import type { CheckResult, StateView } from './doctor-types.js'

export const DOCTOR_SYNOPSIS = 'doctor [--json] [--share]'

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

const STAGES: readonly (StepSpec & { id: DoctorStage })[] = [
  { id: 'mac', name: 'This machine' },
  {
    id: 'signIns',
    name: 'GitHub and Claude',
    why: 'Asking GitHub and Claude Code who is signed in.',
    maxMs: 2 * CHECK_TIMEOUT_MS,
  },
  { id: 'service', name: 'Background service' },
  { id: 'settings', name: 'Settings and history' },
  { id: 'versions', name: 'Versions' },
  { id: 'menubar', name: 'Menu bar' },
]

const counted = (warnings: number): string => `${warnings} warning${warnings === 1 ? '' : 's'}`

/** What a group of checks says on its step: its worst news. */
function verdict(view: Progress, stage: DoctorStage, results: readonly CheckResult[]): void {
  const failed = results.filter((r) => r.status === 'fail')
  const warned = results.filter((r) => r.status === 'warn').length
  if (failed.length > 0) {
    const first = shortReason(failed[0]?.message ?? '')
    view.failed(stage, failed.length === 1 ? first : `${failed.length} failed`)
  } else view.done(stage, warned === 0 ? 'fine' : counted(warned))
}

/** At a terminal the choices are not printed below, so a sentence that points there says where they are. */
const besideTheList = (text: string): string =>
  text.replace('your choice, below.', 'your choice; `prowlet doctor --plain` lists the choices.')

const printed = (r: CheckResult): string[] => [
  `${MARK[r.status]} ${r.message}`,
  ...r.details.map((line) => `    ${line}`),
  ...(r.fix === null ? [] : [`    -> ${r.fix}`]),
]

export async function doctorCommand(context: CommandContext): Promise<number> {
  const { io, ports } = context
  const { plain, args } = takePlain(context.args)
  const json = args.includes('--json')
  const share = args.includes('--share')
  if (args.length !== Number(json) + Number(share)) return usage(context, DOCTOR_SYNOPSIS)
  const view = progress({
    io,
    clock: ports.clock,
    env: ports.setup.env,
    terminal: ports.live,
    plain: plain || json || share,
    home: ports.setup.home,
  })
  try {
    // the menu bar owl is built on macOS only
    const stages = STAGES.filter((s) => s.id !== 'menubar' || ports.setup.platform === 'darwin')
    view.begin('Checking that PRowlet is well', stages)
    // the address is then taken out by value too, whatever it looks like; on his own screen the owner sees it
    if (share) await rememberAccount(ports, new AbortController().signal)
    const { store, failure } = await openIfThere(context)
    let results: CheckResult[]
    let known: Known
    try {
      known = await namesKnown(context, store)
      results = await runDoctor(ports, store, failure, (stage, found) => {
        if (found === undefined) view.start(stage)
        else verdict(view, stage, share ? found.map((r) => sharedResult(r, known)) : found)
      })
    } finally {
      store?.close()
    }
    return report(context, view, share ? results.map((r) => sharedResult(r, known)) : results, json)
  } finally {
    view.dispose()
  }
}

/** The account and repository names of the settings and the state, so a shared report can replace them. */
async function namesKnown(context: CommandContext, store: Opened['store']): Promise<Known> {
  const { app } = context.ports
  const file = await app.readConfig()
  const resolved = file.kind === 'text' ? resolveConfigFile(app, file) : null
  const config = resolved?.ok === true ? resolved.config : null
  const repos = (config?.watch.repos ?? []).map((r) => r.pattern)
  try {
    repos.push(...(store?.listStandingChangeRequests() ?? []).map((r) => r.repo))
    repos.push(...(store?.listOwnSkips(0) ?? []))
    repos.push(...(store?.listJobs(['queued', 'reviewing']) ?? []).map((job) => job.repo))
  } catch {
    // a state database that cannot be read is reported by its own check
  }
  return { account: config?.github.account ?? null, repos }
}

function sharedResult(r: CheckResult, known: Known): CheckResult {
  const say = (text: string): string => shareable(text, known)
  return {
    id: say(r.id),
    status: r.status,
    message: say(r.message),
    fix: r.fix === null ? null : say(r.fix),
    details: r.details.map(say),
  }
}

/** The results in full for a script; on a terminal, what needs the owner, after the list. */
function report(
  context: CommandContext,
  view: Progress,
  results: readonly CheckResult[],
  json: boolean,
): number {
  const { io } = context
  const failures = results.filter((r) => r.status === 'fail')
  const failed = failures.length
  const warned = results.filter((r) => r.status === 'warn').length
  const code = failed === 0 ? EXIT_OK : EXIT_FAILED
  const counts = `${results.length - failed - warned} ok, ${counted(warned)}, ${failed} failed`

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
  } else if (view.live) {
    for (const r of results) {
      // the owner's own pull requests: information, but the one place a person at a terminal would read it
      if (r.status === 'warn' || r.id === OWN_CHECK_ID)
        for (const line of printed(r)) view.line(besideTheList(line))
    }
    view.line('Every check, and the choices that are yours: `prowlet doctor --plain`')
    for (const r of failures) {
      // the script's words are the lines above, on standard output: this is for the terminal alone
      view.error(null, besideTheList(`${r.message}${r.fix === null ? '' : ` ${r.fix}`}`))
    }
    view.end(code, {
      title: warned === 0 ? 'All is well' : `All is well, with ${counted(warned)}`,
      rest: `${counts}.`,
      again: 'prowlet doctor',
    })
  } else {
    for (const r of results) for (const line of printed(r)) io.out(`${line}\n`)
    io.out('\nYour choices (doctor reports them and decides none):\n')
    for (const c of CHOICES) {
      io.out(`  - ${c.message}\n`)
      for (const o of c.options) io.out(`      * ${o}\n`)
    }
    io.out(`\n${counts}\n`)
  }
  return code
}
