// `prowlet menubar install|remove|status`: build the menu bar's applet on this Mac, start it at login, take it out,
// and say where it stands. macOS only; everywhere else it says it is not built yet and nothing is done.
//
//   install ─► take the lock ─► refuse an agent file PRowlet did not write ─► clear any old build folder (one PRowlet made)
//     ─► write the source into menubar/build ─► osacompile -s ─► copy the tiles ─► plutil (agent app, name) ─► codesign -s -
//     ─► stop a loaded agent ─► swap the finished app into place (the old one waits in menubar/previous until the move worked)
//     ─► write the source beside it ─► write the launchd agent ─► load it (waiting for launchd to finish with the old job)
//   A failure before the swap leaves the old app, its source and a running agent as they were. A failure after it starts
//   the agent again when one was running, or says plainly that the owl stays stopped until the next login.
//   remove  ─► take the lock ─► stop the agent ─► delete the agent file and the applet (only PRowlet's own) and the source
//     (only with PRowlet's marker) ─► record that the owner removed it, so `init` does not offer it again
//   status  ─► what is on disk, whether launchd has it loaded, whether it was built by this PRowlet
//
//   <state folder>/menubar/PRowlet.applescript   the source
//   <state folder>/menubar/PRowlet.app           the applet (the tiles are inside it)
//   <state folder>/menubar/build/                where a new one is built; gone again when install ends
//   <state folder>/menubar/previous/             where the old app waits during a swap; gone again when it worked
//   <state folder>/menubar/install.lock          there while an install or a remove runs
//   <state folder>/menubar/removed-by-owner      there after `menubar remove`, until the next `menubar install`
//   ~/Library/LaunchAgents/dev.prowlet.menubar.plist
//
// Every program is started through the process port as a file and an argument vector. The service and the reviews never
// depend on any of this: a failure here is reported and nothing else changes.

import type { Ports } from './ports.js'
import type { SetupPorts } from './ports.js'
import {
  LAUNCHCTL,
  SYSTEM_FOLDERS,
  bootstrapAgent,
  domain,
  folderOf,
  runTool,
  serviceEnvironment,
  stableNodePath,
} from './service.js'
import type { Failure, ServicePorts } from './service.js'
import {
  AGENT_LABEL,
  BUILD_FOLDER,
  BUNDLE_MARKER,
  BUNDLE_NAME,
  MENUBAR_FOLDER,
  OldAppKept,
  REMOVED_FILE,
  agentPlist,
  appletSource,
  hasControl,
  isOurAgent,
  isOurSource,
  plistEdits,
} from './menubar-applet.js'

export type MenubarPorts = ServicePorts & Pick<Ports, 'appletFiles'>

const OSACOMPILE = '/usr/bin/osacompile'
const PLUTIL = '/usr/bin/plutil'
const CODESIGN = '/usr/bin/codesign'
export const COMPILE_TIMEOUT_MS = 120_000
/** What a refused bootstrap beside a job that is still stopping reports. */
const BOOTSTRAP_BUSY = 'exit 5'

/** What a command says on a system that has no menu bar yet. */
export const NOT_BUILT_HERE = 'the menu bar is not built yet on this system'

export type MenubarOutcome =
  { ok: true; message: string } | { ok: 'unsupported'; message: string } | Failure

export type Paths = {
  folder: string
  source: string
  bundle: string
  executable: string
  infoPlist: string
  agent: string
  /** Where a new app is built before it is swapped in. */
  build: string
  builtSource: string
  /** Says the build folder was made by PRowlet, so that only such a folder is ever cleared. */
  builtMarker: string
  /** Present after the owner ran `menubar remove`, until the next `menubar install`. */
  removed: string
  builtBundle: string
  builtInfoPlist: string
}

export function menubarPaths(setup: SetupPorts, stateFolder: string): Paths {
  const folder = `${stateFolder}/${MENUBAR_FOLDER}`
  const bundle = `${folder}/${BUNDLE_NAME}`
  const build = `${folder}/${BUILD_FOLDER}`
  return {
    folder,
    source: `${folder}/PRowlet.applescript`,
    bundle,
    executable: `${bundle}/Contents/MacOS/applet`,
    infoPlist: `${bundle}/Contents/Info.plist`,
    agent: `${setup.home}/Library/LaunchAgents/${AGENT_LABEL}.plist`,
    build,
    builtSource: `${build}/PRowlet.applescript`,
    builtMarker: `${build}/${BUNDLE_MARKER}`,
    removed: `${folder}/${REMOVED_FILE}`,
    builtBundle: `${build}/${BUNDLE_NAME}`,
    builtInfoPlist: `${build}/${BUNDLE_NAME}/Contents/Info.plist`,
  }
}

const absolute = (value: string | undefined): value is string =>
  value !== undefined && value.startsWith('/') && !hasControl(value)

/**
 * What the applet's commands run with: Node's folder, then the owner's own absolute PATH entries (so an
 * `open_links_with` command is found as it is in a terminal), then the system's; the account names; and the state
 * folder when the owner moved it.
 */
export async function appletEnvironment(
  setup: SetupPorts,
  nodePath: string,
): Promise<[string, string][]> {
  const owners = (setup.env['PATH'] ?? '').split(':').filter(absolute)
  const path = [...new Set([folderOf(nodePath), ...owners, ...SYSTEM_FOLDERS])].join(':')
  const prowletHome = setup.env['PROWLET_HOME']
  return [
    ['PATH', path],
    ['HOME', setup.home],
    ...serviceEnvironment(setup.env, setup.user).map(([k, v]): [string, string] => [k, v]),
    ...(absolute(prowletHome) ? ([['PROWLET_HOME', prowletHome]] as [string, string][]) : []),
  ]
}

async function inputs(
  ports: ServicePorts,
): Promise<
  { nodePath: string; cliPath: string; stateFolder: string; paths: Paths } | { reason: string }
> {
  const { setup, app } = ports
  const nodePath = await stableNodePath(setup)
  const cliPath = setup.cliPath
  const paths = menubarPaths(setup, app.paths.folder)
  const values = [nodePath, cliPath, paths.folder, paths.agent, app.paths.log, setup.home]
  if (!values.every((v) => absolute(v)))
    return { reason: 'a path is not absolute or holds a control character' }
  return { nodePath, cliPath, stateFolder: app.paths.folder, paths }
}

/** The source this PRowlet would build, for comparing with what is on disk. */
export async function currentSource(ports: ServicePorts): Promise<string | null> {
  const made = await inputs(ports)
  return 'reason' in made ? null : appletSource(made)
}

/** A file's text, or null when there is none or it cannot be read as text (a folder, no permission). */
async function readOrNull(setup: SetupPorts, file: string): Promise<string | null> {
  try {
    return (await setup.files.read(file)) ?? null
  } catch {
    return null
  }
}

async function bundleThere(setup: SetupPorts, paths: Paths): Promise<'ours' | 'foreign' | 'none'> {
  try {
    const found = await setup.files.stat(paths.bundle)
    if (found === undefined) return 'none'
    return found.kind === 'dir' &&
      (await setup.files.exists(`${paths.bundle}/Contents/Resources/${BUNDLE_MARKER}`))
      ? 'ours'
      : 'foreign'
  } catch {
    return 'foreign'
  }
}

/** An agent file that cannot be read as text (a folder, no permission) is somebody else's: it is reported, never touched. */
async function agentFile(setup: SetupPorts, paths: Paths): Promise<'ours' | 'foreign' | 'none'> {
  let text: string | undefined
  try {
    text = await setup.files.read(paths.agent)
  } catch {
    return 'foreign'
  }
  if (text === undefined) return 'none'
  return isOurAgent(text) ? 'ours' : 'foreign'
}

const foreignFile = (file: string): MenubarOutcome => ({
  ok: false,
  reason: `${file} exists and PRowlet did not write it; move it aside, then run again`,
  advice: `PRowlet did not write the file at ${file}, so it left it alone. Move it aside, then try again.`,
})

async function agentLoaded(ports: ServicePorts): Promise<{ loaded: boolean; pid: number | null }> {
  const shown = await runTool(ports, LAUNCHCTL, ['print', `${domain(ports.setup)}/${AGENT_LABEL}`])
  if (!shown.ok) return { loaded: false, pid: null }
  const pid = /^\s*pid = ([1-9]\d{0,9})\s*$/m.exec(shown.stdout)?.[1]
  return { loaded: true, pid: pid === undefined ? null : Number(pid) }
}

/** Stops the agent when launchd has it loaded; `loaded` says whether it was, `error` why it would not stop. */
async function unload(ports: ServicePorts): Promise<{ loaded: boolean; error: string | null }> {
  if (!(await agentLoaded(ports)).loaded) return { loaded: false, error: null }
  const stopped = await runTool(ports, LAUNCHCTL, [
    'bootout',
    `${domain(ports.setup)}/${AGENT_LABEL}`,
  ])
  return {
    loaded: true,
    error: stopped.ok ? null : `launchctl could not stop the menu bar (${stopped.why})`,
  }
}

/** Runs `work` while the install lock is held; a second install or remove meanwhile is told to wait. */
async function locked(
  ports: MenubarPorts,
  work: () => Promise<MenubarOutcome>,
): Promise<MenubarOutcome> {
  const { app, appletFiles } = ports
  let release: (() => Promise<void>) | null
  try {
    release = await appletFiles.lock(app.paths.folder)
  } catch {
    return {
      ok: false,
      reason: `the menu bar's folder could not be written`,
      advice:
        'PRowlet could not write its menu bar folder. Check that you can write to it, then try again.',
    }
  }
  if (release === null) {
    return {
      ok: false,
      reason:
        'another `prowlet menubar install` or `prowlet menubar remove` is running; run this again when it has finished',
    }
  }
  try {
    return await work()
  } finally {
    await release().catch(() => undefined)
  }
}

/** The agent could not be started because launchd has no desktop session to start it in (a remote login). */
const NO_SESSION = 'exit 125'

/**
 * Starts the menu bar's agent again after a failure left it stopped, and says where that ended: the clause that
 * follows the reason of the failure, and the sentence a person reads after the advice.
 */
async function startAgain(
  ports: ServicePorts,
  paths: Paths,
): Promise<{ clause: string; sentence: string }> {
  const started = await bootstrapAgent(ports, paths.agent, AGENT_LABEL)
  return started.ok
    ? { clause: 'the menu bar is running again', sentence: 'The owl is running again.' }
    : {
        clause: `launchctl could not start it again (${started.why}), so the owl stays stopped until your next login; \`prowlet menubar install\` starts it now`,
        sentence: 'The owl stays stopped. Run `prowlet menubar install` to start it.',
      }
}

/** The parts of an install, in order, as `reached` hears each one begin. */
export type InstallPhase = 'build' | 'sign' | 'start'

export async function installMenubar(
  ports: MenubarPorts,
  reached: (phase: InstallPhase) => void = () => undefined,
): Promise<MenubarOutcome> {
  const { setup } = ports
  if (setup.platform !== 'darwin') return { ok: 'unsupported', message: NOT_BUILT_HERE }
  return locked(ports, () => install(ports, reached))
}

async function install(
  ports: MenubarPorts,
  reached: (phase: InstallPhase) => void,
): Promise<MenubarOutcome> {
  const { setup, app, appletFiles } = ports
  const made = await inputs(ports)
  if ('reason' in made) return unusablePaths(made.reason)
  const { nodePath, paths } = made

  if ((await agentFile(setup, paths)) === 'foreign') return foreignFile(paths.agent)
  if ((await bundleThere(setup, paths)) === 'foreign') return foreignFile(paths.bundle)
  const failed = (step: string, why: string): MenubarOutcome => ({
    ok: false,
    reason: `${step} failed: ${why}`,
    advice: BUILD_ADVICE,
  })
  const folderFailed = {
    ok: false as const,
    reason: `the menu bar's folder ${paths.folder} could not be written`,
    advice: `PRowlet could not write its menu bar folder at ${paths.folder}. Check that you can write to it, then run \`prowlet menubar install\`.`,
  }
  const clearBuild = (): Promise<void> =>
    appletFiles.clearBuild(app.paths.folder).catch(() => undefined)
  const source = appletSource(made)
  // Asking for the menu bar again ends an earlier `remove`.
  await setup.files.remove(paths.removed).catch(() => undefined)

  // The new app is built beside the old one; nothing of the old install is touched until it is whole and signed.
  try {
    await appletFiles.clearBuild(app.paths.folder)
    await setup.files.writeAtomic(
      paths.builtMarker,
      'Made by prowlet menubar install.\n',
      0o600,
      true,
    )
    await setup.files.writeAtomic(paths.builtSource, source, 0o600, true)
  } catch {
    return folderFailed
  }
  reached('build')
  const compiled = await runTool(
    ports,
    OSACOMPILE,
    ['-s', '-o', paths.builtBundle, paths.builtSource],
    COMPILE_TIMEOUT_MS,
  )
  if (!compiled.ok) {
    await clearBuild()
    return failed('osacompile', compiled.why)
  }
  try {
    await appletFiles.addResources(paths.builtBundle)
  } catch {
    await clearBuild()
    return {
      ok: false,
      reason: 'the owl pictures could not be added to the menu bar app',
      advice: BUILD_ADVICE,
    }
  }
  for (const edit of plistEdits()) {
    const edited = await runTool(ports, PLUTIL, [...edit, paths.builtInfoPlist])
    if (!edited.ok) {
      await clearBuild()
      return failed('plutil', edited.why)
    }
  }
  reached('sign')
  const signed = await runTool(ports, CODESIGN, ['--force', '--deep', '-s', '-', paths.builtBundle])
  if (!signed.ok) {
    await clearBuild()
    return failed('codesign', signed.why)
  }

  reached('start')
  const { loaded: wasLoaded, error: stopFailed } = await unload(ports)
  if (stopFailed !== null) {
    await clearBuild()
    return {
      ok: false,
      reason: stopFailed,
      advice:
        'macOS could not stop the old owl, so it was not replaced. Run `prowlet menubar install` again.',
    }
  }
  try {
    await appletFiles.swapIn(app.paths.folder)
  } catch (error) {
    if (error instanceof OldAppKept) {
      // Nothing is cleared: the old app is the one thing that must survive this.
      return {
        ok: false,
        reason: `the new menu bar app could not be moved into ${paths.folder} and the old one could not be put back; it is kept at ${error.path}. Move it to ${paths.bundle}, then run \`prowlet menubar install\``,
        advice: `The new owl could not be put in place, and the old one could not be put back. It is kept at ${error.path}. Move it to ${paths.bundle}, then run \`prowlet menubar install\`.`,
      }
    }
    await clearBuild()
    // The old app is where it was; the agent that ran it goes back to running it.
    const again = wasLoaded ? await startAgain(ports, paths) : null
    return {
      ok: false,
      reason: `the new menu bar app could not be moved into ${paths.folder}; the old one is as it was${again === null ? '' : `; ${again.clause}`}`,
      advice: `The new owl could not be put in place, so the old one is as it was.${again === null ? '' : ` ${again.sentence}`}`,
    }
  }
  // The new app is in place. A failure from here on leaves the old agent file (when there is one) pointing at it, so
  // an agent that was running is started again.
  const lateFailure = async (reason: string, advice: string): Promise<MenubarOutcome> => {
    const again =
      wasLoaded && (await agentFile(setup, paths)) === 'ours'
        ? await startAgain(ports, paths)
        : null
    return again === null
      ? { ok: false, reason, advice }
      : { ok: false, reason: `${reason}; ${again.clause}`, advice: `${advice} ${again.sentence}` }
  }
  try {
    await setup.files.writeAtomic(paths.source, source, 0o600, true)
  } catch {
    return lateFailure(folderFailed.reason, folderFailed.advice)
  }

  try {
    await setup.files.writeAtomic(
      paths.agent,
      agentPlist({
        executable: paths.executable,
        env: await appletEnvironment(setup, nodePath),
        logPath: app.paths.log,
        home: setup.home,
      }),
      0o644,
    )
  } catch {
    return lateFailure(
      `${paths.agent} could not be written`,
      `PRowlet could not write the owl's startup file at ${paths.agent}. Check that you can write to that folder, then run \`prowlet menubar install\`.`,
    )
  }
  const loaded = await bootstrapAgent(ports, paths.agent, AGENT_LABEL)
  if (!loaded.ok) {
    if (loaded.short === NO_SESSION) {
      return {
        ok: true,
        message:
          'Menu bar installed. There is no desktop session to start it in right now (a remote login, for one); the owl starts at your next login on this Mac.',
      }
    }
    return {
      ok: false,
      reason:
        loaded.short === BOOTSTRAP_BUSY
          ? `launchd was still stopping the old menu bar (${loaded.why}); the new one is installed and starts at your next login, or run \`prowlet menubar install\` again in a minute`
          : `launchctl could not start the menu bar (${loaded.why}); it is installed and starts at your next login`,
      advice:
        loaded.short === BOOTSTRAP_BUSY
          ? 'macOS was still stopping the old owl. Run `prowlet menubar install` again in a minute.'
          : 'macOS did not start the owl. It is installed and starts at your next login.',
    }
  }
  return {
    ok: true,
    message:
      'Menu bar installed: the owl is in your menu bar and starts at login. If it does not show, allow PRowlet under System Settings > Menu Bar.',
  }
}

const BUILD_ADVICE =
  'macOS could not build the owl. Reviews are not affected. Run `prowlet menubar install` to try again.'

const unusablePaths = (reason: string): MenubarOutcome => ({
  ok: false,
  reason,
  advice:
    'A folder name on this machine holds a character the owl cannot use. Rename it, then run `prowlet menubar install`.',
})

export async function removeMenubar(ports: MenubarPorts): Promise<MenubarOutcome> {
  if (ports.setup.platform !== 'darwin') return { ok: 'unsupported', message: NOT_BUILT_HERE }
  return locked(ports, () => remove(ports))
}

async function remove(ports: MenubarPorts): Promise<MenubarOutcome> {
  const { setup, app, appletFiles } = ports
  const made = await inputs(ports)
  if ('reason' in made) return { ok: false, reason: made.reason }
  const { paths } = made
  const agent = await agentFile(setup, paths)
  const bundle = await bundleThere(setup, paths)
  if (agent === 'foreign') return foreignFile(paths.agent)
  if (bundle === 'foreign') return foreignFile(paths.bundle)

  const { loaded: wasLoaded, error: stopFailed } = await unload(ports)
  if (stopFailed !== null) return { ok: false, reason: stopFailed }
  let leftSource = false
  try {
    // The app goes first: if it cannot be deleted the agent file is still there to start it again.
    if (bundle === 'ours') await appletFiles.removeBundle(paths.bundle, app.paths.folder)
    if (agent === 'ours') await setup.files.remove(paths.agent)
    const text = await readOrNull(setup, paths.source)
    if (text !== null && isOurSource(text)) await setup.files.remove(paths.source)
    else leftSource = text !== null
  } catch {
    const intact =
      wasLoaded &&
      (await agentFile(setup, paths)) === 'ours' &&
      (await bundleThere(setup, paths)) === 'ours'
    const again = intact ? `; ${(await startAgain(ports, paths)).clause}` : ''
    return { ok: false, reason: `the menu bar app could not be removed${again}` }
  }
  // The owner's choice is kept in the state folder, so `init` does not offer the owl again.
  await setup.files
    .writeAtomic(paths.removed, 'Removed by prowlet menubar remove.\n', 0o600, true)
    .catch(() => undefined)
  const note = leftSource ? ` ${paths.source} was left: PRowlet did not write it.` : ''
  return {
    ok: true,
    message:
      agent === 'none' && bundle === 'none'
        ? `The menu bar was not installed; nothing to remove.${note}`
        : `Menu bar removed. Reviews were not affected.${note}`,
  }
}

export type MenubarStatus =
  | { kind: 'unsupported' }
  | { kind: 'not-installed' }
  /** A file is where PRowlet's agent or app goes, and PRowlet did not write it. */
  | { kind: 'foreign'; file: string }
  | {
      kind: 'installed'
      /** The applet and the agent file are both there and are PRowlet's. */
      complete: boolean
      loaded: boolean
      pid: number | null
      /** The applet was built by this PRowlet, from the same node and `prowlet` command. */
      current: boolean
    }

export async function menubarStatus(ports: ServicePorts): Promise<MenubarStatus> {
  const { setup } = ports
  if (setup.platform !== 'darwin') return { kind: 'unsupported' }
  const made = await inputs(ports)
  if ('reason' in made) return { kind: 'not-installed' }
  const { paths } = made
  const agent = await agentFile(setup, paths)
  const bundle = await bundleThere(setup, paths)
  if (agent === 'foreign') return { kind: 'foreign', file: paths.agent }
  if (bundle === 'foreign') return { kind: 'foreign', file: paths.bundle }
  if (agent === 'none' && bundle === 'none') return { kind: 'not-installed' }
  const { loaded, pid } = await agentLoaded(ports)
  const wanted = await currentSource(ports)
  const built = await readOrNull(setup, paths.source)
  return {
    kind: 'installed',
    complete: agent === 'ours' && bundle === 'ours',
    loaded,
    pid,
    current: wanted !== null && built === wanted,
  }
}

/** One sentence for `prowlet menubar status`, and whether it counts as healthy. */
export function describeStatus(status: MenubarStatus): {
  ok: boolean
  line: string
  fix: string | null
} {
  const reinstall = 'Run `prowlet menubar install`.'
  switch (status.kind) {
    case 'unsupported':
      return { ok: true, line: `Menu bar: ${NOT_BUILT_HERE}.`, fix: null }
    case 'not-installed':
      return {
        ok: true,
        line: 'Menu bar: not installed. It is optional; `prowlet menubar install` adds it.',
        fix: null,
      }
    case 'foreign':
      return {
        ok: false,
        line: `Menu bar: ${status.file} is there and PRowlet did not write it.`,
        fix: `Move ${status.file} aside, then run \`prowlet menubar install\`.`,
      }
    case 'installed': {
      if (!status.complete) {
        return {
          ok: false,
          line: 'Menu bar: installed, but part of it is missing.',
          fix: reinstall,
        }
      }
      if (!status.current) {
        return {
          ok: false,
          line: 'Menu bar: built by another PRowlet or another Node than this one.',
          fix: reinstall,
        }
      }
      return {
        ok: true,
        line:
          status.pid !== null
            ? `Menu bar: installed and running (process ${status.pid}).`
            : status.loaded
              ? 'Menu bar: installed; not running now (it starts again at login).'
              : 'Menu bar: installed; not loaded (it starts at login).',
        fix: null,
      }
    }
  }
}
