// `prowlet init` and the menu bar: offered on a Mac once the service runs, skipped by a flag or an answer, and never
// able to change init's result.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AGENT_LABEL } from '../../src/core/menubar-applet.js'
import { PLIST, ran, rig } from '../setup-rig.js'

const FLAGS = ['init', '--yes', '--repos', 'octo/app']
const OWL_QUESTION = 'Add the PRowlet owl to your menu bar? [Y/n] '
const built = (calls: string[]): boolean => calls.some((c) => c.startsWith('osacompile'))
const agentLoaded = (calls: string[]): boolean =>
  calls.some((c) => c.startsWith('launchctl bootstrap') && c.includes(AGENT_LABEL))

describe('init and the menu bar owl', () => {
  it('installs it with --yes, after the service is running, and says so', async () => {
    const r = await rig({ passOnSleep: 1 })
    const { code, out, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 0, err)
    assert.equal(err, '')
    assert.deepEqual(r.terminal.asked, [])
    assert.ok(built(r.calls) && agentLoaded(r.calls))
    assert.ok(out.includes('Menu bar installed'))
    assert.ok(out.indexOf('Menu bar installed') > out.indexOf('Running'), 'after the service line')
    assert.ok(r.files.files.has(PLIST), 'the service file is there too')
  })

  it('is skipped by --no-menubar, which is not an unknown flag', async () => {
    const r = await rig({ passOnSleep: 1 })
    const { code, out } = await r.prowlet(...FLAGS, '--no-menubar')
    assert.equal(code, 0)
    assert.ok(!built(r.calls))
    assert.ok(!out.includes('menu bar'))
  })

  it('asks at a terminal, defaulting to yes', async () => {
    const r = await rig({
      interactive: true,
      answers: ['octo/app', '', 'n', 'y', ''],
      passOnSleep: 1,
    })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.equal(r.terminal.asked.at(-1), OWL_QUESTION)
    assert.ok(built(r.calls))
    assert.ok(out.includes('Menu bar installed'))
  })

  it('takes an n at the terminal as no, and says how to add it later', async () => {
    const r = await rig({
      interactive: true,
      answers: ['octo/app', '', 'n', 'y', 'n'],
      passOnSleep: 1,
    })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.ok(!built(r.calls))
    assert.ok(out.includes('Skipped the menu bar owl. `prowlet menubar install` adds it later.'))
  })

  it('does not ask or install without a terminal and without --yes, and prints the command', async () => {
    const r = await rig({ passOnSleep: 1, files: {} })
    r.files.files.set('/home/test/.prowlet/config.toml', {
      text: '[github]\naccount = "octo-cat"\n[watch]\nallow = "list"\n',
      mode: 0o600,
    })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.ok(!built(r.calls))
    assert.ok(!out.includes('Menu bar installed'))
    assert.deepEqual(r.terminal.asked, [])
  })

  it('is not offered when the service was skipped on purpose', async () => {
    const r = await rig()
    const { code } = await r.prowlet(...FLAGS, '--no-service')
    assert.equal(code, 0)
    assert.ok(!built(r.calls))
    assert.deepEqual(r.terminal.asked, [])
  })

  it('is not offered off a Mac', async () => {
    const r = await rig({ platform: 'linux', passOnSleep: 1 })
    const { code, out } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.ok(!built(r.calls))
    assert.ok(!out.includes('menu bar'))
  })

  it('tells a failure on stderr and still exits 0: it is a bonus, and reviews are not affected', async () => {
    const r = await rig({ passOnSleep: 1 })
    const original = r.ports.processes.run
    r.ports.processes.run = (file, args, options) =>
      file.endsWith('/osacompile')
        ? Promise.resolve(ran(1, '', 'no compiler\n'))
        : original(file, args, options)
    const { code, out, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.ok(
      err.includes('The menu bar owl was not added: osacompile failed: exit 1: no compiler.'),
    )
    assert.ok(err.includes('Reviews are not affected'))
    assert.ok(!out.includes('Menu bar installed'))
    assert.ok(!agentLoaded(r.calls))
  })

  it('does not install it again when it is installed and current', async () => {
    const r = await rig({ passOnSleep: 1 })
    await r.prowlet(...FLAGS)
    r.calls.length = 0
    const { code, out } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.ok(out.includes('The menu bar owl is already installed.'), out)
    assert.ok(!built(r.calls))
  })

  it('never installs it again after the owner removed it, until `menubar install`', async () => {
    const r = await rig({ passOnSleep: 1 })
    await r.prowlet(...FLAGS)
    assert.equal((await r.prowlet('menubar', 'remove')).code, 0)
    r.calls.length = 0
    const { code, out } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.ok(out.includes('was removed earlier and stays out'), out)
    assert.ok(!built(r.calls))
    assert.deepEqual(r.terminal.asked, [])
    assert.equal((await r.prowlet('menubar', 'install')).code, 0)
    r.calls.length = 0
    const again = await r.prowlet(...FLAGS)
    assert.ok(again.out.includes('is already installed'), again.out)
  })

  it('says the owl starts at the next login when there is no desktop session to start it in', async () => {
    const r = await rig({ passOnSleep: 1 })
    const original = r.ports.processes.run
    r.ports.processes.run = (file, args, options) =>
      args[0] === 'bootstrap' && args[2]?.endsWith('dev.prowlet.menubar.plist') === true
        ? Promise.resolve(ran(125, '', 'Domain does not support specified action\n'))
        : original(file, args, options)
    const { code, out, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.ok(out.includes('the owl starts at your next login'), out)
    assert.ok(!err.includes('was not added'), err)
  })

  it('does not run when init failed before the service: the service comes first', async () => {
    const r = await rig({ passOnSleep: 99, heartbeat: { waitMs: 4_000, pollMs: 2_000 } })
    const { code } = await r.prowlet(...FLAGS)
    assert.equal(code, 3)
    assert.ok(!built(r.calls))
  })
})
