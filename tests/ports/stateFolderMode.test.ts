import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { tightenStateFolder } from '../../src/ports/stateFolderMode.js'

let root = ''
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'prowlet-mode-'))
})
after(() => rm(root, { recursive: true, force: true }))

const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777

async function folder(path: string, bits: number): Promise<string> {
  await mkdir(path, { recursive: true })
  await chmod(path, bits)
  return path
}

describe('the state folder at start', () => {
  it('is made yours only when others could enter it, and says so once', async () => {
    const home = join(root, 'a')
    const state = await folder(join(home, '.prowlet'), 0o755)
    assert.equal(await tightenStateFolder(state, home), true)
    assert.equal(await mode(state), 0o700)
    assert.equal(await tightenStateFolder(state, home), false)
  })

  it('touches no folder another user owns, no link and nothing that is not its own folder', async () => {
    const home = join(root, 'b')
    const state = await folder(join(home, '.prowlet'), 0o755)
    assert.equal(await tightenStateFolder(state, home, process.getuid!() + 1), false)
    const elsewhere = await folder(join(home, 'shared'), 0o755)
    assert.equal(await tightenStateFolder(elsewhere, home), false)
    assert.equal(await tightenStateFolder(home, home), false)
    assert.deepEqual([await mode(state), await mode(elsewhere)], [0o755, 0o755])

    const linked = join(root, 'c')
    const target = await folder(join(root, 'target'), 0o755)
    await mkdir(linked)
    await symlink(target, join(linked, '.prowlet'))
    assert.equal(await tightenStateFolder(join(linked, '.prowlet'), linked), false)
    assert.equal(await mode(target), 0o755)
    assert.equal(await tightenStateFolder(join(root, 'd', '.prowlet'), join(root, 'd')), false)
  })
})
