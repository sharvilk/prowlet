import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { nodeProgramFinder } from '../../src/ports/program.js'

describe('nodeProgramFinder: a program inside the workspace is never the answer', () => {
  let dir = ''
  let ws = ''
  let outside = ''

  before(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'prowlet-program-')))
    ws = join(dir, 'ws')
    outside = join(dir, 'outside')
    for (const folder of [join(ws, 'tree', 'bin'), outside]) {
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'claude'), '#!/bin/sh\nexit 0\n')
      await chmod(join(folder, 'claude'), 0o755)
    }
    await symlink(join(ws, 'tree', 'bin'), join(dir, 'linked-bin'))
  })

  after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('skips a PATH entry inside the workspace, directly, through a link or through ..', async () => {
    const inside = [join(ws, 'tree', 'bin'), join(dir, 'linked-bin'), `${outside}/../ws/tree/bin`]
    for (const entry of inside) {
      assert.equal(await nodeProgramFinder.find('claude', entry, ws), undefined, entry)
      assert.equal(
        await nodeProgramFinder.find('claude', `${entry}:${outside}`, ws),
        join(outside, 'claude'),
        entry,
      )
    }
  })

  it('refuses a name with a slash and finds nothing on an empty PATH', async () => {
    assert.equal(await nodeProgramFinder.find('bin/claude', outside, ws), undefined)
    assert.equal(await nodeProgramFinder.find('claude', '', ws), undefined)
  })
})
