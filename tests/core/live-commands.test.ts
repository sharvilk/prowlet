// The commands that wait, at a terminal: the list each one draws when it goes well, is slow and fails.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { liveRun } from '../liveRun.js'
import { fakeLive } from '../liveScreen.js'
import type { LiveRun } from '../liveRun.js'
import { CONFIG, ran, rig } from '../setup-rig.js'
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
      '✔   Tools on this Mac      git, gh, claude found',
      '✔   GitHub sign-in         signed in as @octo-cat',
      '✔   Claude sign-in         signed in as me@example.com',
      '✔   Your repositories      octo/app',
      '✔   Settings               saved in config.toml',
      '✔   First look at GitHub   running; its first check is done',
      '✔   Owl in the menu bar    installed',
      'What leaves this machine',
      '(^ ^) All set',
      'See what it is doing   prowlet tui',
    )
    assert.ok(!done.screen.includes('○'))
    assert.equal(done.screen.split('Tools on this Mac').length, 2, 'the list is there once')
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
      '          prowlet service install',
      'Your settings are saved.',
    )
    given(failed)
  })

  it('asks everything before the list starts, after checking the sign-ins', async () => {
    const r = await rig({ interactive: true, answers: ['octo/app', '', 'y', 'y'], passOnSleep: 1 })
    const terminal = fakeLive(100)
    const drawn: boolean[] = []
    const ask = r.ports.setup.terminal.ask.bind(r.ports.setup.terminal)
    r.ports.setup.terminal.ask = (question) => {
      drawn.push(terminal.text().includes('Setting up'))
      return ask(question)
    }
    const done = await liveRun(r.ports, ['init'], terminal)
    assert.equal(done.code, 0)
    assert.deepEqual(drawn, [false, false, false, false])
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
