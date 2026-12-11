// The `version` row of `prowlet status`: this command's version against the background service's, compared only when
// the background service is the process holding the lock.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { compareVersions, isVersion } from '../../src/core/versionOrder.js'
import { CONFIG, rig } from '../setup-rig.js'

const CONFIG_TEXT =
  '[github]\naccount = "octo-cat"\n[watch]\nallow = "all"\n[schedule]\nwait_for_interactive = false\n'

type Case = {
  own: string
  started?: string
  lockHeldBy?: number
  servicePid?: number
  platform?: string
}

async function version(c: Case): Promise<{ row: string; out: string }> {
  const r = await rig({
    version: c.own,
    loaded: true,
    ...(c.platform === undefined ? {} : { platform: c.platform }),
    files: { [CONFIG]: CONFIG_TEXT },
    ...(c.started === undefined ? {} : { startedWith: { version: c.started } }),
    ...(c.lockHeldBy === undefined ? {} : { lockHeldBy: c.lockHeldBy }),
    ...(c.servicePid === undefined ? {} : { servicePid: c.servicePid }),
  })
  const { code, out } = await r.prowlet('status')
  assert.equal(code, 0)
  const lines = out.trimEnd().split('\n')
  const last = lines[lines.length - 1] as string
  assert.match(last, /^ {2}version {6}/, 'the version row is the last line')
  return { row: last.slice('  version      '.length), out }
}

describe('prowlet status: the version row', () => {
  it('says no PRowlet is running when nothing holds the lock, whatever was recorded', async () => {
    const { row } = await version({ own: '0.2.0', started: '0.1.0' })
    assert.equal(row, '0.2.0 (no PRowlet is running)')
  })

  it('same version', async () => {
    const { row } = await version({
      own: '0.2.0',
      started: '0.2.0',
      lockHeldBy: 4123,
      servicePid: 4123,
    })
    assert.equal(row, '0.2.0 (the background service is on the same version)')
  })

  it('an older service: run restart', async () => {
    const { row } = await version({
      own: '0.1.0-beta.12',
      started: '0.1.0-beta.9',
      lockHeldBy: 4123,
      servicePid: 4123,
    })
    assert.equal(
      row,
      '0.1.0-beta.12; the background service is still on 0.1.0-beta.9: run `prowlet restart`',
    )
  })

  it('orders versions as versions: beta.12 is newer than beta.9, and a release is newer than its beta', async () => {
    const newer = await version({
      own: '0.1.0',
      started: '0.1.0-beta.12',
      lockHeldBy: 4123,
      servicePid: 4123,
    })
    assert.match(newer.row, /run `prowlet restart`/)
  })

  it('a newer service is never told to restart: this command is the older one', async () => {
    for (const [own, started] of [
      ['0.1.0-beta.9', '0.1.0-beta.12'],
      ['0.1.0-beta.12', '0.1.0'],
      ['0.2.0', '1.0.0'],
    ] as const) {
      const { row } = await version({ own, started, lockHeldBy: 4123, servicePid: 4123 })
      assert.equal(
        row,
        `${own}; the background service is on ${started}, newer than this command: this command is the older one`,
      )
      assert.doesNotMatch(row, /restart/)
    }
  })

  it('a PRowlet started in a terminal holds the lock: its version is not compared', async () => {
    const { row } = await version({
      own: '0.2.0',
      started: '0.1.0',
      lockHeldBy: 999,
      servicePid: 4123,
    })
    assert.equal(
      row,
      '0.2.0 (a PRowlet started in a terminal is running; its version is not compared)',
    )
  })

  it('cannot tell who holds the lock: says so and does not compare', async () => {
    const { row } = await version({ own: '0.2.0', started: '0.1.0', lockHeldBy: 4123 })
    assert.equal(
      row,
      '0.2.0 (a PRowlet is running; whether it is the background service could not be told, so its version is not compared)',
    )
  })

  it('tells the service from a terminal PRowlet through systemd on Linux', async () => {
    const service = await version({
      own: '0.2.0',
      started: '0.2.0',
      lockHeldBy: 4123,
      servicePid: 4123,
      platform: 'linux',
    })
    assert.equal(service.row, '0.2.0 (the background service is on the same version)')
    const terminal = await version({
      own: '0.2.0',
      started: '0.1.0',
      lockHeldBy: 999,
      servicePid: 4123,
      platform: 'linux',
    })
    assert.equal(
      terminal.row,
      '0.2.0 (a PRowlet started in a terminal is running; its version is not compared)',
    )
  })

  it('does not compare where there is no service manager to ask', async () => {
    const { row } = await version({
      own: '0.2.0',
      started: '0.1.0',
      lockHeldBy: 4123,
      platform: 'win32',
    })
    assert.match(row, /whether it is the background service could not be told/)
  })

  it('a service that recorded nothing, or something that is not a version, is said so and never printed', async () => {
    const none = await version({ own: '0.2.0', lockHeldBy: 4123, servicePid: 4123 })
    assert.equal(none.row, '0.2.0 (the background service has not recorded its version)')
    const odd = await version({
      own: '0.2.0',
      started: '9\u001b[2J evil',
      lockHeldBy: 4123,
      servicePid: 4123,
    })
    assert.equal(odd.row, '0.2.0 (the background service recorded a version PRowlet cannot read)')
    assert.doesNotMatch(odd.out, /evil/)
  })
})

describe('versionOrder', () => {
  it('orders like semantic versioning', () => {
    const order = [
      '0.1.0-alpha',
      '0.1.0-alpha.1',
      '0.1.0-beta.2',
      '0.1.0-beta.11',
      '0.1.0-beta.12',
      '0.1.0',
      '0.1.1',
      '0.2.0',
      '1.0.0',
    ]
    for (let i = 0; i < order.length; i++) {
      for (let j = 0; j < order.length; j++) {
        const got = compareVersions(order[i] as string, order[j] as string)
        assert.equal(Math.sign(got as number), Math.sign(i - j), `${order[i]} vs ${order[j]}`)
      }
    }
  })

  it('knows what is not a version', () => {
    for (const bad of ['', '0', '1.2', 'v1.2.3', '1.2.3.4', '1.2.3-', '1.2.3-a b', '1.2.3\n']) {
      assert.equal(isVersion(bad), false, JSON.stringify(bad))
      assert.equal(compareVersions(bad, '1.0.0'), null)
    }
  })
})
