import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { open } from 'node:fs/promises'
import { syncDir, writeFileAtomic } from '../../src/ports/state.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-state-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('writeFileAtomic', () => {
  it('writes the file with owner-only permissions, whatever the umask', async () => {
    const previous = process.umask(0o000)
    try {
      const path = join(dir, 'state.json')
      await writeFileAtomic(path, '{"a":1}')
      assert.equal(await readFile(path, 'utf8'), '{"a":1}')
      assert.equal((await stat(path)).mode & 0o777, 0o600)
    } finally {
      process.umask(previous)
    }
  })

  it('creates missing folders owner-only', async () => {
    const path = join(dir, 'a', 'b', 'state.json')
    await writeFileAtomic(path, 'x')
    assert.equal((await stat(join(dir, 'a', 'b'))).mode & 0o777, 0o700)
  })

  it('replaces the file by renaming a temporary file over it, not by writing in place', async () => {
    const path = join(dir, 'state.json')
    await writeFile(path, 'old', { mode: 0o644 })
    const before = await stat(path)
    await writeFileAtomic(path, 'new')
    const after = await stat(path)
    assert.equal(await readFile(path, 'utf8'), 'new')
    assert.notEqual(after.ino, before.ino)
    assert.equal(after.mode & 0o777, 0o600)
  })

  it('leaves no temporary file behind', async () => {
    await writeFileAtomic(join(dir, 'state.json'), 'x')
    assert.deepEqual(await readdir(dir), ['state.json'])
  })

  it('keeps the target and removes its temporary file when the rename fails', async () => {
    const target = join(dir, 'state.json')
    await mkdir(target) // a folder cannot be replaced by a file
    await writeFile(join(target, 'keep'), 'kept')
    await assert.rejects(writeFileAtomic(target, 'new'))
    assert.deepEqual((await readdir(dir)).sort(), ['state.json'])
    assert.equal(await readFile(join(target, 'keep'), 'utf8'), 'kept')
  })

  it('flushes the containing folder after the rename', async () => {
    const path = join(dir, 'state.json')
    const synced: string[] = []
    let seenAtSync = ''
    await writeFileAtomic(path, 'new', async (folder) => {
      synced.push(folder)
      seenAtSync = await readFile(path, 'utf8')
    })
    assert.deepEqual(synced, [dir])
    assert.equal(seenAtSync, 'new')
  })

  it('tolerates a platform that refuses a folder sync, and rethrows anything else', async () => {
    const failing = (code: string) =>
      (async () => {
        throw Object.assign(new Error(code), { code })
      }) as unknown as typeof open
    for (const code of ['EPERM', 'EINVAL', 'EISDIR']) {
      await syncDir(dir, failing(code))
    }
    await assert.rejects(syncDir(dir, failing('EIO')), { code: 'EIO' })
  })

  it('syncs a real folder without error', async () => {
    await syncDir(dir)
  })
})
