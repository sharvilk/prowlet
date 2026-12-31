// The background service: the startup file that runs `prowlet start` when the owner logs in, and
// the steps that put it in place, take it out, and look for its first sign of life.
//
//   macOS  ~/Library/LaunchAgents/dev.prowlet.service.plist   launchctl bootstrap | bootout  gui/<uid>
//   Linux  ~/.config/systemd/user/prowlet.service             systemctl --user enable --now | disable --now
//
//   install ─► find node, claude, gh, git ─► build the file (absolute paths, a PATH that puts the
//        │     folders of the exact claude, gh and git first, the user name and the configuration-
//        │     location variables the sign-in checks relied on, the log path) ─► refuse a file PRowlet did not write
//        │     ─► write it (atomically) unless it is already exactly this ─► load it
//        ▼
//   restart: a live service is restarted (macOS: `launchctl kill SIGTERM`, and launchd starts it again;
//            Linux: `systemctl --user restart`) when the caller asks (init changed config.toml) or when it
//            was started by a different PRowlet (version, node or command file differ from the
//            `startedWith` that `start` records in the state database)
//
//   `prowlet restart` on a live installed service: when the startup file differs from what this PRowlet
//            would write it is rewritten and reloaded as `install` does; otherwise the service is just
//            restarted, whatever version started it. It never sets up a service from nothing, and does
//            nothing when a foreground PRowlet holds the lock
//
//   stop / start (`prowlet reset`): the service is stopped until it is gone and kept down (macOS `launchctl bootout`,
//            Linux `systemctl --user stop`), then started from its unchanged startup file (`launchctl bootstrap`,
//            `systemctl --user start`); a foreground PRowlet holding the lock stops nothing
//
//   confirm: a foreground PRowlet holds the lock? ─► say so; else (unless nothing changed) poll the
//            state database for a successful watch pass, or a review claimed, after loading
//
// Every program is started through the process port by file and argument vector. Failures are
// reported as fixed sentences plus the first line of the tool's own complaint, cut and cleaned.

import type { Ports, SetupPorts } from './ports.js'
import { errorCodeOf } from './engineTypes.js'
import { formatAge, watchFailureSentence } from './history.js'
import { checkoutLimitMs } from './runner.js'
import { resolveConfig } from './config.js'
import { DEFAULT_TIMEOUTS, READ_PASS_TIMEOUT_MS, askedAgainLimitMs } from './giveUp.js'
import { TOPUP_MAX_ASKS, TOPUP_MAX_BATCHES } from './topUp.js'
import type { Timeouts } from './giveUp.js'
import type { FailureKind } from './watch-types.js'

export const SERVICE_LABEL = 'dev.prowlet.service'
export const SYSTEMD_UNIT = 'prowlet.service'
/** Every file PRowlet writes carries this text as one marker line; a file without it there is somebody else's. */
export const WRITTEN_BY = 'Written by prowlet service install'
export const PLIST_MARKER = `<!-- ${WRITTEN_BY}; prowlet service remove deletes it. -->`
export const UNIT_MARKER = `# ${WRITTEN_BY}; prowlet service remove deletes it.`

/**
 * Whether PRowlet wrote this file: its marker is the whole of the plist's second line (after the
 * XML declaration) or the unit's first line. The sentence quoted or copied anywhere else does not count.
 */
export function isOurs(text: string, kind: ServiceKind): boolean {
  const lines = text.split('\n')
  return kind === 'launchd' ? lines[1] === PLIST_MARKER : lines[0] === UNIT_MARKER
}

/** The configuration locations the sign-in checks relied on: the service gets exactly these, when set. */
export const SERVICE_ENV_NAMES = ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR'] as const
/**
 * Who is signed in. Claude Code looks up a subscription login in the macOS Keychain under the user
 * name, so without these `claude auth status` reports no login, in the checks and in the service.
 */
export const USER_ENV_NAMES = ['USER', 'LOGNAME'] as const
/** A GitHub token held in the environment: a background service must never be given one. */
export const TOKEN_ENV_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN'] as const

export type EnvPair = readonly [string, string]

const TOOLS = ['claude', 'gh', 'git'] as const
export const SYSTEM_FOLDERS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin']
export const LAUNCHCTL = '/bin/launchctl'
const TOOL_TIMEOUT_MS = 30_000
const THROTTLE_SECONDS = 30
/**
 * The most launchd waits after SIGTERM before it sends SIGKILL (its default is 20 s); a service that is not writing
 * exits at once. A publish attempt that has sent its first write finishes whatever a stop does. Worst case of that
 * attempt, at the limits: an approval whose inline comments GitHub refuses makes three writes (the post, its retry
 * without inline comments, and the draft that stands in for a failed approval), each a token read of 15 s and a
 * request of 30 s, 45 s each, 135 s; then 15 s to end a review in flight (10 s grace for its `claude` group) and
 * release the lock: 150 s, rounded up to 180. The reads that confirm an ambiguous failure (30 s each, one retry each)
 * can add more; an attempt killed there is recovered by the next start, which looks at the pull request's reviews before
 * it writes. systemd already waits 90 s, so the unit needs nothing.
 */
export const EXIT_TIMEOUT_SECONDS = 180
/** `launchctl bootout` waits for the loaded job to exit, up to that job's `ExitTimeOut`; this is how long it is given. */
export const BOOTOUT_TIMEOUT_MS = (EXIT_TIMEOUT_SECONDS + 30) * 1000
/**
 * How long to wait, after `launchctl bootout` returns or a bootstrap is refused, for launchd to finish tearing the old
 * job down. It can still be stopping for a moment after bootout returns, and a bootstrap beside it is refused with
 * exit 5; the job normally disappears within a second or two, so 30 s is generous without hanging a restart.
 */
const UNLOAD_WAIT_MS = 30_000
/** How often the wait looks at whether the job is gone. */
const UNLOAD_POLL_MS = 500
/** What a refused bootstrap beside a still-stopping job reports (EIO). */
const BOOTSTRAP_BUSY = 'exit 5'
/** A Homebrew node's versioned path; the formula's `opt/<formula>/bin/node` link survives upgrades. */
const HOMEBREW_NODE = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/

/** The part of the ports the service steps use. */
export type ServicePorts = Pick<Ports, 'processes' | 'setup' | 'app' | 'clock' | 'sleeper'>

export type ServiceKind = 'launchd' | 'systemd'

export type Manager = { kind: ServiceKind } | { kind: 'none'; why: string }

export type ServicePlan = {
  kind: ServiceKind
  /** The startup file. */
  file: string
  contents: string
  logPath: string
}

/**
 * `reason` is what a script and the failed step read. `advice` is what a person at a terminal reads instead, in plain
 * sentences with what to do; without it the reason is shown as it is.
 */
export type Failure = { ok: false; reason: string; advice?: string }
export type Outcome = { ok: true; message: string } | Failure

export const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/'

/** Text as the content of an XML element or attribute value. */
export function xml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

type FileInput = {
  nodePath: string
  cliPath: string
  path: string
  home: string
  logPath: string
  /** The user name and the configuration-location variables the checks relied on (never a token). */
  extraEnv?: readonly EnvPair[] | undefined
  prowletHome?: string | undefined
}

const envOf = (input: FileInput): EnvPair[] => [
  ['PATH', input.path],
  ['HOME', input.home],
  ...(input.extraEnv ?? []),
  ...(input.prowletHome === undefined ? [] : ([['PROWLET_HOME', input.prowletHome]] as const)),
]

/**
 * The macOS startup file. It restarts after any non-zero exit, which includes `prowlet start`
 * finding another PRowlet in the foreground, so it starts by itself once that one stops.
 */
export function launchdPlist(input: FileInput): string {
  const env = envOf(input)
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    PLIST_MARKER,
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${SERVICE_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xml(input.nodePath)}</string>`,
    `    <string>${xml(input.cliPath)}</string>`,
    '    <string>start</string>',
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...env.flatMap(([key, value]) => [
      `    <key>${key}</key>`,
      `    <string>${xml(value)}</string>`,
    ]),
    '  </dict>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(input.home)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    `  <integer>${THROTTLE_SECONDS}</integer>`,
    '  <key>ExitTimeOut</key>',
    `  <integer>${EXIT_TIMEOUT_SECONDS}</integer>`,
    '  <key>StandardOutPath</key>',
    `  <string>${xml(input.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(input.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/** What the system is called in a sentence a person reads. */
const systemName = (kind: ServiceKind): string => (kind === 'launchd' ? 'macOS' : 'Linux')

const NOT_STARTED = (kind: ServiceKind): string =>
  kind === 'launchd'
    ? 'macOS did not start PRowlet in the background. Check that PRowlet is allowed under Login Items in System Settings, then run `prowlet service install`.'
    : 'Linux did not start PRowlet in the background. Run `prowlet service install` again, and `prowlet doctor` if it fails again.'

const unreadableFile = (file: string, reason: string): Failure => ({
  ok: false,
  reason,
  advice: `PRowlet could not read its startup file at ${file}. Check who owns it, then try again.`,
})

const unwritableFile = (file: string): string =>
  `PRowlet could not write its startup file at ${file}. Check that you can write to that folder.`

const noManager = (why: string): Failure => ({
  ok: false,
  reason: why,
  advice: 'PRowlet cannot run in the background here. Run it with `prowlet start` in a terminal.',
})

const stillStopping = (command: string): string =>
  `PRowlet did not stop in time. It may still be finishing a write to GitHub. Run \`${command}\` in a minute.`

/** A path as the rest of a line: `%` doubled, which systemd would read as a specifier. */
const percent = (text: string): string => text.replaceAll('%', '%%')

/** A value inside double quotes in a unit file: backslash and quote escaped, `%` doubled. */
function quoted(text: string): string {
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
}

/** An ExecStart word: quoted as `quoted`, and `$` doubled because ExecStart expands variables. */
const execWord = (text: string): string => quoted(text).replaceAll('$', '$$$$')

/** The Linux startup file (a systemd user unit). */
export function systemdUnit(input: FileInput): string {
  return [
    UNIT_MARKER,
    '[Unit]',
    'Description=PRowlet: a careful first review of every pull request that asks for you',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execWord(input.nodePath)} ${execWord(input.cliPath)} start`,
    `WorkingDirectory=${percent(input.home)}`,
    ...envOf(input).map(([key, value]) => `Environment=${quoted(`${key}=${value}`)}`),
    'Restart=on-failure',
    `RestartSec=${THROTTLE_SECONDS}`,
    'SuccessExitStatus=143',
    `StandardOutput=append:${percent(input.logPath)}`,
    `StandardError=append:${percent(input.logPath)}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

/** Whether this machine can keep PRowlet running in the background, and with what. */
export async function detectManager(setup: SetupPorts): Promise<Manager> {
  const none = (why: string): Manager => ({ kind: 'none', why })
  if (setup.env['CI'] === 'true') return none('CI=true: a CI runner is thrown away after the job')
  if (
    (await setup.files.exists('/.dockerenv')) ||
    (await setup.files.exists('/run/.containerenv'))
  ) {
    return none("this is a container; the container's own restart policy is the service")
  }
  if (setup.platform === 'darwin') return { kind: 'launchd' }
  if (setup.platform === 'linux') {
    return (await setup.files.exists('/run/systemd/system'))
      ? { kind: 'systemd' }
      : none('this Linux has no systemd; use cron with `prowlet run --once`, or Docker')
  }
  if (setup.platform === 'win32') {
    return none('Windows has no service support yet; use WSL with systemd, or Docker')
  }
  return none(`${setup.platform} has no service support`)
}

/** One line of a tool's complaint: control characters gone, cut to 160 characters. */
function firstLine(text: string): string {
  const line = (text.split('\n').find((l) => l.trim() !== '') ?? '').replace(/\p{Cc}/gu, ' ')
  return line.trim().slice(0, 160)
}

export async function runTool(
  ports: ServicePorts,
  file: string,
  args: readonly string[],
  timeoutMs = TOOL_TIMEOUT_MS,
): Promise<{ ok: boolean; why: string; short: string; stdout: string }> {
  const { setup } = ports
  const env = setup.env
  try {
    const ran = await ports.processes.run(file, args, {
      cwd: setup.home,
      env: {
        PATH: env['PATH'],
        HOME: setup.home,
        XDG_RUNTIME_DIR: env['XDG_RUNTIME_DIR'],
        DBUS_SESSION_BUS_ADDRESS: env['DBUS_SESSION_BUS_ADDRESS'],
      },
      timeoutMs,
    })
    if (ran.timedOut)
      return { ok: false, why: 'it took too long', short: 'it took too long', stdout: '' }
    if (ran.exit.code === 0) return { ok: true, why: '', short: '', stdout: ran.stdout }
    const said = firstLine(ran.stderr) || firstLine(ran.stdout)
    const short = `exit ${ran.exit.code ?? ran.exit.signal}`
    return { ok: false, why: said === '' ? short : `${short}: ${said}`, short, stdout: '' }
  } catch (error) {
    const why = `could not be started (${errorCodeOf(error)})`
    return { ok: false, why, short: why, stdout: '' }
  }
}

export type Tools = Readonly<Record<(typeof TOOLS)[number], string>>

/**
 * Node by a path that survives an upgrade when there is one: a Homebrew formula's own
 * `<prefix>/opt/<formula>/bin/node` link. The prefix's `bin/node` is not used: it belongs to
 * whichever formula was linked last (node@22 installed beside node), so it can be another major.
 */
export async function stableNodePath(setup: SetupPorts): Promise<string> {
  const found = HOMEBREW_NODE.exec(setup.nodePath)
  if (found === null) return setup.nodePath
  const link = `${found[1]}/opt/${found[2]}/bin/node`
  return (await setup.files.exists(link)) ? link : setup.nodePath
}

const usable = (value: string | undefined): value is string =>
  value !== undefined && value.startsWith('/') && !/\p{Cc}/u.test(value)

/** A user name as macOS and Linux allow one: no space, slash, colon or control character. */
const userName = (value: string | undefined): value is string =>
  value !== undefined && /^[^\s/:\p{Cc}]+$/u.test(value)

/**
 * The user name and the configuration-location variables that are set, as the checks and the
 * service both see them. When the shell has no usable USER or LOGNAME, the account's own name
 * (`fallbackUser`, from the operating system) stands in, so the login is still found.
 */
export function serviceEnvironment(env: SetupPorts['env'], fallbackUser?: string): EnvPair[] {
  return [
    ...USER_ENV_NAMES.flatMap((name) => {
      const value = userName(env[name]) ? env[name] : fallbackUser
      return userName(value) ? [[name, value] as const] : []
    }),
    ...SERVICE_ENV_NAMES.flatMap((name) => {
      const value = env[name]
      return usable(value) ? [[name, value] as const] : []
    }),
  ]
}

/**
 * What the service runs with: node (by a stable path if there is one), and a PATH whose first
 * folders are those of the exact claude, gh and git that were found, in the order the owner's own
 * PATH lists them (so each name resolves to the same program as it did for the owner), then
 * node's folder, then the system's.
 */
export async function serviceRuntime(
  setup: SetupPorts,
  found: Tools,
): Promise<{ nodePath: string; path: string; extraEnv: EnvPair[] }> {
  const nodePath = await stableNodePath(setup)
  const search = (setup.env['PATH'] ?? '').split(':')
  const rank = (folder: string): number => search.indexOf(folder)
  const toolFolders = TOOLS.map((name) => folderOf(found[name])).sort((a, b) => rank(a) - rank(b))
  const path = [...new Set([...toolFolders, folderOf(nodePath), ...SYSTEM_FOLDERS])].join(':')
  return { nodePath, path, extraEnv: serviceEnvironment(setup.env, setup.user) }
}

/** claude, gh and git as found on the owner's PATH, or which are missing. */
async function locateTools(setup: SetupPorts): Promise<{ ok: true; tools: Tools } | Failure> {
  const search = setup.env['PATH'] ?? ''
  const found: Record<string, string> = {}
  const missing: string[] = []
  for (const name of TOOLS) {
    const path = await setup.programs.find(name, search)
    if (path === undefined) missing.push(`\`${name}\``)
    else found[name] = path
  }
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `${missing.join(' and ')} not found on PATH`,
      advice: `PRowlet cannot find ${missing.join(' and ')} on your PATH. Install what is missing, then run \`prowlet service install\`.`,
    }
  }
  return { ok: true, tools: found as Tools }
}

const hasControl = (text: string): boolean => /\p{Cc}/u.test(text)

/** The startup file for this machine, or why there cannot be one. */
export async function buildPlan(
  ports: ServicePorts,
  kind: ServiceKind,
): Promise<{ ok: true; plan: ServicePlan } | Failure> {
  const { setup, app } = ports
  const located = await locateTools(setup)
  if (!located.ok) return located
  const runtime = await serviceRuntime(setup, located.tools)
  const prowletHome = setup.env['PROWLET_HOME']
  const input = {
    nodePath: runtime.nodePath,
    cliPath: setup.cliPath,
    path: runtime.path,
    home: setup.home,
    logPath: app.paths.log,
    extraEnv: runtime.extraEnv,
    prowletHome: prowletHome !== undefined && prowletHome.startsWith('/') ? prowletHome : undefined,
  }
  const values = [
    ...Object.values(input).filter((v): v is string => typeof v === 'string'),
    ...runtime.extraEnv.map(([, value]) => value),
  ]
  if (values.some(hasControl)) {
    return {
      ok: false,
      reason: 'a path holds a control character',
      advice:
        'A folder name on this machine holds a character a startup file cannot carry. Rename it, then run `prowlet service install`.',
    }
  }
  return kind === 'launchd'
    ? {
        ok: true,
        plan: {
          kind,
          file: `${setup.home}/Library/LaunchAgents/${SERVICE_LABEL}.plist`,
          contents: launchdPlist(input),
          logPath: input.logPath,
        },
      }
    : {
        ok: true,
        plan: {
          kind,
          file: `${setup.home}/.config/systemd/user/${SYSTEMD_UNIT}`,
          contents: systemdUnit(input),
          logPath: input.logPath,
        },
      }
}

/** The startup file's location, without building it (for `remove` and `status`). */
export function serviceFile(setup: SetupPorts, kind: ServiceKind): string {
  return kind === 'launchd'
    ? `${setup.home}/Library/LaunchAgents/${SERVICE_LABEL}.plist`
    : `${setup.home}/.config/systemd/user/${SYSTEMD_UNIT}`
}

export const domain = (setup: SetupPorts): string => `gui/${setup.uid}`

/** systemd's ActiveState values that mean the unit is up or about to be (auto-restart shows as `activating`). */
const SYSTEMD_UP = new Set(['active', 'activating', 'reloading'])

/**
 * Whether the manager knows the service. `live` is a process that is running or being restarted by
 * its manager; `loaded` also counts a unit that is enabled but down, so `remove` still disables it
 * and `status` does not call it not installed.
 */
async function unitState(
  ports: ServicePorts,
  kind: ServiceKind,
): Promise<{ loaded: boolean; live: boolean }> {
  const { setup } = ports
  if (kind === 'launchd') {
    const ok = (await runTool(ports, LAUNCHCTL, ['print', `${domain(setup)}/${SERVICE_LABEL}`])).ok
    return { loaded: ok, live: ok }
  }
  const shown = await runTool(ports, 'systemctl', [
    '--user',
    'show',
    '--property=ActiveState',
    SYSTEMD_UNIT,
  ])
  const active = /^ActiveState=(\S+)\s*$/m.exec(shown.stdout)?.[1]
  const live = active !== undefined && SYSTEMD_UP.has(active)
  const enabled = (
    await runTool(ports, 'systemctl', ['--user', 'is-enabled', '--quiet', SYSTEMD_UNIT])
  ).ok
  return { loaded: live || enabled, live }
}

const isLoaded = async (ports: ServicePorts, kind: ServiceKind): Promise<boolean> =>
  (await unitState(ports, kind)).loaded

/** `launchctl print` exits 113 when the label is not in the domain; any other failure says nothing about the job. */
const PRINT_NOT_FOUND = 'exit 113'

/**
 * Waits (by the injected clock and sleeper) until launchd says it no longer knows the job. Only launchctl's own "not
 * found" answer counts as gone; a print that timed out or failed some other way is unknown and keeps the wait going, so
 * at the bound unknown is treated like still loaded and false is returned.
 */
export async function waitUntilUnloaded(
  ports: ServicePorts,
  label: string = SERVICE_LABEL,
): Promise<boolean> {
  const { clock, sleeper, setup } = ports
  const never = new AbortController().signal
  const deadline = clock.now() + UNLOAD_WAIT_MS
  for (;;) {
    const shown = await runTool(ports, LAUNCHCTL, ['print', `${domain(setup)}/${label}`])
    if (!shown.ok && shown.short === PRINT_NOT_FOUND) return true
    if (clock.now() >= deadline) return false
    await sleeper.sleep(UNLOAD_POLL_MS, never)
  }
}

/**
 * `launchctl bootstrap`, tried once more after exit 5 (launchd's refusal while the previous job is still going away):
 * the retry happens after a pause and only once the job is gone, and a job that stays loaded keeps the first refusal.
 */
export async function bootstrapAgent(
  ports: ServicePorts,
  file: string,
  label: string = SERVICE_LABEL,
): Promise<{ ok: boolean; why: string; short: string; stdout: string }> {
  const args = ['bootstrap', domain(ports.setup), file]
  const first = await runTool(ports, LAUNCHCTL, args)
  if (first.ok || first.short !== BOOTSTRAP_BUSY) return first
  // launchd can still be tearing the job down after print stops listing it, so pause once whatever print says.
  await ports.sleeper.sleep(UNLOAD_POLL_MS, new AbortController().signal)
  if (!(await waitUntilUnloaded(ports, label))) return first
  return runTool(ports, LAUNCHCTL, args)
}

/** The process id the manager says the service is running as, if it says one. */
export async function servicePid(ports: ServicePorts, kind: ServiceKind): Promise<number | null> {
  const { setup } = ports
  const ran =
    kind === 'launchd'
      ? await runTool(ports, LAUNCHCTL, ['print', `${domain(setup)}/${SERVICE_LABEL}`])
      : await runTool(ports, 'systemctl', [
          '--user',
          'show',
          '--property=MainPID',
          '--value',
          SYSTEMD_UNIT,
        ])
  const text = kind === 'launchd' ? /^\s*pid = (\d+)\s*$/m.exec(ran.stdout)?.[1] : ran.stdout.trim()
  return text !== undefined && /^[1-9]\d{0,9}$/.test(text) ? Number(text) : null
}

/**
 * Who holds the single-instance lock: the background service itself (`service`), a PRowlet someone started in a
 * terminal (`other`), or no way to tell (`unknown`: no service manager here, or it names no process).
 */
export async function lockHolderKind(
  ports: ServicePorts,
  heldPid: number,
): Promise<'service' | 'other' | 'unknown'> {
  const { platform } = ports.setup
  const kind: ServiceKind | null =
    platform === 'darwin' ? 'launchd' : platform === 'linux' ? 'systemd' : null
  if (kind === null) return 'unknown'
  try {
    const pid = await servicePid(ports, kind)
    if (pid === null) return 'unknown'
    return pid === heldPid ? 'service' : 'other'
  } catch {
    return 'unknown'
  }
}

const foreign = (file: string): Failure => ({
  ok: false,
  reason: `${file} exists and PRowlet did not write it; move it aside, then run again`,
  advice: `PRowlet did not write the file at ${file}, so it left it alone. Move it aside, then try again.`,
})

/** Whether the live service was started by this very PRowlet: the same version, command file and node (the stable path counts as the same node). */
async function startedByThis(ports: ServicePorts): Promise<boolean> {
  const { setup } = ports
  let started
  try {
    const store = await ports.app.openStore()
    try {
      started = store.getState().startedWith
    } finally {
      store.close()
    }
  } catch {
    return false
  }
  if (started === null || started === undefined) return false
  const nodes = [setup.nodePath, await stableNodePath(setup)]
  return (
    started.version === setup.version &&
    started.cliPath === setup.cliPath &&
    nodes.includes(started.nodePath)
  )
}

/**
 * Restarts the macOS service by asking it to end: SIGTERM lets `prowlet start` abort the review in
 * flight, end its `claude` process group and put the job back before it exits 143, and launchd
 * starts the service again by itself because its agent file keeps it alive after any non-zero
 * exit. (`launchctl kickstart -k` does not say which signal it sends; a kill the handler never
 * sees would leave the review's `claude` running while the job is claimed again.) A loaded
 * service with no process, for example one waiting out its throttle, has nothing to signal: a
 * plain `kickstart` starts it.
 */
async function restartLaunchd(
  ports: ServicePorts,
): Promise<{ ok: boolean; why: string; what: string }> {
  const target = `${domain(ports.setup)}/${SERVICE_LABEL}`
  if ((await servicePid(ports, 'launchd')) === null) {
    const started = await runTool(ports, LAUNCHCTL, ['kickstart', target])
    return { ...started, what: '`launchctl kickstart`' }
  }
  const killed = await runTool(ports, LAUNCHCTL, ['kill', 'SIGTERM', target])
  return { ...killed, what: '`launchctl kill SIGTERM`' }
}

async function restartSystemd(
  ports: ServicePorts,
): Promise<{ ok: boolean; why: string; what: string }> {
  const ran = await runTool(
    ports,
    'systemctl',
    ['--user', 'restart', SYSTEMD_UNIT],
    BOOTOUT_TIMEOUT_MS,
  )
  return { ...ran, what: '`systemctl --user restart`' }
}

const notRestarted = (kind: ServiceKind, ran: { what: string; why: string }): Failure => ({
  ok: false,
  reason: `${ran.what} failed (${ran.why})`,
  advice: `${systemName(kind)} did not restart PRowlet. Run \`prowlet restart\` again, and \`prowlet doctor\` if it fails again.`,
})

/** What `restartService` did: restarted the live service, or found nothing to restart and said why. */
export type RestartOutcome =
  | { ok: true; message: string; note?: string; kind: ServiceKind }
  | Failure
  | { ok: 'foreground'; pid: number }

/**
 * Restarts the installed background service so that it is current. A startup file that differs
 * from the one this PRowlet would write (new settings, other node or prowlet paths) is rewritten
 * and reloaded exactly as `installService` does; otherwise the service is restarted whatever
 * started it: macOS `launchctl kill SIGTERM` (a plain `kickstart` when it has no process), Linux
 * `systemctl --user restart`. A service that is not installed, or installed but not running, is
 * left alone with a sentence naming `prowlet service install`: restart never sets one up. So is
 * one whose lock a foreground PRowlet holds (the service is only waiting for it).
 */
export async function restartService(ports: ServicePorts): Promise<RestartOutcome> {
  const { setup } = ports
  const manager = await detectManager(setup)
  if (manager.kind === 'none') return noManager(manager.why)
  const file = serviceFile(setup, manager.kind)
  let existing: string | undefined
  try {
    existing = await setup.files.read(file)
  } catch (error) {
    return unreadableFile(file, `${file} could not be read (${errorCodeOf(error)})`)
  }
  if (existing === undefined || !isOurs(existing, manager.kind)) {
    return {
      ok: false,
      reason: 'no background service is installed; `prowlet service install` sets it up',
      advice:
        'PRowlet is not set up to run in the background. Run `prowlet service install` to set it up.',
    }
  }
  if (!(await unitState(ports, manager.kind)).live) {
    return {
      ok: false,
      reason:
        'the background service is installed but not running; `prowlet service install` loads it',
      advice:
        'The background service is installed but not running. Run `prowlet service install` to start it.',
    }
  }
  let held: { held: false } | { held: true; pid: number } = { held: false }
  try {
    held = await ports.app.lock.inspect()
  } catch {
    // the lock cannot be read: nothing to say about a holder
  }
  if (held.held && held.pid !== (await servicePid(ports, manager.kind))) {
    return { ok: 'foreground', pid: held.pid }
  }
  const built = await buildPlan(ports, manager.kind)
  if (built.ok && built.plan.contents !== existing) {
    if (manager.kind === 'systemd') {
      const installed = await installService(ports, { restart: true })
      if (!installed.ok) return installed
      return {
        ok: true,
        message: `Updated the startup file and restarted the background service (${file})`,
        kind: installed.kind,
      }
    }
    return rewriteLaunchd(ports, file, existing, built.plan.contents)
  }
  const ran = manager.kind === 'launchd' ? await restartLaunchd(ports) : await restartSystemd(ports)
  if (!ran.ok) return notRestarted(manager.kind, ran)
  return {
    ok: true,
    message: `Restarted the background service (${file})`,
    ...(built.ok
      ? {}
      : {
          note: `The startup file could not be refreshed (${built.reason}); once that is fixed, run \`prowlet service install\``,
        }),
    kind: manager.kind,
  }
}

/** Where the service stands now: its startup file as it is (null without one of PRowlet's) and whether it is loaded. */
export async function serviceStanding(
  ports: ServicePorts,
): Promise<{ file: string | null; loaded: boolean }> {
  const { setup } = ports
  const manager = await detectManager(setup)
  if (manager.kind === 'none') return { file: null, loaded: false }
  let text: string | undefined
  try {
    text = await setup.files.read(serviceFile(setup, manager.kind))
  } catch {
    // unreadable: not a startup file PRowlet can vouch for
  }
  return {
    file: text !== undefined && isOurs(text, manager.kind) ? text : null,
    loaded: (await unitState(ports, manager.kind)).live,
  }
}

/**
 * What `stopService` found: no service of PRowlet's here, one installed but not running (left that way), one that was
 * running and is now stopped, one it could not stop, or a foreground PRowlet holding the lock. A failure carries
 * `issued` when the stop command had already been given: the service may end up stopped whatever the answer was.
 */
export type StopOutcome =
  | { ok: true; state: 'none' }
  | { ok: true; state: 'idle'; kind: ServiceKind }
  | { ok: true; state: 'stopped'; kind: ServiceKind; file: string }
  | (Failure & { issued?: { kind: ServiceKind; file: string } })
  | { ok: 'foreground'; pid: number }

/**
 * Stops the installed background service and keeps it from coming back by itself: macOS `launchctl bootout` (the
 * startup file stays), Linux `systemctl --user stop`. Unlike a restart it waits until the process is gone. A machine
 * with no service manager has no service to stop; one that is installed but not running is left as it is. A startup
 * file PRowlet did not write beside a loaded service of that name is refused, naming the file. Nothing is stopped
 * while a foreground PRowlet holds the lock.
 */
export async function stopService(
  ports: ServicePorts,
  hooks: { onStop?: () => void } = {},
): Promise<StopOutcome> {
  const { setup } = ports
  const manager = await detectManager(setup)
  if (manager.kind === 'none') return { ok: true, state: 'none' }
  const file = serviceFile(setup, manager.kind)
  let existing: string | undefined
  try {
    existing = await setup.files.read(file)
  } catch (error) {
    return unreadableFile(file, `${file} could not be read (${errorCodeOf(error)})`)
  }
  if (existing === undefined) return { ok: true, state: 'none' }
  const live = (await unitState(ports, manager.kind)).live
  if (!isOurs(existing, manager.kind)) {
    return live
      ? {
          ok: false,
          reason: `a service is running from ${file}, which PRowlet did not write, so reset will not stop it; stop it yourself, then run \`prowlet reset\` again`,
          advice: `A service PRowlet did not set up is running from ${file}, so reset left it alone. Stop it yourself, then run \`prowlet reset\` again.`,
        }
      : { ok: true, state: 'none' }
  }
  if (!live) return { ok: true, state: 'idle', kind: manager.kind }
  let held: { held: false } | { held: true; pid: number } = { held: false }
  try {
    held = await ports.app.lock.inspect()
  } catch {
    // the lock cannot be read: nothing to say about a holder
  }
  if (held.held && held.pid !== (await servicePid(ports, manager.kind))) {
    return { ok: 'foreground', pid: held.pid }
  }
  const issued = { kind: manager.kind, file }
  hooks.onStop?.()
  const ran =
    manager.kind === 'launchd'
      ? await runTool(
          ports,
          LAUNCHCTL,
          ['bootout', `${domain(setup)}/${SERVICE_LABEL}`],
          BOOTOUT_TIMEOUT_MS,
        )
      : await runTool(ports, 'systemctl', ['--user', 'stop', SYSTEMD_UNIT], BOOTOUT_TIMEOUT_MS)
  const timedOut = ran.why === 'it took too long'
  if (!ran.ok && (timedOut || (await isLoaded(ports, manager.kind)))) {
    return {
      ok: false,
      reason: timedOut
        ? 'the service did not stop in time (it may still be finishing a GitHub write)'
        : `the service could not be stopped (${ran.why})`,
      advice: timedOut
        ? stillStopping('prowlet reset')
        : `${systemName(manager.kind)} could not stop PRowlet. Run \`prowlet reset\` again, and \`prowlet doctor\` if it fails again.`,
      issued,
    }
  }
  if (manager.kind === 'launchd' && !(await waitUntilUnloaded(ports))) {
    return {
      ok: false,
      reason: `the service did not stop (macOS still lists it ${UNLOAD_WAIT_MS / 1000} s after the stop); it may still be finishing a GitHub write`,
      advice: stillStopping('prowlet reset'),
      issued,
    }
  }
  return { ok: true, state: 'stopped', kind: manager.kind, file }
}

/** Starts the service `stopService` stopped, from its startup file as it is. */
export async function startService(
  ports: ServicePorts,
  stopped: { kind: ServiceKind; file: string },
): Promise<Outcome> {
  const ran =
    stopped.kind === 'launchd'
      ? await bootstrapAgent(ports, stopped.file)
      : await runTool(ports, 'systemctl', ['--user', 'start', SYSTEMD_UNIT])
  if (!ran.ok) {
    return {
      ok: false,
      reason: `${stopped.kind === 'launchd' ? '`launchctl bootstrap`' : '`systemctl --user start`'} failed (${ran.why})`,
      advice: NOT_STARTED(stopped.kind),
    }
  }
  return { ok: true, message: 'Started the background service' }
}

/** Where the service stands after a stop that failed, or after a rollback: running, started again, still stopping, or stopped and not startable. */
export type Recovery =
  | { state: 'running' }
  | { state: 'started' }
  | { state: 'stopping' }
  | { state: 'start_failed'; reason: string; advice?: string }

/**
 * After a stop that was given but reported a failure: looks at the service, gives a job that is still being torn down
 * one more wait, and starts it again when it is down. A service still running is left running.
 */
export async function recoverService(
  ports: ServicePorts,
  stopped: { kind: ServiceKind; file: string },
): Promise<Recovery> {
  let live = (await unitState(ports, stopped.kind)).live
  if (live && stopped.kind === 'launchd') {
    // the stop was given: a job still listed after one more wait is on its way out, and nothing will start it again
    if (!(await waitUntilUnloaded(ports))) return { state: 'stopping' }
    live = false
  }
  if (live) return { state: 'running' }
  const started = await startService(ports, stopped)
  if (started.ok) return { state: 'started' }
  const { reason, advice } = started
  return { state: 'start_failed', reason, ...(advice === undefined ? {} : { advice }) }
}

/**
 * Whether launchd can load an agent from this shell: only a screen login session (`launchctl
 * managername` prints exactly `Aqua`) can. SSH, cron, `sudo -u` and launchd jobs print something
 * else, and a failure to ask counts as no screen. The SSH variables are an extra hint.
 */
async function hasScreenSession(ports: ServicePorts): Promise<boolean> {
  if (overSsh(ports.setup)) return false
  const asked = await runTool(ports, LAUNCHCTL, ['managername'])
  return asked.ok && asked.stdout.trim() === 'Aqua'
}

/**
 * Puts a changed macOS agent file in place without ever leaving the service down. Without a
 * screen session nothing is booted out or written (a new definition could not be loaded from
 * here): the loaded job is restarted as it is and one sentence says to run `prowlet restart` at
 * the screen, which then sees the difference. In a screen session the job is booted out and the
 * new file bootstrapped; when that is refused the previous file is put back and bootstrapped, so
 * the service is as it was.
 */
async function rewriteLaunchd(
  ports: ServicePorts,
  file: string,
  previous: string,
  contents: string,
): Promise<RestartOutcome> {
  const { setup } = ports
  const write = async (text: string): Promise<string | null> => {
    try {
      await setup.files.writeAtomic(file, text, 0o644)
      return null
    } catch (error) {
      return `${file} could not be written (${errorCodeOf(error)})`
    }
  }
  if (!(await hasScreenSession(ports))) {
    const ran = await restartLaunchd(ports)
    if (!ran.ok) return notRestarted('launchd', ran)
    return {
      ok: true,
      message: `Restarted the background service (${file}) as it was`,
      note: 'The startup file has changed, so run `prowlet restart` at the screen (not over SSH or from a script) to load it',
      kind: 'launchd',
    }
  }
  const target = `${domain(setup)}/${SERVICE_LABEL}`
  const out = await runTool(ports, LAUNCHCTL, ['bootout', target], BOOTOUT_TIMEOUT_MS)
  if (!out.ok && (await isLoaded(ports, 'launchd'))) {
    return {
      ok: false,
      reason: `the running service did not stop (${out.why}); it may still be finishing a GitHub write. Run \`prowlet service install\` in a minute`,
      advice: stillStopping('prowlet service install'),
    }
  }
  if (!(await waitUntilUnloaded(ports))) {
    return {
      ok: false,
      reason: `the running service did not stop (macOS still lists it ${UNLOAD_WAIT_MS / 1000} s after the stop); it may still be finishing a GitHub write. Run \`prowlet service install\` in a minute`,
      advice: stillStopping('prowlet service install'),
    }
  }
  const written = await write(contents)
  const loaded = written === null ? await bootstrapAgent(ports, file) : null
  if (loaded !== null && loaded.ok) {
    return {
      ok: true,
      message: `Updated the startup file and restarted the background service (${file})`,
      kind: 'launchd',
    }
  }
  const refusal =
    written ?? bootstrapRefused(setup, file, loaded === null ? 'not run' : loaded.short)
  if (written === null && (await write(previous)) !== null) {
    return {
      ok: false,
      reason: `${refusal}. The service is not loaded and the previous startup file could not be put back: run \`prowlet service install\``,
      advice:
        'PRowlet is not running in the background, and its old startup file could not be put back. Run `prowlet service install`.',
    }
  }
  const back = await bootstrapAgent(ports, file)
  const why = written === null ? 'macOS did not load the new startup file.' : unwritableFile(file)
  return {
    ok: false,
    reason: back.ok
      ? `${refusal}. The new startup file was not loaded; the previous one is back in place and the service is running as before. Run \`prowlet restart\` again once the cause is fixed`
      : `${refusal}. The service is not loaded (${back.why}): run \`prowlet service install\`, or sign out and in at the screen`,
    advice: back.ok
      ? `${why} The old one is back and PRowlet runs as before. Run \`prowlet restart\` again once the cause is fixed.`
      : NOT_STARTED('launchd'),
  }
}

/** Whether this shell is an SSH session: there is no screen session for launchd to load an agent into. */
function overSsh(setup: SetupPorts): boolean {
  return [setup.env['SSH_CONNECTION'], setup.env['SSH_TTY']].some(
    (value) => value !== undefined && value !== '',
  )
}

/**
 * The sentence for a refused `launchctl bootstrap`: only launchctl's exit code, never its own
 * text (it can name paths beyond the agent file). Over SSH there is no screen session to load
 * the agent into, and it loads at the next login at the screen; anywhere else the refusal has
 * another cause (the agent turned off under Login Items, an invalid file), so nothing is
 * promised.
 */
function bootstrapRefused(setup: SetupPorts, file: string, short: string): string {
  const noScreen = overSsh(setup)
  const head = `\`launchctl bootstrap\` failed (${short}); the agent file is in place at ${file}`
  return noScreen
    ? `${head} and loads at your next login at the screen (a session over SSH has no screen to load it into)`
    : `${head} but macOS did not load it; check that PRowlet is allowed under Login Items in System Settings, then run this again`
}

/** What `install` did: nothing (the same file, already loaded), or put the file in place and loaded it. */
export type InstallOutcome =
  | { ok: true; message: string; change: 'none' | 'installed' | 'reloaded'; kind: ServiceKind }
  | Failure

export type InstallOptions = {
  /** Restart a live service even when its file is unchanged (its settings file changed). */
  restart?: boolean
  /** Called before a running service is stopped, which can take up to `BOOTOUT_TIMEOUT_MS`. */
  onStop?: () => void
}

/**
 * Puts the startup file in place and loads it. Idempotent: the same file, already loaded and
 * started by this PRowlet, changes nothing. A live service started by another PRowlet (an update
 * at the same path), or one `options.restart` names, is restarted so it runs this one.
 */
export async function installService(
  ports: ServicePorts,
  options: InstallOptions = {},
): Promise<InstallOutcome> {
  const { setup } = ports
  const manager = await detectManager(setup)
  if (manager.kind === 'none') return noManager(manager.why)
  const built = await buildPlan(ports, manager.kind)
  if (!built.ok) return built
  const { plan } = built

  let existing: string | undefined
  try {
    existing = await setup.files.read(plan.file)
  } catch (error) {
    return unreadableFile(plan.file, `${plan.file} could not be read (${errorCodeOf(error)})`)
  }
  if (existing !== undefined && !isOurs(existing, plan.kind)) return foreign(plan.file)

  const state = await unitState(ports, plan.kind)
  const loaded = state.live
  const changed = existing !== plan.contents
  const restart = loaded && !changed && (options.restart === true || !(await startedByThis(ports)))
  if (!changed && loaded && !restart) {
    return {
      ok: true,
      message: `Already installed and loaded: ${plan.file}`,
      change: 'none',
      kind: plan.kind,
    }
  }
  if (changed) {
    try {
      await setup.files.writeAtomic(plan.file, plan.contents, 0o644)
    } catch (error) {
      return {
        ok: false,
        reason: `${plan.file} could not be written (${errorCodeOf(error)})`,
        advice: `${unwritableFile(plan.file)} Then run \`prowlet service install\`.`,
      }
    }
  }

  const failed = (what: string, ran: { why: string }): Failure => ({
    ok: false,
    reason: `${what} failed (${ran.why})`,
    advice: NOT_STARTED(plan.kind),
  })
  if (loaded) options.onStop?.()
  if (restart) {
    const ran = plan.kind === 'launchd' ? await restartLaunchd(ports) : await restartSystemd(ports)
    if (!ran.ok) return notRestarted(plan.kind, ran)
    return {
      ok: true,
      message: `Restarted the background service (${plan.file})`,
      change: 'reloaded',
      kind: plan.kind,
    }
  }
  if (plan.kind === 'launchd') {
    if (loaded) {
      const out = await runTool(
        ports,
        LAUNCHCTL,
        ['bootout', `${domain(setup)}/${SERVICE_LABEL}`],
        BOOTOUT_TIMEOUT_MS,
      )
      // The new file is loaded only once the old service is gone; bootstrapping beside a job still stopping is refused.
      if (!out.ok && (await isLoaded(ports, 'launchd'))) {
        return {
          ok: false,
          reason: `the running service did not stop (${out.why}); it may still be finishing a GitHub write. The new file is in place: run \`prowlet service install\` again in a minute`,
          advice: stillStopping('prowlet service install'),
        }
      }
      if (!(await waitUntilUnloaded(ports))) {
        return {
          ok: false,
          reason: `the running service did not stop (macOS still lists it ${UNLOAD_WAIT_MS / 1000} s after the stop); it may still be finishing a GitHub write. The new file is in place: run \`prowlet service install\` again in a minute`,
          advice: stillStopping('prowlet service install'),
        }
      }
    }
    const ran = await bootstrapAgent(ports, plan.file)
    if (!ran.ok) {
      return {
        ok: false,
        reason: bootstrapRefused(setup, plan.file, ran.short),
        advice: overSsh(setup)
          ? 'PRowlet is set up, but macOS cannot start it over SSH. It starts at your next login at the screen.'
          : NOT_STARTED('launchd'),
      }
    }
  } else {
    const reload = await runTool(ports, 'systemctl', ['--user', 'daemon-reload'])
    if (!reload.ok) {
      return {
        ok: false,
        reason: `the systemd user manager did not answer (${reload.why}); run \`loginctl enable-linger ${setup.user}\`, sign in again, and retry`,
        advice: `The systemd user manager did not answer. Run \`loginctl enable-linger ${setup.user}\`, sign in again, then run \`prowlet service install\`.`,
      }
    }
    const ran = await runTool(ports, 'systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT])
    if (!ran.ok) return failed('`systemctl --user enable --now`', ran)
    if (loaded) {
      const again = await runTool(
        ports,
        'systemctl',
        ['--user', 'restart', SYSTEMD_UNIT],
        BOOTOUT_TIMEOUT_MS,
      )
      if (!again.ok) return failed('`systemctl --user restart`', again)
    }
  }
  return {
    ok: true,
    message: `${changed ? 'Installed' : 'Loaded'} ${plan.file}`,
    change: loaded ? 'reloaded' : 'installed',
    kind: plan.kind,
  }
}

/**
 * After a systemd install: the sentence to show when the user service would stop at logout (the
 * user's `Linger` is not `yes`), else null. Reads only; it never turns lingering on. A manager
 * that cannot be asked says nothing.
 */
export async function lingerNote(ports: ServicePorts, kind: ServiceKind): Promise<string | null> {
  if (kind !== 'systemd') return null
  const { setup } = ports
  const ran = await runTool(ports, 'loginctl', [
    'show-user',
    setup.user,
    '--property=Linger',
    '--value',
  ])
  if (!ran.ok || ran.stdout.trim() === 'yes') return null
  return `It stops when you log out; to keep it running: \`loginctl enable-linger ${setup.user}\``
}

/** Stops the service and deletes its startup file; settings and history stay. */
export async function removeService(ports: ServicePorts): Promise<Outcome> {
  const { setup } = ports
  const manager = await detectManager(setup)
  if (manager.kind === 'none') return { ok: false, reason: manager.why }
  const file = serviceFile(setup, manager.kind)
  let existing: string | undefined
  try {
    existing = await setup.files.read(file)
  } catch (error) {
    return { ok: false, reason: `${file} could not be read (${errorCodeOf(error)})` }
  }
  if (existing !== undefined && !isOurs(existing, manager.kind)) return foreign(file)

  const loaded = await isLoaded(ports, manager.kind)
  if (existing === undefined && !loaded)
    return { ok: true, message: 'The background service is not installed.' }
  if (loaded) {
    const ran =
      manager.kind === 'launchd'
        ? await runTool(
            ports,
            LAUNCHCTL,
            ['bootout', `${domain(setup)}/${SERVICE_LABEL}`],
            BOOTOUT_TIMEOUT_MS,
          )
        : await runTool(ports, 'systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT])
    if (!ran.ok) {
      return {
        ok: false,
        reason:
          ran.why === 'it took too long'
            ? `the service did not stop in time (it may still be finishing a GitHub write); the file is left in place, run \`prowlet service remove\` again in a minute`
            : `the service could not be stopped (${ran.why})`,
      }
    }
  }
  if (existing !== undefined) {
    try {
      await setup.files.remove(file)
    } catch (error) {
      return { ok: false, reason: `${file} could not be removed (${errorCodeOf(error)})` }
    }
    if (manager.kind === 'systemd') await runTool(ports, 'systemctl', ['--user', 'daemon-reload'])
  }
  return {
    ok: true,
    message: `Removed the background service (${file}); settings and history stay.`,
  }
}

export type ServiceFacts =
  | { kind: 'unsupported' }
  /** Not installable here (CI, a container, no systemd) and nothing installed. */
  | { kind: 'unavailable'; why: string }
  | { kind: 'absent' }
  | { kind: 'foreign' }
  | { kind: 'installed'; loaded: boolean }

/** What `status` shows: is the startup file there, and is it loaded. Never throws. */
export async function serviceFacts(ports: ServicePorts): Promise<ServiceFacts> {
  const { setup } = ports
  const kind: ServiceKind | null =
    setup.platform === 'darwin' ? 'launchd' : setup.platform === 'linux' ? 'systemd' : null
  if (kind === null) return { kind: 'unsupported' }
  try {
    const text = await setup.files.read(serviceFile(setup, kind))
    if (text === undefined) {
      const manager = await detectManager(setup)
      return manager.kind === 'none'
        ? { kind: 'unavailable', why: manager.why }
        : { kind: 'absent' }
    }
    if (!isOurs(text, kind)) return { kind: 'foreign' }
    return { kind: 'installed', loaded: await isLoaded(ports, kind) }
  } catch {
    return { kind: 'absent' }
  }
}

/** The first sign of life the service gave, or why there is none. */
export type Heartbeat =
  | { kind: 'pass' }
  | { kind: 'reviewing' }
  | { kind: 'failed'; failure: FailureKind }
  | { kind: 'none' }

/**
 * Waits for the first sign of life from the service, looking every `pollMs` until `waitMs` has
 * passed (by the injected clock): a review claimed after `since` (the loop does one thing at a
 * time, so no pass is recorded while a review runs), or a watch pass recorded after `since`. A pass
 * that failed is not life: it ends the wait with the failure.
 */
export async function waitForHeartbeat(ports: ServicePorts, since: number): Promise<Heartbeat> {
  const { app, clock, sleeper, setup } = ports
  const { waitMs, pollMs } = setup.heartbeat
  const never = new AbortController().signal
  let store
  try {
    store = await app.openStore()
  } catch {
    return { kind: 'none' }
  }
  try {
    const deadline = clock.now() + waitMs
    for (;;) {
      if (store.listJobs(['reviewing']).some((job) => job.updatedAt >= since)) {
        return { kind: 'reviewing' }
      }
      const state = store.getState()
      if (state.lastPassAt !== null && state.lastPassAt >= since) {
        return state.lastFailure === null
          ? { kind: 'pass' }
          : { kind: 'failed', failure: state.lastFailure.kind }
      }
      if (clock.now() >= deadline) return { kind: 'none' }
      await sleeper.sleep(pollMs, never)
    }
  } finally {
    store.close()
  }
}

/**
 * How recent the last successful watch pass must be for a service nobody just started to count as
 * working. An idle service passes about every two minutes; a review (minutes) records no pass, so a
 * claimed review counts as life instead.
 */
export const RECENT_PASS_MS = 10 * 60_000

/**
 * How long a claimed review can honestly still be running at these timeouts: the checkout's limits (a
 * first clone and two fetches), the time limits of the panel's longest run (the trace, four lens passes, the
 * top-up, the follow-up check and the verifier with a second try each, the cross-examination, the tie-break, the
 * small read pass, and the second trace before an approval with its own cross-examination, verifier (with its second
 * try) and tie-break, and the second check before a request for changes), and a margin. The review runner's two local diff calls (the diff
 * and the changed-file list, 2 minutes each at their limit) take 4 of the margin's 10 minutes, and
 * the GitHub reads (the pull request, then up to three pages of its commits: 4 requests of 30 seconds
 * at their limit, each tried again once after 2 seconds, so about 4 minutes) take another 4.
 */
export function reviewLimitMs(timeouts: Timeouts): number {
  return (
    checkoutLimitMs(timeouts) +
    timeouts.traceMs +
    4 * timeouts.lensMs +
    TOPUP_MAX_BATCHES * timeouts.topupMs +
    timeouts.crossMs +
    // passes asked again because their answer could not be read
    askedAgainLimitMs(timeouts) +
    // the follow-up check and the verifier each have a second try
    4 * timeouts.verifyMs +
    timeouts.tiebreakMs +
    // the second check before a request for changes
    timeouts.verifyMs +
    TOPUP_MAX_ASKS * READ_PASS_TIMEOUT_MS +
    // the second reading before an approval: the trace again, then the checks of what it found
    timeouts.traceMs +
    timeouts.crossMs +
    2 * timeouts.verifyMs +
    timeouts.tiebreakMs +
    10 * 60_000
  )
}

/**
 * The owner's `[timeouts]`, so a service with raised limits is not called dead while a long review is
 * under way. The built-in values when config.toml is missing, unreadable or refused.
 */
export async function configuredTimeouts(app: ServicePorts['app']): Promise<Timeouts> {
  try {
    const file = await app.readConfig()
    if (file.kind !== 'text') return DEFAULT_TIMEOUTS
    const resolved = resolveConfig(file.text, app.systemTimeZone())
    return resolved.ok ? resolved.config.timeouts : DEFAULT_TIMEOUTS
  } catch {
    return DEFAULT_TIMEOUTS
  }
}

/** Whether the service is up after an install, as far as init and `service install` can tell. */
export type Liveness =
  | Heartbeat
  /** Nothing changed and the evidence says it works: a live process and a recent successful pass (or a review under way). */
  | { kind: 'steady'; agoMs: number | null }
  /** Nothing changed and the evidence does not say it works: no process, or no recent successful pass. */
  | {
      kind: 'doubtful'
      why: 'no_process' | 'no_recent_pass' | 'last_failed'
      failure?: FailureKind
    }
  | { kind: 'foreground'; pid: number }

/**
 * Looks at the service after `install`. A PRowlet running in the foreground holds the lock, so
 * the service (which exits non-zero on a held lock and is restarted by its manager) is waiting
 * for it, and that instance's own passes must not count as the service's. When nothing changed
 * the service is not waited for, and "already working" is said only from evidence: the manager
 * reports a live process for it, and the state database shows a successful pass in the last
 * `RECENT_PASS_MS` or a review claimed. Otherwise: the heartbeat.
 */
export async function confirmRunning(
  ports: ServicePorts,
  since: number,
  installed: { change: 'none' | 'installed' | 'reloaded'; kind: ServiceKind },
): Promise<Liveness> {
  let held: { held: false } | { held: true; pid: number } = { held: false }
  try {
    held = await ports.app.lock.inspect()
  } catch {
    // the lock cannot be read: nothing to say about a holder
  }
  const pid = await servicePid(ports, installed.kind)
  if (held.held && held.pid !== pid) return { kind: 'foreground', pid: held.pid }
  if (installed.change !== 'none') return waitForHeartbeat(ports, since)
  if (pid === null) return { kind: 'doubtful', why: 'no_process' }
  return recentLife(ports)
}

async function recentLife(ports: ServicePorts): Promise<Liveness> {
  const now = ports.clock.now()
  let store
  try {
    store = await ports.app.openStore()
  } catch {
    return { kind: 'doubtful', why: 'no_recent_pass' }
  }
  const reviewLimit = reviewLimitMs(await configuredTimeouts(ports.app))
  try {
    if (store.listJobs(['reviewing']).some((job) => now - job.updatedAt <= reviewLimit)) {
      return { kind: 'steady', agoMs: null }
    }
    const state = store.getState()
    if (state.lastPassAt === null || now - state.lastPassAt > RECENT_PASS_MS) {
      return { kind: 'doubtful', why: 'no_recent_pass' }
    }
    if (state.lastFailure !== null) {
      return { kind: 'doubtful', why: 'last_failed', failure: state.lastFailure.kind }
    }
    return { kind: 'steady', agoMs: now - state.lastPassAt }
  } finally {
    store.close()
  }
}

/** How a liveness reads to a person, and whether it counts as the service running. */
/** How the first look at GitHub ended, inside a sentence for a person: "first look at GitHub did not finish". */
export function lookThat(liveness: Liveness): string {
  const failed =
    liveness.kind === 'failed' || (liveness.kind === 'doubtful' && liveness.why === 'last_failed')
  return failed
    ? 'first look at GitHub failed. It keeps trying'
    : 'first look at GitHub did not finish'
}

export function describeLiveness(
  liveness: Liveness,
  logPath: string,
): { ok: boolean; line: string } {
  switch (liveness.kind) {
    case 'pass':
      return { ok: true, line: 'PRowlet is running; its first check is done' }
    case 'reviewing':
      return { ok: true, line: 'PRowlet is running; it is busy with a review' }
    case 'steady':
      return {
        ok: true,
        line:
          liveness.agoMs === null
            ? 'PRowlet was already running in the background, busy with a review; nothing changed'
            : `PRowlet was already running in the background; its last check was ${formatAge(liveness.agoMs)} ago; nothing changed`,
      }
    case 'doubtful': {
      const why =
        liveness.why === 'no_process'
          ? 'it has no running process (it may be restarting in a loop)'
          : liveness.why === 'last_failed' && liveness.failure !== undefined
            ? `its last check failed (${watchFailureSentence(liveness.failure)})`
            : 'no recent successful pass'
      return { ok: false, line: `loaded, but ${why}; check \`prowlet status\` and ${logPath}` }
    }
    case 'foreground':
      return {
        ok: true,
        line: `Another PRowlet is running in the foreground (process ${liveness.pid}); the background service starts by itself when it stops.`,
      }
    case 'failed':
      return {
        ok: false,
        line: `its first check failed (${watchFailureSentence(liveness.failure)}); PRowlet keeps retrying. Check \`prowlet status\` and ${logPath}`,
      }
    case 'none':
      return { ok: false, line: `installed but not running yet (check ${logPath})` }
  }
}
