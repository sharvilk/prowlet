import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { nodeFiles } from '../../src/ports/files.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-files-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('writing text whole', () => {
  it('writes the UTF-8 bytes of the text, a lone surrogate as its replacement character', async () => {
    const text = 'é€😀 \ud800 end'
    const file = join(dir, 'utf8.txt')
    await nodeFiles.writeAtomic(file, text, 0o600)
    assert.deepEqual(await readFile(file), Buffer.from(text, 'utf8'))
  })
})

describe('writing a file whole', () => {
  it('creates the folders, with the mode asked for whatever the umask says', async () => {
    const old = process.umask(0o077)
    try {
      await nodeFiles.writeAtomic(join(dir, 'a', 'b', 'f.toml'), 'x', 0o644)
    } finally {
      process.umask(old)
    }
    assert.equal((await stat(join(dir, 'a', 'b', 'f.toml'))).mode & 0o777, 0o644)
  })

  it('writes a private file in a private folder', async () => {
    const file = join(dir, 'state', 'config.toml')
    await nodeFiles.writeAtomic(file, 'secret', 0o600, true)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal((await stat(join(dir, 'state'))).mode & 0o777, 0o700)
    assert.equal(await nodeFiles.read(file), 'secret')
  })

  it('replaces an old file whole and leaves no temporary file', async () => {
    const file = join(dir, 'f')
    await writeFile(file, 'old', { mode: 0o644 })
    await nodeFiles.writeAtomic(file, 'new', 0o600)
    assert.equal(await nodeFiles.read(file), 'new')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.deepEqual(await readdir(dir), ['f'])
  })

  it('a failure leaves the old file and no temporary file', async () => {
    const file = join(dir, 'target')
    await mkdir(file) // renaming a file over a folder fails
    await assert.rejects(nodeFiles.writeAtomic(file, 'new', 0o600))
    assert.deepEqual(await readdir(dir), ['target'])
  })
})

describe('reading and removing', () => {
  it('a missing file reads as undefined, and removing it is not an error', async () => {
    assert.equal(await nodeFiles.read(join(dir, 'none')), undefined)
    await nodeFiles.remove(join(dir, 'none'))
    assert.equal(await nodeFiles.exists(join(dir, 'none')), false)
  })

  it('any other failure to read rejects', async () => {
    await assert.rejects(nodeFiles.read(dir))
  })
})

describe('list', () => {
  it('names the entries of a folder with their change times, and is empty for a missing folder', async () => {
    await writeFile(join(dir, 'a'), 'x')
    await mkdir(join(dir, 'b'))
    const entries = await nodeFiles.list(dir)
    assert.deepEqual(entries.map((e) => e.name).sort(), ['a', 'b'])
    for (const entry of entries) assert.ok(Math.abs(entry.mtimeMs - Date.now()) < 60_000)
    assert.deepEqual(await nodeFiles.list(join(dir, 'missing')), [])
  })
})

describe('stat', () => {
  it('tells a file, a folder and a link apart and gives the permission bits', async () => {
    const { symlink, chmod } = await import('node:fs/promises')
    await writeFile(join(dir, 'f'), 'x')
    await chmod(join(dir, 'f'), 0o600)
    await mkdir(join(dir, 'd'), { mode: 0o700 })
    await chmod(join(dir, 'd'), 0o700)
    await symlink(join(dir, 'f'), join(dir, 'l'))
    const uid = process.getuid?.()
    assert.deepEqual(await nodeFiles.stat(join(dir, 'f')), { kind: 'file', mode: 0o600, uid })
    assert.deepEqual(await nodeFiles.stat(join(dir, 'd')), { kind: 'dir', mode: 0o700, uid })
    assert.equal((await nodeFiles.stat(join(dir, 'l')))?.kind, 'other')
    assert.equal(await nodeFiles.stat(join(dir, 'missing')), undefined)
  })

  it('realpath follows links and is undefined for a missing path', async () => {
    const { symlink, realpath } = await import('node:fs/promises')
    await writeFile(join(dir, 'f'), 'x')
    await symlink(join(dir, 'f'), join(dir, 'l'))
    assert.equal(await nodeFiles.realpath(join(dir, 'l')), await realpath(join(dir, 'f')))
    assert.equal(await nodeFiles.realpath(join(dir, 'missing')), undefined)
  })
})
