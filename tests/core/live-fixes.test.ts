// What the drawing says when something does not go to plan: what was written, what a cancelled question leaves, where
// plain lines go, and that each step is ticked only once it happened.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { commandsIn, progress, wantsLive } from '../../src/core/progress.js'
import type { Ports } from '../../src/core/ports.js'
import { runDoctor } from '../../src/core/doctor-checks.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'
import { liveRun } from '../liveRun.js'
import type { LiveRun } from '../liveRun.js'
import { fakeLive } from '../liveScreen.js'
import type { FakeLive } from '../liveScreen.js'
import { SCENARIOS } from '../plainScenarios.js'
import { machine, plistOf, seedFolder } from '../resetRig.js'
import { CONFIG, HOME, LOG, PLIST, ran, rig } from '../setup-rig.js'
import type { Options } from '../setup-rig.js'

const INIT = ['init', '--yes', '--repos', 'octo/app']
const KEPT = '[github]\naccount = "octo-cat"\n[repos."octo/app"]\n'
const REFUSED = ran(5, '', 'refused\n')

const at = async (options: Options, ...argv: string[]): Promise<LiveRun> =>
  liveRun((await rig(options)).ports, argv)

const has = (screen: string, ...parts: string[]): void => {
  for (const part of parts) assert.ok(screen.includes(part), `${part}\nnot in:\n${screen}`)
}
const lacks = (screen: string, ...parts: string[]): void => {
  for (const part of parts) assert.ok(!screen.includes(part), `${part}\nin:\n${screen}`)
}
/** The screen with the wrapping of the help block undone. */
const flat = (screen: string): string => screen.replace(/\n\s+/g, ' ')

/** Runs a command and keeps the screen as it was when a program whose line starts so was asked to run. */
async function screenAt(
  ports: Ports,
  argv: readonly string[],
  starts: string,
): Promise<{ done: LiveRun; screen: string }> {
  const terminal = fakeLive(100)
  let screen: string | undefined
  const watched: Ports = {
    ...ports,
    processes: {
      run(file, args, options) {
        const line = [file.split('/').pop(), ...args].join(' ')
        if (line.startsWith(starts)) screen ??= terminal.text()
        return ports.processes.run(file, args, options)
      },
    },
  }
  const done = await liveRun(watched, argv, terminal)
  assert.ok(screen !== undefined, `${starts} never ran`)
  return { done, screen }
}

describe('init says what a failed run left behind', () => {
  it('does not say nothing was written once the startup file is', async () => {
    const r = await rig({ files: { [CONFIG]: KEPT }, load: REFUSED })
    const failed = await liveRun(r.ports, ['init', '--yes'])
    assert.equal(failed.code, 3)
    has(
      flat(failed.screen),
      'Your settings are kept as they were. The startup file is in place and the service is not loaded.',
    )
    lacks(failed.screen, 'Nothing was written', '          prowlet init')
  })

  it('says the service is loaded when only the first check never came', async () => {
    const failed = await at({ files: { [CONFIG]: KEPT } }, 'init', '--yes')
    assert.equal(failed.code, 3)
    has(
      flat(failed.screen),
      'Your settings are kept as they were. The startup file is in place and the service is loaded.',
    )
    lacks(failed.screen, 'Nothing was written', '          prowlet init')
  })

  it('says nothing was written, and offers init again, when nothing was', async () => {
    const r = await rig({ files: { [CONFIG]: KEPT, [PLIST]: await plistOf() }, load: REFUSED })
    const failed = await liveRun(r.ports, ['init', '--yes'])
    has(
      flat(failed.screen),
      'Nothing was written. Your settings are kept as they were. The startup file is in place and the service is not loaded.',
    )
    has(failed.screen, '          prowlet init\n')
  })

  it('says what to do in one plain sentence, with the commands', async () => {
    const failed = await at({ load: REFUSED }, ...INIT)
    has(
      flat(failed.screen),
      '(● ●)? macOS did not start PRowlet in the background. Check that PRowlet is allowed under Login Items in System Settings, then run `prowlet service install`.',
      "The service's output goes to ~/.prowlet/prowlet.log.",
    )
    lacks(failed.screen, 'configured ✔', LOG, '          launchctl')
    assert.match(failed.screen, /✖ +Background service +`launchctl bootstrap` failed \(exit 5\)/)
  })
})

describe('a question cancelled after something was written', () => {
  const owlCancelled = async (options: Options, answers: string[]): Promise<string> => {
    const r = await rig({ interactive: true, answers, passOnSleep: 1, ...options })
    r.ports.setup.terminal.interrupted = () => true
    // --plain: a terminal that draws nothing asks the background and owl questions as it goes
    const { code, err } = await r.prowlet('init', '--plain')
    assert.equal(code, 130, err)
    assert.ok(r.files.files.has(PLIST))
    return err
  }

  it('says what is there when the service was set up before the owl question', async () => {
    assert.equal(
      await owlCancelled({ files: { [CONFIG]: KEPT } }, ['n', 'y']),
      'prowlet: stopped at a question. Your settings are kept as they were. The startup file is in place and the service is running.\n',
    )
  })

  it('says the same on a fresh setup', async () => {
    assert.equal(
      await owlCancelled({}, ['octo/app', '', 'n', 'y']),
      'prowlet: stopped at a question. Your settings are saved. The startup file is in place and the service is running.\n',
    )
  })
})

describe('a cancelled question ends init', () => {
  const answers = ['octo/app', '', '', '', '']
  const run = async (
    options: Options,
    interrupted: boolean,
    ...argv: string[]
  ): Promise<{ done: LiveRun; files: Map<string, unknown>; asked: string[] }> => {
    const r = await rig({ interactive: true, ...options })
    r.ports.setup.terminal.interrupted = () => interrupted
    const done = await liveRun(r.ports, argv.length === 0 ? ['init'] : argv)
    return { done, files: r.files.files, asked: r.terminal.asked }
  }

  for (const [at_, name] of [
    'repositories',
    'webhook',
    'own pull requests',
    'background',
    'owl',
  ].entries()) {
    it(`at the ${name} question: nothing on disk, 130 for Ctrl-C and 1 for Ctrl-D`, async () => {
      for (const [interrupted, code] of [
        [true, 130],
        [false, 1],
      ] as const) {
        const { done, files, asked } = await run({ answers: answers.slice(0, at_) }, interrupted)
        assert.equal(done.code, code, done.screen)
        assert.equal(asked.length, at_ + 1)
        has(done.screen, 'prowlet: stopped at a question. Nothing was written.')
        lacks(done.screen, 'Setting up PRowlet')
        assert.equal(files.size, 0)
        assert.ok(done.terminal.cursorShown() && done.terminal.timers.size === 0)
      }
    })
  }

  it('at the question about changes, and at a webhook line read with --webhook -', async () => {
    const changes = await run({ files: { [CONFIG]: KEPT } }, true, 'init', '--repos', 'octo/other')
    assert.equal(changes.done.code, 130)
    assert.deepEqual(changes.asked, ['Apply these changes? [y/N] '])
    assert.equal(changes.files.size, 1)
    const line = await run({}, true, 'init', '--webhook', '-')
    assert.equal(line.done.code, 130)
    assert.equal(line.files.size, 0)
  })

  it('changes nothing where standard input is no terminal', async () => {
    const r = await rig({})
    const { code, err } = await r.prowlet('init', '--webhook', '-')
    assert.equal(code, 2)
    assert.equal(err, 'prowlet: --webhook - needs the address as one line on standard input\n')
  })
})

describe('a standard error that is not a terminal', () => {
  it('gets the plain lines a script gets, and no colour', async () => {
    const script = await (
      await rig({ loaded: true, files: { [PLIST]: await plistOf() } })
    ).prowlet('restart')
    const r = await rig({ loaded: true, files: { [PLIST]: await plistOf() } })
    const terminal = fakeLive(100, 40, true, false)
    let err = ''
    const code = await main(
      ['restart'],
      { out: terminal.write, err: (text) => (err += text) },
      { ...r.ports, live: terminal },
      { version: '0' },
    )
    assert.equal(code, 1)
    assert.equal(err, script.err)
    assert.ok(!err.includes('\x1b'))
    has(terminal.text(), '✖   First look at GitHub', '(● ●)?', '          prowlet status')
  })

  for (const [command, options] of [
    ['doctor', { claude: ran(1, '{"loggedIn":false}\n') }],
    ['init', { claude: ran(1, '{"loggedIn":false}\n') }],
    ['init', { gh: ran(1, '', 'not logged in\n') }],
  ] as const) {
    it(`${command} writes a script's standard error when only that is not a terminal`, async () => {
      const argv = command === 'init' ? INIT : [command]
      const script = await (await rig(options)).prowlet(...argv)
      const terminal = fakeLive(100, 40, true, false)
      let err = ''
      await main(
        argv,
        { out: terminal.write, err: (text) => (err += text) },
        { ...(await rig(options)).ports, live: terminal },
        { version: '0' },
      )
      assert.equal(err, script.err)
      has(terminal.text(), '(● ●)?')
    })
  }
})

describe('a failure at a terminal is told in plain sentences', () => {
  /** What follows the eyes, unwrapped. */
  const help = (screen: string): string => flat(screen).split('(● ●)?')[1] ?? ''

  it('has no nested brackets and no error code, in every scripted run', async () => {
    for (const scenario of SCENARIOS) {
      const live = fakeLive(100)
      await scenario.run({
        ports: (ports) => ({ ...ports, live }),
        tap: (text) => live.write(text),
      })
      const said = help(live.text())
      assert.doesNotMatch(said, /\([^()]*\(|\(E[A-Z]+\)|\(exit /, `${scenario.name}: ${said}`)
    }
  })

  it('a first look that never finished', async () => {
    const failed = await at({}, ...INIT)
    has(
      help(failed.screen),
      'PRowlet is installed, but its first look at GitHub did not finish. Run `prowlet doctor` to see why.',
    )
    assert.match(failed.screen, /✖ +First look at GitHub +installed but not running yet/)
  })

  it('a first look that failed, after init and after a restart', async () => {
    const failOnSleep = { call: 1, kind: 'network' } as const
    const fresh = await at({ failOnSleep }, ...INIT)
    has(
      help(fresh.screen),
      'PRowlet is installed, but its first look at GitHub failed. It keeps trying. Run `prowlet doctor` to see why.',
    )
    const files = { [PLIST]: await plistOf() }
    const again = await at({ failOnSleep, loaded: true, files }, 'restart')
    has(
      help(again.screen),
      'PRowlet was restarted, but its first look at GitHub failed. It keeps trying. Run `prowlet status`',
    )
  })

  it('a changed startup file whose old service does not stop: the command named starts it', async () => {
    const files = { [PLIST]: `${await plistOf()}<!-- older -->\n` }
    const never = { loaded: true, files, stopsAfterPrints: Number.POSITIVE_INFINITY }
    const stuck = await at(never, 'restart')
    has(help(stuck.screen), 'Run `prowlet service install` in a minute.')
    lacks(help(stuck.screen), 'Run `prowlet restart`')
    const plain = await at(never, 'restart', '--plain')
    has(plain.screen, 'Run `prowlet service install` in a minute')
    // a minute later the old service is gone: that command brings it back, and a restart could not
    const later = { files, passOnSleep: 1 }
    assert.equal((await at(later, 'service', 'install')).code, 0)
    assert.notEqual((await at(later, 'restart')).code, 0)
  })

  it('a menu bar app launchd refuses during init: it is there, and starts at the next login', async () => {
    const accepted = ran(0)
    const refused = ran(1, '', 'refused\n')
    const done = await at({ bootstrapResults: [accepted], load: refused, passOnSleep: 1 }, ...INIT)
    has(
      flat(done.screen),
      'macOS did not start the owl. It is installed and starts at your next login.',
    )
    lacks(flat(done.screen), 'was not added')
  })

  it('an account `gh` does not name marks the GitHub step', async () => {
    const failed = await at({ gh: ran(0, '{"hosts":{}}\n') }, ...INIT)
    assert.match(failed.screen, /✖ +GitHub sign-in/)
    assert.notEqual(failed.code, 0)
  })

  it('a restart with nothing installed', async () => {
    const failed = await at({}, 'restart')
    has(
      help(failed.screen),
      'PRowlet is not set up to run in the background. Run `prowlet service install` to set it up.',
    )
  })

  it('a menu bar app launchd refuses', async () => {
    const failed = await at({ load: ran(1, '', 'refused\n') }, 'menubar', 'install')
    has(
      help(failed.screen),
      'macOS did not start the owl. It is installed and starts at your next login.',
    )
    assert.match(failed.screen, /✖ +Start it +launchctl could not start the menu bar/)
  })

  it('a reset while another PRowlet runs in a terminal', async () => {
    const r = await machine({
      rig: { loaded: true, files: { [PLIST]: await plistOf() } },
      lockHeldBy: 4242,
    })
    await seedFolder()
    const failed = await liveRun(r.ports, ['reset', '--yes'])
    has(
      help(failed.screen),
      'Another PRowlet is running in this state folder, as process 4242, so nothing was changed. Stop it with Ctrl-C in its terminal, then run `prowlet reset` again.',
    )
    assert.match(failed.screen, /✖ +Stop the service +another PRowlet is running/)
  })
})

describe('after Ctrl-Z and `bg`', () => {
  const stopped = () => {
    const terminal = fakeLive(100)
    const clock = fixedClock(0)
    const io = { out: terminal.write, err: terminal.write }
    const view = progress({ io, clock, env: {}, terminal, plain: false })
    view.begin('T', [{ id: 'a', name: 'One' }])
    view.start('a')
    const [job] = [...terminal.jobs]
    assert.ok(job !== undefined)
    job.suspend()
    terminal.write('$ bg\n$ typing')
    terminal.inFront = false
    return { terminal, clock, view, job }
  }

  it('draws nothing and keeps the cursor shown until it is in the foreground again', () => {
    const { terminal, clock, view, job } = stopped()
    job.resume()
    assert.equal(terminal.asks, 1)
    for (let ms = 150; ms <= 3_000; ms += 150) {
      clock.set(ms)
      terminal.tick()
    }
    assert.equal(terminal.text(), '$ bg\n$ typing')
    assert.ok(terminal.cursorShown())
    assert.ok(terminal.asks <= 4, `asked ${terminal.asks} times`)
    view.pause()
    assert.equal(terminal.text(), '$ bg\n$ typing')
    view.start('a')
    assert.equal(terminal.text(), '$ bg\n$ typing')
    assert.ok(terminal.cursorShown())
    terminal.write('\n')
    terminal.inFront = true
    clock.set(5_000)
    terminal.tick()
    has(terminal.text(), '$ typing', 'One')
    assert.ok(!terminal.cursorShown())
    view.dispose()
  })

  it('draws again when the waiting line it was stopped on has ended before it was told to go on', () => {
    const terminal = fakeLive(100)
    const io = { out: terminal.write, err: terminal.write }
    const view = progress({ io, clock: fixedClock(0), env: {}, terminal, plain: false })
    view.waiting('Looking')
    const [job] = [...terminal.jobs]
    assert.ok(job !== undefined)
    job.suspend()
    view.clear()
    view.begin('T', [{ id: 'a', name: 'One' }])
    view.start('a')
    has(terminal.text(), 'One')
    view.dispose()
  })

  it('goes quiet when it is continued in the background without having been told of a stop', () => {
    const { terminal, view, job } = stopped()
    terminal.inFront = true
    job.resume()
    terminal.inFront = false
    terminal.write('$ typing')
    const before = terminal.text()
    job.resume()
    terminal.tick()
    assert.equal(terminal.text(), before)
    assert.ok(terminal.cursorShown())
    view.dispose()
  })

  for (const continued of [true, false]) {
    it(`leaves the final list when the work ends ${continued ? 'in the background' : 'before it was drawn again'}`, () => {
      const { terminal, view, job } = stopped()
      if (continued) job.resume()
      terminal.write('\n')
      view.done('a', 'found')
      view.end(0)
      assert.match(terminal.text(), /✔ +One +found/)
      assert.ok(terminal.cursorShown())
    })
  }
})

describe('the rest of what is shown', () => {
  it('keeps the note restart has about the startup file', async () => {
    const done = await at(
      {
        loaded: true,
        files: { [PLIST]: await plistOf() },
        passOnSleep: 1,
        tools: { git: '/usr/bin/git', gh: '/opt/homebrew/bin/gh' },
      },
      'restart',
    )
    assert.equal(done.code, 0)
    has(done.screen, 'The startup file could not be refreshed (', 'run `prowlet service install`.')
  })

  it('offers only the prowlet, gh and claude commands a sentence names', () => {
    assert.deepEqual(
      commandsIn([
        '`launchctl bootstrap` failed; run `kill 12` or `mv a b`, then `claude auth login`',
      ]),
      ['claude auth login'],
    )
  })

  it('shows the home folder as ~ in a failed step and beside what to type', () => {
    const terminal = fakeLive(100)
    const io = { out: terminal.write, err: terminal.write }
    const env = {}
    const view = progress({
      io,
      clock: fixedClock(0),
      env,
      terminal,
      plain: false,
      home: '/Users/sam',
    })
    view.begin('T', [{ id: 'a', name: 'Settings' }])
    view.start('a')
    view.error('prowlet: /Users/sam/.prowlet/config.toml could not be written \x1b[2J (EACCES)')
    view.end(1, { rest: 'Kept in /Users/sam. Run `chmod 600 ~/.prowlet/config.toml`.' })
    has(terminal.text(), '✖   Settings   ~/.prowlet/config.toml', 'Kept in ~.')
    has(flat(terminal.text()), 'Run `chmod 600 ~/.prowlet/config.toml`.')
    lacks(terminal.text(), 'REDACTED', '/Users/sam')
    lacks(terminal.raw.join(''), '\x1b[2J')
  })

  it('draws nothing where CI is set', () => {
    for (const CI of ['1', 'true']) assert.ok(!wantsLive(fakeLive(), { CI }, false), CI)
    for (const CI of ['', 'false']) assert.ok(wantsLive(fakeLive(), { CI }, false), CI)
  })

  it('says "changed" of a change that was made', async () => {
    const done = await at(
      { files: { [CONFIG]: KEPT }, passOnSleep: 1 },
      'init',
      '--yes',
      '--repos',
      'octo/other',
    )
    has(done.screen, `${CONFIG} changed:`)
    lacks(done.screen, 'would change')
    const asked = await at(
      { files: { [CONFIG]: KEPT }, interactive: true, answers: ['y', 'n', 'n'], passOnSleep: 1 },
      'init',
      '--repos',
      'octo/other',
    )
    has(asked.screen, 'would change:', 'Changed it.')
  })

  it('has a step running, with its words, while recorded ids are read', async () => {
    const store = await openWatchStore(':memory:')
    store.pinRepository('octo/app', '5001', 1000)
    const r = await rig({ files: { [CONFIG]: KEPT }, store, passOnSleep: 1 })
    const terminal = fakeLive(100)
    let during = ''
    r.ports.app.github = () => {
      const read = (): Promise<never> => {
        r.clock.set(r.clock.now() + 5_000)
        terminal.tick()
        during = terminal.text()
        return Promise.reject(new Error('no answer'))
      }
      return new Proxy({}, { get: () => read }) as ReturnType<Ports['app']['github']>
    }
    await liveRun(r.ports, ['init', '--yes'], terminal)
    has(during, '(', 'Settings', '5 s, can take up to 30 s', 'Checking the recorded repository ids')
  })

  it('counts the seconds of the sign-in check before the questions', async () => {
    const r = await rig({ interactive: true, answers: ['octo/app', '', 'n', 'n'] })
    const terminal = fakeLive(100)
    let during = ''
    const { run } = r.ports.processes
    r.ports.processes.run = (file, args, options) => {
      if (file.endsWith('/claude')) {
        r.clock.set(r.clock.now() + 3_000)
        terminal.tick()
        during = terminal.text()
      }
      return run(file, args, options)
    }
    await liveRun(r.ports, ['init'], terminal)
    has(during, 'Looking at your sign-ins · 3 s')
  })

  it('says where the choices are', async () => {
    const done = await at({ passOnSleep: 1 }, 'doctor')
    has(done.screen, '`prowlet doctor --plain` lists the choices.')
    lacks(done.screen, 'your choice, below')
  })

  for (const [command, options] of [
    ['init', { lockHeldBy: 4242, passOnSleep: 1 }],
    ['restart', { loaded: true, lockHeldBy: 4242 }],
  ] as const) {
    it(`${command} shows the foreground sentence whole and ticks no first look`, async () => {
      const files: Record<string, string> =
        command === 'restart' ? { [PLIST]: await plistOf() } : {}
      const done = await at({ ...options, files }, ...(command === 'init' ? INIT : ['restart']))
      assert.equal(done.code, 0)
      has(done.screen, '○   First look at GitHub', 'Another PRowlet is running in the foreground')
      has(done.screen, command === 'init' ? 'when it stops.' : 'Nothing was restarted.')
      lacks(done.screen, '✔   First look', '✔   Restart the service')
    })
  }

  it('has no menu bar step on Linux', async () => {
    const done = await at({ platform: 'linux', files: { '/run/systemd/system': '' } }, 'doctor')
    has(done.screen, '5 steps')
    lacks(done.screen, 'Menu bar   ')
  })

  it('names --plain in the help of each command that takes it', async () => {
    const { out } = await (await rig()).prowlet('--help')
    const rows = out.split('\n')
    for (const name of ['init', 'restart', 'reset', 'menubar', 'ask', 'doctor']) {
      const from = rows.findIndex((row) => row.startsWith(`  prowlet ${name}`))
      assert.match(rows.slice(from, from + 2).join(' '), /--plain/, name)
    }
    assert.ok(out.includes(HOME) === false)
  })
})

describe('a step is ticked only once it happened', () => {
  it('menubar install: build, signing and start', async () => {
    for (const [starts, name] of [
      ['osacompile', 'Build the owl'],
      ['codesign', 'Sign it'],
      ['launchctl bootstrap', 'Start it'],
    ] as const) {
      const { screen } = await screenAt((await rig()).ports, ['menubar', 'install'], starts)
      lacks(screen, `✔   ${name}`)
    }
  })

  it('reset: the move', async () => {
    const r = await machine({
      rig: { loaded: true, files: { [PLIST]: await plistOf() } },
    })
    await seedFolder()
    const terminal = fakeLive(100)
    let during = ''
    const { moveAside } = r.ports.app.history
    r.ports.app.history.moveAside = (stamp) => {
      terminal.tick()
      during = terminal.text()
      return moveAside(stamp)
    }
    const done = await liveRun(r.ports, ['reset', '--yes'], terminal)
    assert.equal(done.code, 0, done.screen)
    has(during, 'Move the history aside')
    lacks(during, '✔   Move the history aside')
  })

  it('doctor: a group is reported once, with the results of its checks', async () => {
    const r = await rig({ passOnSleep: 1 })
    const reported: [string, number][] = []
    await runDoctor(r.ports, null, null, (stage, found) => {
      if (found !== undefined) reported.push([stage, found.length])
    })
    assert.deepEqual(
      reported.map(([stage]) => stage),
      ['mac', 'signIns', 'service', 'settings', 'versions', 'menubar'],
    )
    for (const [stage, count] of reported) assert.ok(count > 0, stage)
  })

  it('doctor keeps its warnings at a terminal', async () => {
    const done = await at({ passOnSleep: 1 }, 'doctor')
    has(done.screen, '! The GitHub token carries broad scopes', 'with ')
  })
})

describe('the seconds and the waiting line', () => {
  it('draws nothing while stopped from the keyboard, and the list once when it goes on', () => {
    const terminal = fakeLive()
    const clock = fixedClock(0)
    const view = progress({
      io: { out: terminal.write, err: terminal.write },
      clock,
      env: {},
      terminal,
      plain: false,
    })
    view.begin('T', [{ id: 'a', name: 'One' }])
    view.start('a')
    const [job] = [...terminal.jobs]
    assert.ok(job !== undefined)
    job.suspend()
    assert.equal(terminal.text(), '')
    assert.ok(terminal.cursorShown())
    clock.set(3_000)
    terminal.tick()
    assert.equal(terminal.text(), '')
    terminal.write('fg\n')
    job.resume()
    job.resume()
    assert.ok(!terminal.cursorShown())
    assert.equal(terminal.text().split('One').length, 2, terminal.text())
    view.dispose()
    assert.equal(terminal.jobs.size, 0)
  })

  it('counts from when the step first started', () => {
    const terminal: FakeLive = fakeLive()
    const clock = fixedClock(0)
    const view = progress({
      io: { out: terminal.write, err: terminal.write },
      clock,
      env: {},
      terminal,
      plain: false,
    })
    view.begin('T', [{ id: 'a', name: 'One' }])
    clock.set(10_000)
    view.start('a')
    clock.set(13_000)
    view.start('a', { why: 'still' })
    clock.set(15_000)
    terminal.tick()
    has(terminal.text(), 'One   5 s')
    view.dispose()
  })

  it('ask takes the waiting line off before it prints the answer', async () => {
    const live = fakeLive(100)
    const scenario = SCENARIOS.find((each) => each.name === 'ask-at-a-terminal')
    assert.ok(scenario !== undefined)
    await scenario.run({
      ports: (ports) => ({ ...ports, live }),
      tap: (text) => live.write(text),
    })
    has(live.text(), 'The loop stops after three tries.')
    lacks(live.text(), '(● ●)', 'reading the diff')
  })
})
