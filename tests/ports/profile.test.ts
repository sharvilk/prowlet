// The notes folder on a real disk: private files and folders, whole-file writes, and no way out of the folder.

import assert from 'node:assert/strict'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { nodeFiles } from '../../src/ports/files.js'
import { nodeProfile } from '../../src/ports/profile.js'

let state: string
beforeEach(async () => {
  state = await mkdtemp(join(tmpdir(), 'prowlet-profile-'))
})
afterEach(() => rm(state, { recursive: true, force: true }))

describe('the profile folder', () => {
  it('writes private files in private folders and reads them back', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('repos/acme__api.md', 'repo: acme/api\n')
    assert.equal(await profile.read('repos/acme__api.md'), 'repo: acme/api\n')
    assert.equal((await stat(join(state, 'profile', 'repos', 'acme__api.md'))).mode & 0o777, 0o600)
    assert.equal((await stat(join(state, 'profile', 'repos'))).mode & 0o777, 0o700)
    assert.equal((await stat(join(state, 'profile'))).mode & 0o777, 0o700)
    assert.deepEqual(await profile.list('repos'), ['acme__api.md'])
  })

  it('has nothing to read or list before the first write', async () => {
    const profile = nodeProfile(state, nodeFiles)
    assert.equal(await profile.read('log.md'), undefined)
    assert.deepEqual(await profile.list('repos'), [])
  })

  it('refuses a link and a name that leaves the folder', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('log.md', 'x')
    const outside = join(state, 'outside.md')
    await writeFile(outside, 'secret')
    await symlink(outside, join(state, 'profile', 'repos-link.md'))
    await assert.rejects(profile.read('repos-link.md'), { code: 'ENOTFILE' })
    for (const bad of ['../outside.md', 'repos/../../outside.md', '/etc/passwd', 'repos//x', '']) {
      await assert.rejects(profile.read(bad), { code: 'EINVAL' }, bad)
      await assert.rejects(profile.write(bad, 'x'), { code: 'EINVAL' }, bad)
    }
  })

  it('lists plain files only: a folder and a link inside repos/ are left out', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('repos/acme__api.md', 'repo: acme/api\n')
    await mkdir(join(state, 'profile', 'repos', 'a__folder.md'))
    await symlink(join(state, 'profile', 'log.md'), join(state, 'profile', 'repos', 'a__link.md'))
    await writeFile(join(state, 'profile', 'repos', '.tmp-leftover'), 'x')
    assert.deepEqual(await profile.list('repos'), ['.tmp-leftover', 'acme__api.md'])
    await assert.rejects(profile.read('repos/a__folder.md'), { code: 'ENOTFILE' })
    await assert.rejects(profile.read('repos/a__link.md'), { code: 'ENOTFILE' })
  })

  it('refuses to write or append over a link or a folder, leaving what it points at alone', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('log.md', 'x')
    await rm(join(state, 'profile', 'log.md'))
    const outside = join(state, 'outside.md')
    await writeFile(outside, 'secret')
    await symlink(outside, join(state, 'profile', 'log.md'))
    await assert.rejects(profile.write('log.md', 'new'), { code: 'ENOTFILE' })
    await assert.rejects(profile.append('log.md', 'new'), { code: 'ENOTFILE' })
    assert.equal(await readFile(outside, 'utf8'), 'secret')
    await mkdir(join(state, 'profile', 'repos'))
    await assert.rejects(profile.write('repos', 'new'), { code: 'ENOTFILE' })
  })

  it('refuses a profile folder or a folder in it that is a link', async () => {
    const elsewhere = join(state, 'elsewhere')
    await mkdir(elsewhere)
    await symlink(elsewhere, join(state, 'profile'))
    const profile = nodeProfile(state, nodeFiles)
    await assert.rejects(profile.write('log.md', 'x'), { code: 'ENOTDIR' })
    await assert.rejects(profile.read('log.md'), { code: 'ENOTDIR' })
    await assert.rejects(profile.list('repos'), { code: 'ENOTDIR' })
    assert.deepEqual(await readdir(elsewhere), [])

    await rm(join(state, 'profile'))
    await mkdir(join(state, 'profile'))
    await symlink(elsewhere, join(state, 'profile', 'repos'))
    await assert.rejects(profile.write('repos/acme__api.md', 'x'), { code: 'ENOTDIR' })
    await assert.rejects(profile.append('repos/acme__api.md', 'x'), { code: 'ENOTDIR' })
    assert.deepEqual(await readdir(elsewhere), [])
  })

  it('appends without rewriting, making the file private', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.append('log.md', 'one\n')
    await profile.append('log.md', 'two\n')
    assert.equal(await profile.read('log.md'), 'one\ntwo\n')
    assert.equal((await stat(join(state, 'profile', 'log.md'))).mode & 0o777, 0o600)
  })

  it('says so when a file cannot be read, instead of reading it as missing', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('repos/acme__api.md', 'repo: acme/api\n')
    const path = join(state, 'profile', 'repos', 'acme__api.md')
    await chmod(path, 0o000)
    try {
      await assert.rejects(profile.read('repos/acme__api.md'), { code: 'EACCES' })
    } finally {
      await chmod(path, 0o600)
    }
  })

  it('says so when repos/ cannot be read, instead of listing nothing or reading no notes', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('repos/acme__api.md', 'repo: acme/api\n')
    const folder = join(state, 'profile', 'repos')
    await chmod(folder, 0o000)
    try {
      await assert.rejects(profile.list('repos'), { code: 'EACCES' })
      await assert.rejects(profile.read('repos/acme__api.md'), { code: 'EACCES' })
    } finally {
      await chmod(folder, 0o700)
    }
  })

  it('does not write or append through a file with another hard link', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('log.md', 'one\n')
    const outside = join(state, 'outside.md')
    await link(join(state, 'profile', 'log.md'), outside)
    await assert.rejects(profile.append('log.md', 'two\n'), { code: 'EMLINK' })
    await assert.rejects(profile.write('log.md', 'two\n'), { code: 'EMLINK' })
    assert.equal(await readFile(outside, 'utf8'), 'one\n')
    assert.equal(await profile.read('log.md'), 'one\n')
  })

  it('refuses text that is not UTF-8 instead of replacing its bytes', async () => {
    const profile = nodeProfile(state, nodeFiles)
    await profile.write('log.md', 'x')
    await writeFile(join(state, 'profile', 'log.md'), Buffer.from([0x63, 0x61, 0x66, 0xe9]))
    await assert.rejects(profile.read('log.md'), { code: 'EBADUTF8' })
    assert.deepEqual(
      await readFile(join(state, 'profile', 'log.md')),
      Buffer.from([0x63, 0x61, 0x66, 0xe9]),
    )
  })
})
