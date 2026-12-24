// `prowlet doctor` on the lookup tools: each thing it can say, and when it says nothing. The git and the server
// it starts are real ones unless a case breaks them.

import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { lookupChecks } from '../../src/core/doctor-lookups.js'
import type { DoctorPorts } from '../../src/core/doctor-checks.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { scratch } from '../hostileFixture.js'
import { ENTRY } from '../lookupRig.js'

let dir = ''
before(async () => {
  dir = await scratch()
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const ON = '[github]\naccount = "octo"\n\n[repos."o/r"]\n\n[review]\nlookups = true\n'

type Case = { config?: string | null; folder?: string; path?: string; cli?: string }

async function says(one: Case = {}): Promise<[string, string][]> {
  const text = one.config === undefined ? ON : one.config
  const app = {
    systemTimeZone: () => 'UTC',
    home: dir,
    paths: { folder: one.folder ?? dir, config: join(dir, 'config.toml') },
    readConfig: () =>
      text === null
        ? Promise.reject(new Error('unreadable'))
        : Promise.resolve({ kind: 'text', text }),
  }
  const setup = {
    env: { PATH: one.path ?? process.env.PATH, HOME: dir },
    nodePath: process.execPath,
    cliPath: one.cli ?? ENTRY,
  }
  const ports = { app, setup, processes: nodeProcesses } as unknown as DoctorPorts
  return (await lookupChecks(ports)).map((r) => [r.message, r.fix ?? ''])
}

const warning = (what: string, fix: string): [string, string][] => [
  [
    `\`lookups\` is on in \`[review]\`, but ${what} does not start, so reviews run without the lookup tools.`,
    fix,
  ],
]

describe('doctor: the lookup tools', () => {
  it('says nothing when git runs and the server answers', async () => {
    assert.deepEqual(await says(), [])
  })

  it('says nothing with lookups off, or with settings it cannot read', async () => {
    const off = ON.replace('lookups = true', 'lookups = false')
    for (const config of [off, null, 'not toml [']) {
      assert.deepEqual(await says({ config, path: '/nonexistent', cli: '/none.mjs' }), [])
    }
  })

  it('does not blame git when PRowlet’s own folder is not there', async () => {
    assert.deepEqual(await says({ folder: join(dir, 'none') }), [])
  })

  it('names git when git does not run, even if the server does not either', async () => {
    const want = warning('git', 'Install git, or put it on PATH.')
    assert.deepEqual(await says({ path: '/nonexistent' }), want)
    assert.deepEqual(await says({ path: '/nonexistent', cli: '/none.mjs' }), want)
  })

  it('names the server when it cannot start, or answers something else', async () => {
    const want = warning("PRowlet's lookup tool server", 'Reinstall PRowlet.')
    assert.deepEqual(await says({ cli: join(dir, 'none.mjs') }), want)
    const mute = join(dir, 'mute.mjs')
    await writeFile(mute, 'process.stdout.write("hello\\n")\n')
    assert.deepEqual(await says({ cli: mute }), want)
  })
})
