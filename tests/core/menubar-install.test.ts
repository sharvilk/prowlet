// `prowlet menubar install|remove|status` and `doctor`'s menu bar check, on a Mac in memory: launchctl, osacompile,
// plutil and codesign are faked, and so are the files they would write. Nothing real is touched.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { runDoctor } from '../../src/core/doctor-checks.js'
import {
  AGENT_LABEL,
  AGENT_MARKER,
  BUNDLE_MARKER,
  appletSource,
  plistEdits,
} from '../../src/core/menubar-applet.js'
import { describeStatus, menubarPaths, menubarStatus } from '../../src/core/menubar-install.js'
import type { Ports, Ran } from '../../src/core/ports.js'
import type { AppletFileFailures } from '../fakes.js'
import { fakePorts, fakeSetup, fakeLinks, memoryAppletFiles, memoryFiles } from '../fakes.js'
import { HOME, ran } from '../setup-rig.js'

const FOLDER = `${HOME}/.prowlet`
const PATHS = menubarPaths(fakeSetup({ home: HOME }), FOLDER)

type Options = {
  platform?: string
  files?: Record<string, string>
  loaded?: boolean
  pid?: number
  /** Results by tool name: osacompile, plutil, codesign, bootstrap, bootout. */
  fail?: Partial<Record<'osacompile' | 'plutil' | 'codesign' | 'bootstrap' | 'bootout', Ran>>
  env?: Record<string, string>
  /** Applet file operations that reject. */
  appletFail?: AppletFileFailures
  /** A write to a path for which this is true rejects. */
  failWrite?: (path: string) => boolean
  /** A read of a path for which this is true rejects, as reading a folder or a file without permission does. */
  failRead?: (path: string) => boolean
  /** What each `launchctl bootstrap` answers, in order, before the usual success. */
  bootstraps?: Ran[]
}

/** An app PRowlet built earlier: the folder and its marker. */
function oldApp(files: ReturnType<typeof memoryFiles>): void {
  files.dirs.set(PATHS.bundle, 0o755)
  files.files.set(`${PATHS.bundle}/Contents/Resources/${BUNDLE_MARKER}`, { text: 'x', mode: 0o644 })
}

function mac(options: Options = {}) {
  const files = memoryFiles(options.files)
  const calls: string[] = []
  const applet = memoryAppletFiles(files, {
    log: calls,
    ...(options.appletFail === undefined ? {} : { fail: options.appletFail }),
  })
  const write = files.writeAtomic
  files.writeAtomic = (path, text, mode, makeParents) =>
    options.failWrite?.(path) === true
      ? Promise.reject(new Error('disk full'))
      : write(path, text, mode, makeParents)
  const read = files.read
  files.read = (path) =>
    options.failRead?.(path) === true ? Promise.reject(new Error('EISDIR')) : read(path)
  const fail: NonNullable<Options['fail']> = { ...options.fail }
  const bootstraps = [...(options.bootstraps ?? [])]
  const state = { loaded: options.loaded ?? false }
  const base = fakePorts()
  const setup = fakeSetup({
    platform: options.platform ?? 'darwin',
    home: HOME,
    files,
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', ...options.env },
    nodePath: '/opt/node/bin/node',
    cliPath: '/opt/prowlet/bin/prowlet.mjs',
  })
  const ports: Ports = {
    ...base,
    appletFiles: applet,
    setup,
    app: {
      ...base.app,
      paths: {
        ...base.app.paths,
        folder: FOLDER,
        log: `${FOLDER}/prowlet.log`,
        config: `${FOLDER}/config.toml`,
      },
    },
    processes: {
      run(file, args) {
        const line = [file.split('/').pop(), ...args].join(' ')
        calls.push(line)
        const tool = file.split('/').pop() as string
        if (line.startsWith('launchctl print')) {
          return Promise.resolve(
            state.loaded
              ? ran(
                  0,
                  `${AGENT_LABEL} = {\n${options.pid === undefined ? '' : `\tpid = ${options.pid}\n`}}\n`,
                )
              : ran(113),
          )
        }
        if (line.startsWith('launchctl bootstrap')) {
          const failed = bootstraps.shift() ?? fail.bootstrap
          if (failed !== undefined) return Promise.resolve(failed)
          state.loaded = true
          return Promise.resolve(ran(0))
        }
        if (line.startsWith('launchctl bootout')) {
          const failed = fail.bootout
          if (failed !== undefined) return Promise.resolve(failed)
          state.loaded = false
          return Promise.resolve(ran(0))
        }
        const failed = fail[tool as 'osacompile' | 'plutil' | 'codesign']
        return Promise.resolve(failed ?? ran(0))
      },
    },
    links: fakeLinks(),
  }
  async function prowlet(...argv: string[]) {
    const out: string[] = []
    const err: string[] = []
    const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports, {
      version: '0',
    })
    return { code, out: out.join(''), err: err.join('') }
  }
  return { prowlet, files, calls, state, applet, ports, fail, options }
}

describe('menubar install', () => {
  it('builds the applet, its pictures and the agent, in order, and loads it', async () => {
    const m = mac()
    const { code, out, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 0, err)
    assert.equal(err, '')
    assert.ok(out.startsWith('Menu bar installed'))
    assert.deepEqual(m.calls, [
      'clearBuild',
      `osacompile -s -o ${PATHS.builtBundle} ${PATHS.builtSource}`,
      'addResources',
      ...plistEdits().map((edit) => `plutil ${edit.join(' ')} ${PATHS.builtInfoPlist}`),
      `codesign --force --deep -s - ${PATHS.builtBundle}`,
      `launchctl print gui/501/${AGENT_LABEL}`,
      'swapIn',
      `launchctl bootstrap gui/501 ${PATHS.agent}`,
    ])
    assert.deepEqual(m.applet.added, [PATHS.builtBundle])
    assert.ok(m.files.dirs.has(PATHS.bundle) && !m.files.dirs.has(PATHS.builtBundle))
  })

  it('adds the pictures between the compile and the first edit, so the signature covers them', async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    const compile = m.calls.findIndex((c) => c.startsWith('osacompile'))
    const pictures = m.calls.indexOf('addResources')
    const firstEdit = m.calls.findIndex((c) => c.startsWith('plutil'))
    const sign = m.calls.findIndex((c) => c.startsWith('codesign'))
    assert.ok(compile < pictures && pictures < firstEdit && firstEdit < sign, m.calls.join(' | '))
  })

  it('writes the source in a private folder, and the agent with its marker and the right paths', async () => {
    const m = mac({ env: { PROWLET_HOME: '/Users/me/state' } })
    await m.prowlet('menubar', 'install')
    const source = m.files.files.get(PATHS.source)
    assert.equal(source?.mode, 0o600)
    assert.equal(m.files.files.has(PATHS.builtSource), false, 'the build folder is gone again')
    assert.equal(
      source?.text,
      appletSource({
        nodePath: '/opt/node/bin/node',
        cliPath: '/opt/prowlet/bin/prowlet.mjs',
        stateFolder: FOLDER,
      }),
    )
    const agent = m.files.files.get(PATHS.agent)
    assert.ok(agent?.text.split('\n')[1] === AGENT_MARKER)
    assert.ok(agent.text.includes(`<string>${PATHS.executable}</string>`))
    assert.ok(agent.text.includes('<key>PROWLET_HOME</key>\n    <string>/Users/me/state</string>'))
    assert.ok(
      agent.text.includes(
        '<key>PATH</key>\n    <string>/opt/node/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>',
      ),
    )
    assert.ok(!m.files.files.get(PATHS.agent)?.text.includes('GH_TOKEN'))
  })

  it('stops a loaded agent only once the new app is built and signed, so a second install is a repair', async () => {
    const m = mac({ loaded: true })
    const { code } = await m.prowlet('menubar', 'install')
    assert.equal(code, 0)
    const stop = m.calls.findIndex((c) => c.startsWith('launchctl bootout'))
    assert.ok(stop > m.calls.findIndex((c) => c.startsWith('codesign')))
    assert.ok(stop < m.calls.indexOf('swapIn'))
    assert.equal(m.applet.swapped, 1)
  })

  it('refuses an agent file or an app it did not write, and changes nothing', async () => {
    const agent = mac({ files: { [PATHS.agent]: '<?xml version="1.0"?>\n<!-- mine -->\n' } })
    const a = await agent.prowlet('menubar', 'install')
    assert.equal(a.code, 1)
    assert.ok(a.err.includes(`${PATHS.agent} exists and PRowlet did not write it`))
    assert.deepEqual(agent.calls, [])

    const foreign = mac()
    foreign.files.dirs.set(PATHS.bundle, 0o755)
    const b = await foreign.prowlet('menubar', 'install')
    assert.equal(b.code, 1)
    assert.ok(b.err.includes(`${PATHS.bundle} exists and PRowlet did not write it`), b.err)
    assert.deepEqual(foreign.calls, [])
    assert.deepEqual(foreign.applet.removed, [])
    assert.equal(foreign.applet.swapped, 0)
  })

  for (const tool of ['osacompile', 'plutil', 'codesign'] as const) {
    it(`says so when ${tool} fails, loads nothing and leaves no build folder`, async () => {
      const m = mac({ fail: { [tool]: ran(1, '', `${tool} said no\n`) } })
      const { code, err } = await m.prowlet('menubar', 'install')
      assert.equal(code, 1)
      assert.ok(err.includes(`${tool} failed: exit 1: ${tool} said no`), err)
      assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootstrap')))
      assert.ok(!m.files.files.has(PATHS.agent))
      assert.equal(m.calls.at(-1), 'clearBuild')
      assert.equal(m.applet.swapped, 0)
    })
  }

  it('leaves the old app, its source and the running agent as they were when a build step fails', async () => {
    const m = mac({ pid: 777 })
    await m.prowlet('menubar', 'install')
    const before = JSON.stringify([...m.files.files].sort())
    const dirsBefore = JSON.stringify([...m.files.dirs].sort())
    for (const tool of ['osacompile', 'plutil', 'codesign'] as const) {
      m.calls.length = 0
      m.fail[tool] = ran(1, '', 'no\n')
      const { code } = await m.prowlet('menubar', 'install')
      assert.equal(code, 1, tool)
      assert.ok(
        !m.calls.some((c) => c.startsWith('launchctl bootout')),
        `${tool}: the agent was not stopped`,
      )
      assert.ok(!m.calls.includes('swapIn') && !m.calls.includes('removeBundle'), tool)
      assert.equal(m.state.loaded, true, `${tool}: still loaded`)
      assert.equal(JSON.stringify([...m.files.files].sort()), before, `${tool}: files as they were`)
      assert.equal(
        JSON.stringify([...m.files.dirs].sort()),
        dirsBefore,
        `${tool}: folders as they were`,
      )
      delete m.fail[tool]
    }
  })

  it('leaves the old install alone when the pictures cannot be added to the new app', async () => {
    const first = mac()
    await first.prowlet('menubar', 'install')
    const m = mac({
      files: Object.fromEntries([...first.files.files].map(([k, v]) => [k, v.text])),
      appletFail: { addResources: true },
      loaded: true,
    })
    m.files.dirs.set(PATHS.bundle, 0o755)
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('the owl pictures could not be added to the menu bar app'), err)
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootout')))
    assert.equal(m.applet.swapped, 0)
    assert.ok(m.files.files.has(PATHS.agent))
    assert.equal(m.calls.at(-1), 'clearBuild')
  })

  it('says so when the menu bar folder cannot be written, before it touches anything', async () => {
    const m = mac({ failWrite: (path) => path === PATHS.builtSource })
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes(`the menu bar's folder ${PATHS.folder} could not be written`), err)
    assert.ok(!m.calls.some((c) => c.startsWith('osacompile') || c.startsWith('launchctl')))
  })

  it('says so when the source cannot be written beside the new app', async () => {
    const m = mac({ failWrite: (path) => path === PATHS.source })
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes(`the menu bar's folder ${PATHS.folder} could not be written`), err)
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('says so when the agent file cannot be written, and loads nothing', async () => {
    const m = mac({ failWrite: (path) => path === PATHS.agent })
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes(`${PATHS.agent} could not be written`), err)
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('keeps the old app and starts the old agent again when the swap fails', async () => {
    const m = mac({ loaded: true, appletFail: { swapIn: true } })
    oldApp(m.files)
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes(`the new menu bar app could not be moved into ${PATHS.folder}`), err)
    assert.ok(m.files.dirs.has(PATHS.bundle))
    assert.equal(m.state.loaded, true, 'the agent that ran the old app runs again')
    assert.equal(m.calls.at(-2), 'clearBuild')
  })

  it('waits for launchd and tries again when the first bootstrap is refused with exit 5', async () => {
    const m = mac({ loaded: true, bootstraps: [ran(5, '', 'Bootstrap failed: 5\n')] })
    const { code, out, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 0, err)
    assert.ok(out.startsWith('Menu bar installed'))
    const boots = m.calls.flatMap((c, i) => (c.startsWith('launchctl bootstrap') ? [i] : []))
    assert.equal(boots.length, 2)
    const between = m.calls.slice((boots[0] as number) + 1, boots[1])
    assert.ok(
      between.some((c) => c.startsWith(`launchctl print gui/501/${AGENT_LABEL}`)),
      'it looked at whether the old job was gone before the second try',
    )
    assert.equal(m.state.loaded, true)
  })

  it('says plainly that launchd was still busy when exit 5 comes back twice, and never blames a desktop session', async () => {
    const m = mac({
      bootstraps: [ran(5, '', 'Bootstrap failed: 5\n'), ran(5, '', 'Bootstrap failed: 5\n')],
    })
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(
      err.includes('launchd was still stopping the old menu bar (exit 5: Bootstrap failed: 5)'),
      err,
    )
    assert.ok(err.includes('starts at your next login'))
    assert.ok(!err.includes('desktop session'))
  })

  it('says another failure to start it in plain words, with the files in place', async () => {
    const m = mac({ fail: { bootstrap: ran(1, '', 'Bootstrap failed: 1\n') } })
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(
      err.includes('launchctl could not start the menu bar (exit 1: Bootstrap failed: 1)'),
      err,
    )
    assert.ok(err.includes('installed and starts at your next login'))
    assert.ok(!err.includes('desktop session'))
  })

  it('succeeds, and says the owl starts at the next login, when there is no desktop session to start it in', async () => {
    const m = mac({
      fail: { bootstrap: ran(125, '', 'Domain does not support specified action\n') },
    })
    const { code, out, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 0, err)
    assert.ok(out.includes('no desktop session'), out)
    assert.ok(out.includes('starts at your next login'))
    assert.ok(m.files.files.has(PATHS.agent))
  })

  it('waits and retries the old agent too: exit 5 on the rollback bootstrap, then success', async () => {
    const m = mac({ loaded: true, appletFail: { swapIn: true }, bootstraps: [ran(5)] })
    oldApp(m.files)
    const { err } = await m.prowlet('menubar', 'install')
    assert.ok(err.includes('the old one is as it was; the menu bar is running again'), err)
    assert.equal(m.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 2)
    assert.equal(m.state.loaded, true)
  })

  it('says the owl stays stopped until the next login, and how to start it, when the old agent will not come back', async () => {
    const m = mac({
      loaded: true,
      appletFail: { swapIn: true },
      fail: { bootstrap: ran(1, '', 'nope\n') },
    })
    oldApp(m.files)
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('launchctl could not start it again (exit 1: nope)'), err)
    assert.ok(err.includes('stays stopped until your next login'))
    assert.ok(err.includes('`prowlet menubar install` starts it now'))
  })

  it('keeps the old app and clears nothing when the swap cannot put it back either', async () => {
    const m = mac({ loaded: true, appletFail: { swapLosesOld: true } })
    oldApp(m.files)
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('the old one could not be put back; it is kept at'), err)
    assert.ok(err.includes('/menubar/previous/PRowlet.app'))
    assert.deepEqual(m.calls.slice(m.calls.indexOf('swapIn') + 1), [], 'nothing after the swap')
    assert.equal(m.applet.cleared, 1, 'only the clear before the build')
  })

  for (const [what, writes] of [
    ['the source cannot be written', PATHS.source],
    ['the agent file cannot be written', PATHS.agent],
  ] as const) {
    it(`starts the agent again when ${what} after the swap`, async () => {
      const options: Options = {}
      const m = mac(options)
      await m.prowlet('menubar', 'install')
      m.calls.length = 0
      m.state.loaded = true
      options.failWrite = (path) => path === writes
      const { code, err } = await m.prowlet('menubar', 'install')
      assert.equal(code, 1)
      assert.ok(err.includes('; the menu bar is running again'), err)
      const boots = m.calls.filter((c) => c.startsWith('launchctl bootstrap'))
      assert.deepEqual(boots, [`launchctl bootstrap gui/501 ${PATHS.agent}`])
      assert.equal(m.state.loaded, true)
    })
  }

  it('says the owl stays stopped when it cannot be started again after a late failure', async () => {
    const options: Options = {}
    const m = mac(options)
    await m.prowlet('menubar', 'install')
    m.state.loaded = true
    options.failWrite = (path) => path === PATHS.source
    m.fail.bootstrap = ran(1, '', 'nope\n')
    const { err } = await m.prowlet('menubar', 'install')
    assert.ok(err.includes('stays stopped until your next login'), err)
  })

  it('does not start anything after a late failure when nothing was running', async () => {
    const m = mac({ failWrite: (path) => path === PATHS.source })
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(!err.includes('running again'))
    assert.ok(!m.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('refuses while another install or remove holds the lock, and touches nothing', async () => {
    const m = mac()
    m.applet.locked = true
    for (const word of ['install', 'remove']) {
      const { code, err } = await m.prowlet('menubar', word)
      assert.equal(code, 1, word)
      assert.ok(
        err.includes('another `prowlet menubar install` or `prowlet menubar remove` is running'),
        err,
      )
    }
    assert.deepEqual(m.calls, [])
    assert.equal(m.files.writes.length, 0)
    assert.equal(m.applet.locked, true, 'a lock that was not ours stays')
  })

  it('takes the lock for an install and a remove and lets it go afterwards, whatever happened', async () => {
    const m = mac()
    assert.equal((await m.prowlet('menubar', 'install')).code, 0)
    assert.equal(m.applet.locks, 1)
    assert.equal(m.applet.locked, false)
    m.fail.codesign = ran(1)
    assert.equal((await m.prowlet('menubar', 'install')).code, 1)
    assert.equal(m.applet.locked, false, 'released after a failure')
    assert.equal((await m.prowlet('menubar', 'remove')).code, 0)
    assert.equal(m.applet.locks, 3)
    assert.equal(m.applet.locked, false)
  })

  it('does not take the lock where there is no menu bar', async () => {
    const m = mac({ platform: 'linux' })
    await m.prowlet('menubar', 'install')
    assert.equal(m.applet.locks, 0)
  })

  it('stops with the reason when a loaded agent will not stop, and the old app stays', async () => {
    const m = mac({ loaded: true, fail: { bootout: ran(1, '', 'busy\n') } })
    oldApp(m.files)
    const { code, err } = await m.prowlet('menubar', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('launchctl could not stop the menu bar (exit 1: busy)'))
    assert.equal(m.applet.swapped, 0)
    assert.ok(m.files.dirs.has(PATHS.bundle))
    assert.equal(m.calls.at(-1), 'clearBuild')
  })

  it('says it is not built yet on Linux and Windows, starts nothing and exits 0', async () => {
    for (const platform of ['linux', 'win32']) {
      for (const word of ['install', 'remove']) {
        const m = mac({ platform })
        const { code, out, err } = await m.prowlet('menubar', word)
        assert.equal(code, 0, platform)
        assert.equal(out, 'the menu bar is not built yet on this system\n')
        assert.equal(err, '')
        assert.deepEqual(m.calls, [])
        assert.equal(m.files.writes.length, 0)
      }
    }
  })

  it('refuses a path with a control character, and builds nothing', async () => {
    const m = mac({ env: {} })
    const bad: Ports = { ...m.ports, setup: { ...m.ports.setup, cliPath: '/opt/pro\nwlet.mjs' } }
    const out: string[] = []
    const err: string[] = []
    const code = await main(
      ['menubar', 'install'],
      { out: (t) => out.push(t), err: (t) => err.push(t) },
      bad,
      { version: '0' },
    )
    assert.equal(code, 1)
    assert.ok(err.join('').includes('control character'))
    assert.deepEqual(m.calls, [])
  })
})

describe('menubar remove', () => {
  it('stops the agent, then deletes its file, its source and the app', async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    m.calls.length = 0
    const { code, out } = await m.prowlet('menubar', 'remove')
    assert.equal(code, 0)
    assert.ok(out.startsWith('Menu bar removed'))
    assert.deepEqual(m.calls, [
      `launchctl print gui/501/${AGENT_LABEL}`,
      `launchctl bootout gui/501/${AGENT_LABEL}`,
      'removeBundle',
    ])
    assert.ok(!m.files.files.has(PATHS.agent))
    assert.ok(!m.files.files.has(PATHS.source))
    assert.ok(!m.files.dirs.has(PATHS.bundle))
    assert.ok(![...m.files.files.keys()].some((k) => k.startsWith(PATHS.bundle)))
  })

  it('is safe to repeat: nothing installed is not an error', async () => {
    const m = mac()
    const { code, out } = await m.prowlet('menubar', 'remove')
    assert.equal(code, 0)
    assert.equal(out, 'The menu bar was not installed; nothing to remove.\n')
  })

  it('never deletes an agent file or an app it did not write', async () => {
    const m = mac({ files: { [PATHS.agent]: 'not ours' } })
    const { code, err } = await m.prowlet('menubar', 'remove')
    assert.equal(code, 1)
    assert.ok(err.includes('did not write it'))
    assert.ok(m.files.files.has(PATHS.agent))

    const app = mac()
    app.files.dirs.set(PATHS.bundle, 0o755)
    const { code: c2 } = await app.prowlet('menubar', 'remove')
    assert.equal(c2, 1)
    assert.deepEqual(app.applet.removed, [])
  })

  it('says so when the app cannot be removed', async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    const stuck = mac({
      files: Object.fromEntries([...m.files.files].map(([k, v]) => [k, v.text])),
      appletFail: { removeBundle: true },
    })
    stuck.files.dirs.set(PATHS.bundle, 0o755)
    const { code, err } = await stuck.prowlet('menubar', 'remove')
    assert.equal(code, 1)
    assert.equal(err, 'prowlet: the menu bar app could not be removed\n')
  })

  it('leaves everything in place when the agent will not stop', async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    const stuck = mac({
      loaded: true,
      files: Object.fromEntries([...m.files.files].map(([k, v]) => [k, v.text])),
      fail: { bootout: ran(1, '', 'busy\n') },
    })
    const { code } = await stuck.prowlet('menubar', 'remove')
    assert.equal(code, 1)
    assert.ok(stuck.files.files.has(PATHS.agent))
  })
})

describe('menubar remove and what it leaves', () => {
  it('records that the owner removed it, and an install takes the record away again', async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    assert.ok(!m.files.files.has(PATHS.removed))
    await m.prowlet('menubar', 'remove')
    assert.ok(m.files.files.has(PATHS.removed))
    await m.prowlet('menubar', 'install')
    assert.ok(!m.files.files.has(PATHS.removed))
  })

  it("deletes the source only when it has PRowlet's marker", async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    m.files.files.set(PATHS.source, { text: 'my own script\n', mode: 0o600 })
    const { code, out } = await m.prowlet('menubar', 'remove')
    assert.equal(code, 0)
    assert.ok(m.files.files.has(PATHS.source), 'left alone')
    assert.ok(out.includes(`${PATHS.source} was left: PRowlet did not write it.`), out)
  })

  it('starts the agent again when removing fails after it was stopped', async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    m.state.loaded = true
    m.applet.removeBundle = () => Promise.reject(new Error('busy'))
    const { code, err } = await m.prowlet('menubar', 'remove')
    assert.equal(code, 1)
    assert.ok(err.includes('could not be removed; the menu bar is running again'), err)
    assert.equal(m.state.loaded, true)
  })
})

describe('a file that cannot be read', () => {
  const odd = (path: string) => path === PATHS.agent

  it("is reported as somebody else's by status and doctor, and install refuses it, without crashing", async () => {
    const m = mac({ failRead: odd })
    assert.deepEqual(await menubarStatus(m.ports), { kind: 'foreign', file: PATHS.agent })
    const check = (await runDoctor(m.ports, null)).find((r) => r.id === 'menubar')
    assert.equal(check?.status, 'warn')
    assert.ok(check.fix?.includes('aside'))
    const status = await m.prowlet('menubar', 'status')
    assert.equal(status.code, 0)
    assert.ok(status.out.includes('PRowlet did not write it'))
    const install = await m.prowlet('menubar', 'install')
    assert.equal(install.code, 1)
    assert.ok(install.err.includes(`${PATHS.agent} exists and PRowlet did not write it`))
    const remove = await m.prowlet('menubar', 'remove')
    assert.equal(remove.code, 1)
    assert.deepEqual(m.calls, [])
  })

  it('does not crash status when the source cannot be read', async () => {
    const m = mac()
    await m.prowlet('menubar', 'install')
    m.options.failRead = (path) => path === PATHS.source
    const status = await menubarStatus(m.ports)
    assert.ok(status.kind === 'installed' && !status.current)
  })
})

describe('menubar status', () => {
  const installed = async (options: Options = {}) => {
    const m = mac(options)
    await m.prowlet('menubar', 'install')
    return m
  }

  it('says it is not built yet elsewhere, and not installed before an install', async () => {
    assert.equal(
      (await mac({ platform: 'linux' }).prowlet('menubar', 'status')).out,
      'Menu bar: the menu bar is not built yet on this system.\n',
    )
    const { out } = await mac().prowlet('menubar', 'status')
    assert.ok(out.startsWith('Menu bar: not installed. It is optional'))
  })

  it('says it is installed and running, with the process, after an install', async () => {
    const m = await installed({ pid: 777 })
    const status = await menubarStatus(m.ports)
    assert.deepEqual(status, {
      kind: 'installed',
      complete: true,
      loaded: true,
      pid: 777,
      current: true,
    })
    assert.equal(describeStatus(status).line, 'Menu bar: installed and running (process 777).')
  })

  it('says it is loaded but not running after a Quit, which is not a fault', async () => {
    const m = await installed()
    const status = await menubarStatus(m.ports)
    assert.ok(status.kind === 'installed' && status.loaded && status.pid === null)
    const described = describeStatus(status)
    assert.equal(described.ok, true)
    assert.equal(described.line, 'Menu bar: installed; not running now (it starts again at login).')
  })

  it('says it was built by another PRowlet or Node when the source differs', async () => {
    const m = await installed()
    m.files.files.set(PATHS.source, { text: 'old', mode: 0o600 })
    const described = describeStatus(await menubarStatus(m.ports))
    assert.equal(described.ok, false)
    assert.ok(described.line.includes('another PRowlet or another Node'))
    assert.equal(described.fix, 'Run `prowlet menubar install`.')
  })

  it('says part of it is missing when the agent file or the app is gone', async () => {
    const m = await installed()
    m.files.files.delete(PATHS.agent)
    const described = describeStatus(await menubarStatus(m.ports))
    assert.equal(described.ok, false)
    assert.ok(described.line.includes('part of it is missing'))
    const noApp = await installed()
    noApp.files.dirs.delete(PATHS.bundle)
    assert.equal(describeStatus(await menubarStatus(noApp.ports)).ok, false)
  })

  it('says a foreign app is there, and that the way out is to move it aside, not to install', async () => {
    const m = mac()
    m.files.dirs.set(PATHS.bundle, 0o755)
    const status = await menubarStatus(m.ports)
    assert.deepEqual(status, { kind: 'foreign', file: PATHS.bundle })
    const described = describeStatus(status)
    assert.equal(described.ok, false)
    assert.equal(described.line, `Menu bar: ${PATHS.bundle} is there and PRowlet did not write it.`)
    assert.equal(described.fix, `Move ${PATHS.bundle} aside, then run \`prowlet menubar install\`.`)
    assert.ok(!described.fix.startsWith('Run '))
    const { out } = await m.prowlet('menubar', 'status')
    assert.ok(out.includes('PRowlet did not write it') && out.includes('aside'))
  })

  it('says a foreign agent file is there the same way, and doctor warns with the same fix', async () => {
    const m = mac({ files: { [PATHS.agent]: 'not ours' } })
    assert.deepEqual(await menubarStatus(m.ports), { kind: 'foreign', file: PATHS.agent })
    const check = (await runDoctor(m.ports, null)).find((r) => r.id === 'menubar')
    assert.equal(check?.status, 'warn')
    assert.ok(check.fix?.includes('aside'))
  })

  it('has the marker it removes only what it built', () => {
    assert.equal(BUNDLE_MARKER, 'written-by-prowlet')
  })
})

describe('doctor', () => {
  it('lists the menu bar on a Mac: fine when it is not installed, a warning when it is stale', async () => {
    const m = mac()
    const none = (await runDoctor(m.ports, null)).find((r) => r.id === 'menubar')
    assert.equal(none?.status, 'ok')
    assert.ok(none.message.startsWith('The menu bar: not installed.'))

    await m.prowlet('menubar', 'install')
    const fine = (await runDoctor(m.ports, null)).find((r) => r.id === 'menubar')
    assert.equal(fine?.status, 'ok')

    m.files.files.set(PATHS.source, { text: 'old', mode: 0o600 })
    const stale = (await runDoctor(m.ports, null)).find((r) => r.id === 'menubar')
    assert.equal(stale?.status, 'warn')
    assert.equal(stale.fix, 'Run `prowlet menubar install`.')
  })

  it('leaves it out where there is no menu bar', async () => {
    const m = mac({ platform: 'linux' })
    assert.equal(
      (await runDoctor(m.ports, null)).some((r) => r.id === 'menubar'),
      false,
    )
  })
})

describe('the hidden words of the command', () => {
  it('refuse anything but their own form with a usage line, and start nothing', async () => {
    const m = mac()
    for (const argv of [
      ['menubar'],
      ['menubar', 'install', 'extra'],
      ['menubar', 'model'],
      ['menubar', 'model', '--json', 'x'],
      ['menubar', 'link'],
      ['menubar', 'link', 'a', 'b'],
    ]) {
      const { code, err } = await m.prowlet(...argv)
      assert.equal(code, 2, argv.join(' '))
      assert.ok(err.includes('usage: prowlet menubar'), err)
    }
    const unknown = await m.prowlet('menubar', 'bogus')
    assert.equal(unknown.code, 2)
    assert.deepEqual(m.calls, [])
  })

  it('are not in the help', async () => {
    const m = mac()
    const help = (await m.prowlet('--help')).out
    assert.ok(help.includes('prowlet menubar install|remove|status'))
    assert.ok(!help.includes('menubar model') && !help.includes('menubar link'))
  })
})
