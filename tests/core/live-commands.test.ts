// The commands that wait, at a terminal: the list each one draws when it goes well, is slow and fails.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { liveRun } from '../liveRun.js'
import { fakeLive } from '../liveScreen.js'
import { SCENARIOS } from '../plainScenarios.js'
import type { LiveRun } from '../liveRun.js'
import { machine, plistOf, seedFolder } from '../resetRig.js'
import { CONFIG, PLIST, ran, rig } from '../setup-rig.js'
import type { Options } from '../setup-rig.js'

const given = ({ terminal }: LiveRun): void => {
  assert.ok(terminal.cursorShown())
  assert.equal(terminal.timers.size, 0)
  assert.equal(terminal.guards.size, 0)
}

const has = (screen: string, ...parts: string[]): void => {
  for (const part of parts) assert.ok(screen.includes(part), `${part}\nnot in:\n${screen}`)
}

const at = async (options: Options, ...argv: string[]): Promise<LiveRun> => {
  const r = await rig(options)
  return liveRun(r.ports, argv)
}

const INIT = ['init', '--yes', '--repos', 'octo/app']

describe('init at a terminal', () => {
  it('shows the whole list, then what can be done next', async () => {
    const done = await at({ passOnSleep: 3 }, ...INIT)
    assert.equal(done.code, 0)
    has(
      done.screen,
      'Setting up PRowlet · 8 steps',
      '✔   git on this Mac        found',
      '✔   GitHub sign-in         signed in as @octo-cat',
      '✔   Claude sign-in         signed in as me@example.com',
      '✔   Your repositories      octo/app',
      '✔   Settings               saved in config.toml',
      '✔   First look at GitHub   running; its first check is done',
      '✔   Owl in the menu bar    installed',
      'What leaves this machine',
      '(^ ^) All set',
      'See what it is doing     prowlet tui',
    )
    assert.ok(!done.screen.includes('○'))
    assert.equal(done.screen.split('git on this Mac').length, 2, 'the list is there once')
    given(done)
  })

  it('says what a slow step is doing and how long it may take', async () => {
    const slow = await at({ passOnSleep: 5 }, ...INIT)
    const running = slow.frames.find((frame) => frame.includes('can take up to 90 s'))
    assert.ok(running !== undefined, slow.frames.join('\n---\n'))
    has(running, 'First look at GitHub', 'Reading which pull requests ask for you.', '○   Owl')
    given(slow)
  })

  it('stops at a failed sign-in with what to type, having written nothing', async () => {
    const r = await rig({ claude: ran(1, '{"loggedIn":false}\n') })
    const failed = await liveRun(r.ports, INIT)
    assert.equal(failed.code, 1)
    has(
      failed.screen,
      '✖   Claude sign-in         not signed in',
      '○   Your repositories',
      '(● ●)? Claude: not signed in; run `claude auth login`',
      '          claude auth login\n          prowlet init',
      'Nothing was written.',
    )
    assert.ok(!r.files.files.has(CONFIG))
    given(failed)
  })

  it('says the settings are saved when only the background service failed', async () => {
    const failed = await at({}, ...INIT)
    assert.equal(failed.code, 3)
    has(
      failed.screen,
      '✖   First look at GitHub',
      '○   Owl in the menu bar',
      '          prowlet doctor',
      'Your settings are saved.',
    )
    given(failed)
  })

  it('asks everything before the list starts, after checking the sign-ins', async () => {
    const r = await rig({
      interactive: true,
      answers: ['octo/app', '', 'n', 'y', 'y'],
      passOnSleep: 1,
    })
    const terminal = fakeLive(100)
    const drawn: boolean[] = []
    const ask = r.ports.setup.terminal.ask.bind(r.ports.setup.terminal)
    r.ports.setup.terminal.ask = (question) => {
      drawn.push(terminal.text().includes('Setting up'))
      return ask(question)
    }
    const done = await liveRun(r.ports, ['init'], terminal)
    assert.equal(done.code, 0)
    assert.deepEqual(drawn, [false, false, false, false, false])
    has(done.screen, 'Setting up PRowlet · 8 steps', '(^ ^) All set')
    given(done)
  })

  it('leaves the background steps out when they are not wanted', async () => {
    const done = await at({}, ...INIT, '--no-service')
    has(
      done.screen,
      'Setting up PRowlet · 5 steps',
      'Not running in the background',
      'prowlet start',
    )
    assert.ok(!done.screen.includes('Background service'))
    given(done)
  })

  it('draws nothing with --plain', async () => {
    const plain = await at({ passOnSleep: 1 }, ...INIT, '--plain')
    assert.equal(plain.code, 0)
    assert.equal(plain.terminal.raw.join('').includes('\x1b'), false)
  })
})

async function restarting(options: Options): Promise<LiveRun> {
  return at({ loaded: true, files: { [PLIST]: await plistOf() }, ...options }, 'restart')
}

describe('restart at a terminal', () => {
  it('shows both steps and the time', async () => {
    const done = await restarting({ passOnSleep: 1 })
    assert.equal(done.code, 0)
    has(done.screen, '✔   Restart the service    restarted', '(^ ^) PRowlet is back')
    given(done)
  })

  it('says how long the first look may take', async () => {
    const slow = await restarting({ passOnSleep: 5 })
    assert.ok(slow.frames.some((frame) => frame.includes('can take up to 90 s')))
    given(slow)
  })

  it('stops at the step that failed', async () => {
    const failed = await restarting({})
    assert.equal(failed.code, 1)
    has(failed.screen, '✖   First look at GitHub', '          prowlet status')
    given(failed)
  })
})

describe('doctor at a terminal', () => {
  it('ticks each group and points to the full list', async () => {
    const r = await rig({ passOnSleep: 1 })
    await r.prowlet('service', 'install')
    const done = await liveRun(r.ports, ['doctor'])
    has(done.screen, '✔   This machine', 'prowlet doctor --plain')
    assert.ok(!done.screen.includes('Node 22.15.0 is new enough'), done.screen)
    given(done)
  })

  it('marks a failing group and says what to type, after the other groups ran', async () => {
    const failed = await at({ claude: ran(1, '{"loggedIn":false}\n') }, 'doctor')
    assert.equal(failed.code, 1)
    has(
      failed.screen,
      '✖   GitHub and Claude',
      '✔   Versions',
      '          claude auth login',
      '          prowlet doctor',
      'failed.',
    )
    given(failed)
  })
})

describe('menubar install at a terminal', () => {
  it('shows the build, the signing and the start', async () => {
    const done = await at({}, 'menubar', 'install')
    assert.equal(done.code, 0)
    has(
      done.screen,
      '✔   Build the owl   built',
      '✔   Start it        installed',
      'The owl is watching',
    )
    given(done)
  })

  it('stops at the step that failed', async () => {
    const failed = await at({ load: ran(1, '', 'refused\n') }, 'menubar', 'install')
    assert.equal(failed.code, 1)
    has(
      failed.screen,
      '✖   Start it        launchctl could not start the menu bar',
      '(● ●)? macOS did not start the owl.',
    )
    given(failed)
  })
})

describe('reset at a terminal', () => {
  const run = async (options: Parameters<typeof machine>[0]): Promise<LiveRun> => {
    const plist = await plistOf()
    const r = await machine({ ...options, rig: { loaded: true, files: { [PLIST]: plist } } })
    await seedFolder()
    return liveRun(r.ports, ['reset', '--yes'])
  }

  it('ticks each step and then says where the history went', async () => {
    const done = await run({})
    assert.equal(done.code, 0, done.screen)
    has(
      done.screen,
      '✔   Stop the service         stopped',
      '✔   Move the history aside   kept in backups/',
      '✔   First look at GitHub',
      'Reset done. PRowlet starts from a clean history.',
      '(^ ^) PRowlet starts fresh',
    )
    assert.ok(!done.screen.includes('Moving the history aside...'))
    given(done)
  })

  it('marks the move that failed and keeps the sentence that says what state things are in', async () => {
    const failed = await run({ failRename: 1 })
    assert.equal(failed.code, 1)
    has(
      failed.screen,
      '✖   Move the history aside   the backup folder could not be made (EACCES)',
      '(● ●)? PRowlet could not make the backup folder, so nothing was moved.',
    )
    given(failed)
  })
})

describe('ask at a terminal', () => {
  it("waits with the owl's eyes on one line and leaves only the answer", async () => {
    const live = fakeLive(100)
    const scenario = SCENARIOS.find((each) => each.name === 'ask-at-a-terminal')
    assert.ok(scenario !== undefined)
    const out = await scenario.run({ ports: (ports) => ({ ...ports, live }) })
    assert.ok(!out.includes('\\r'), 'no line is rewritten through standard output')
    has(live.raw.join(''), '(● ●)', 'reading the diff ... 2 s')
    assert.equal(live.text(), '', 'the waiting line is gone')
    assert.ok(live.cursorShown() && live.timers.size === 0 && live.guards.size === 0)
  })
})
