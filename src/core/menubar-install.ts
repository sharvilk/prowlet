// `prowlet menubar install|remove|status`: build the menu bar's applet on this Mac, start it at login, take it out,
// and say where it stands. macOS only; everywhere else it says it is not built yet and nothing is done.
//
//   install ─► refuse an agent file PRowlet did not write ─► clear any old build folder
//     ─► write the source into menubar/build ─► osacompile -s ─► copy the tiles ─► plutil (agent app, name) ─► codesign -s -
//     ─► stop a loaded agent ─► swap the finished app into place (the old one is kept until the move worked)
//     ─► write the source beside it ─► write the launchd agent ─► load it
//   A failure before the swap leaves the old app, its source and a running agent as they were.
//   remove  ─► stop the agent ─► delete the agent file (only PRowlet's own) ─► delete the applet (only one PRowlet built)
//   status  ─► what is on disk, whether launchd has it loaded, whether it was built by this PRowlet
//
//   <state folder>/menubar/PRowlet.applescript   the source
//   <state folder>/menubar/PRowlet.app           the applet (the tiles are inside it)
//   <state folder>/menubar/build/                where a new one is built; gone again when install ends
//   ~/Library/LaunchAgents/dev.prowlet.menubar.plist
//
// Every program is started through the process port as a file and an argument vector. The service and the reviews never
// depend on any of this: a failure here is reported and nothing else changes.

import type { Ports } from './ports.js'
import type { SetupPorts } from './ports.js'
import {
  LAUNCHCTL,
  SYSTEM_FOLDERS,
  domain,
  folderOf,
  runTool,
  serviceEnvironment,
  stableNodePath,
} from './service.js'
import type { ServicePorts } from './service.js'
import {
  AGENT_LABEL,
  BUILD_FOLDER,
  BUNDLE_MARKER,
  BUNDLE_NAME,
  MENUBAR_FOLDER,
  agentPlist,
  appletSource,
  hasControl,
  isOurAgent,
  plistEdits,
} from './menubar-applet.js'

export type MenubarPorts = ServicePorts & Pick<Ports, 'appletFiles'>

const OSACOMPILE = '/usr/bin/osacompile'
const PLUTIL = '/usr/bin/plutil'
const CODESIGN = '/usr/bin/codesign'
const COMPILE_TIMEOUT_MS = 120_000

/** What a command says on a system that has no menu bar yet. */
export const NOT_BUILT_HERE = 'the menu bar is not built yet on this system'

export type MenubarOutcome =
  | { ok: true; message: string }
  | { ok: 'unsupported'; message: string }
  | { ok: false; reason: string }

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
): Promise<{ nodePath: string; cliPath: string; paths: Paths } | { reason: string }> {
  const { setup, app } = ports
  const nodePath = await stableNodePath(setup)
  const cliPath = setup.cliPath
  const paths = menubarPaths(setup, app.paths.folder)
  const values = [nodePath, cliPath, paths.folder, paths.agent, app.paths.log, setup.home]
  if (!values.every((v) => absolute(v)))
    return { reason: 'a path is not absolute or holds a control character' }
  return { nodePath, cliPath, paths }
}

/** The source this PRowlet would build, for comparing with what is on disk. */
export async function currentSource(ports: ServicePorts): Promise<string | null> {
  const made = await inputs(ports)
  return 'reason' in made ? null : appletSource({ nodePath: made.nodePath, cliPath: made.cliPath })
}

async function bundleThere(setup: SetupPorts, paths: Paths): Promise<'ours' | 'foreign' | 'none'> {
  const found = await setup.files.stat(paths.bundle)
  if (found === undefined) return 'none'
  return found.kind === 'dir' &&
    (await setup.files.exists(`${paths.bundle}/Contents/Resources/${BUNDLE_MARKER}`))
    ? 'ours'
    : 'foreign'
}

async function agentFile(setup: SetupPorts, paths: Paths): Promise<'ours' | 'foreign' | 'none'> {
  const text = await setup.files.read(paths.agent)
  if (text === undefined) return 'none'
  return isOurAgent(text) ? 'ours' : 'foreign'
}

const foreignFile = (file: string): MenubarOutcome => ({
  ok: false,
  reason: `${file} exists and PRowlet did not write it; move it aside, then run again`,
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

export async function installMenubar(ports: MenubarPorts): Promise<MenubarOutcome> {
  const { setup, app, appletFiles } = ports
  if (setup.platform !== 'darwin') return { ok: 'unsupported', message: NOT_BUILT_HERE }
  const made = await inputs(ports)
  if ('reason' in made) return { ok: false, reason: made.reason }
  const { nodePath, cliPath, paths } = made

  if ((await agentFile(setup, paths)) === 'foreign') return foreignFile(paths.agent)
  if ((await bundleThere(setup, paths)) === 'foreign') return foreignFile(paths.bundle)
  const failed = (step: string, why: string): MenubarOutcome => ({
    ok: false,
    reason: `${step} failed: ${why}`,
  })
  const folderFailed: MenubarOutcome = {
    ok: false,
    reason: `the menu bar's folder ${paths.folder} could not be written`,
  }
  const clearBuild = (): Promise<void> =>
    appletFiles.clearBuild(app.paths.folder).catch(() => undefined)
  const source = appletSource({ nodePath, cliPath })

  // The new app is built beside the old one; nothing of the old install is touched until it is whole and signed.
  try {
    await appletFiles.clearBuild(app.paths.folder)
    await setup.files.writeAtomic(paths.builtSource, source, 0o600, true)
  } catch {
    return folderFailed
  }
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
    return { ok: false, reason: 'the owl pictures could not be added to the menu bar app' }
  }
  for (const edit of plistEdits()) {
    const edited = await runTool(ports, PLUTIL, [...edit, paths.builtInfoPlist])
    if (!edited.ok) {
      await clearBuild()
      return failed('plutil', edited.why)
    }
  }
  const signed = await runTool(ports, CODESIGN, ['--force', '--deep', '-s', '-', paths.builtBundle])
  if (!signed.ok) {
    await clearBuild()
    return failed('codesign', signed.why)
  }

  const { loaded: wasLoaded, error: stopFailed } = await unload(ports)
  if (stopFailed !== null) {
    await clearBuild()
    return { ok: false, reason: stopFailed }
  }
  try {
    await appletFiles.swapIn(app.paths.folder)
  } catch {
    await clearBuild()
    // The old app is where it was; the agent that ran it goes back to running it.
    if (wasLoaded) await runTool(ports, LAUNCHCTL, ['bootstrap', domain(setup), paths.agent])
    return { ok: false, reason: `the new menu bar app could not be moved into ${paths.folder}` }
  }
  try {
    await setup.files.writeAtomic(paths.source, source, 0o600, true)
  } catch {
    return folderFailed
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
    return { ok: false, reason: `${paths.agent} could not be written` }
  }
  const loaded = await runTool(ports, LAUNCHCTL, ['bootstrap', domain(setup), paths.agent])
  if (!loaded.ok) {
    return {
      ok: false,
      reason: `launchctl could not start the menu bar (${loaded.why}); it needs a logged-in Mac desktop session`,
    }
  }
  return {
    ok: true,
    message:
      'Menu bar installed: the owl is in your menu bar and starts at login. If it does not show, allow PRowlet under System Settings > Menu Bar.',
  }
}

export async function removeMenubar(ports: MenubarPorts): Promise<MenubarOutcome> {
  const { setup, app, appletFiles } = ports
  if (setup.platform !== 'darwin') return { ok: 'unsupported', message: NOT_BUILT_HERE }
  const made = await inputs(ports)
  if ('reason' in made) return { ok: false, reason: made.reason }
  const { paths } = made
  const agent = await agentFile(setup, paths)
  const bundle = await bundleThere(setup, paths)
  if (agent === 'foreign') return foreignFile(paths.agent)
  if (bundle === 'foreign') return foreignFile(paths.bundle)

  const { error: stopFailed } = await unload(ports)
  if (stopFailed !== null) return { ok: false, reason: stopFailed }
  try {
    if (agent === 'ours') await setup.files.remove(paths.agent)
    if (bundle === 'ours') await appletFiles.removeBundle(paths.bundle, app.paths.folder)
    await setup.files.remove(paths.source)
  } catch {
    return { ok: false, reason: 'the menu bar app could not be removed' }
  }
  return {
    ok: true,
    message:
      agent === 'none' && bundle === 'none'
        ? 'The menu bar was not installed; nothing to remove.'
        : 'Menu bar removed. Reviews were not affected.',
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
  const built = await setup.files.read(paths.source)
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
