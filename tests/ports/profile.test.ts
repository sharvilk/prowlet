// The notes folder on a real disk: private files and folders, whole-file writes, and no way out of the folder.

import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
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
})
