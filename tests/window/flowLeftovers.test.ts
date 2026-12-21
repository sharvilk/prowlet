// A flows run must leave nothing behind: no copy of Chrome's app that its own Chrome made, and no more than a few
// screenshot runs. The copy check must not count a copy the owner's own running Chrome holds.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { leftCopies, nodeHolders, pathExists, pruneRuns } from './flows/leftovers.js'

import type { CopyFolder } from './flows/leftovers.js'

const copyFolder = (names: string[], held: string[], gone: string[] = []): CopyFolder => ({
  folder: '/copies',
  list: () => Promise.resolve(names),
  holders: (path) => Promise.resolve(held.some((name) => path.endsWith(name)) ? 1 : 0),
  exists: (path) => Promise.resolve(!gone.some((name) => path.endsWith(name))),
})

describe('the Chrome copy check', () => {
  it('names a new copy that no process holds', async () => {
    const left = await leftCopies(copyFolder(['code_sign_clone.old', 'code_sign_clone.new'], []), [
      'code_sign_clone.old',
    ])
    assert.deepEqual(left, [join('/copies', 'code_sign_clone.new')])
  })

  it('leaves out a new copy a running Chrome holds, a copy that was there before, and other names', async () => {
    const left = await leftCopies(
      copyFolder(
        ['code_sign_clone.mine', 'code_sign_clone.before', 'notes.txt'],
        ['code_sign_clone.mine'],
      ),
      ['code_sign_clone.before'],
    )
    assert.deepEqual(left, [])
  })

  it('leaves out a copy that went away while it was looked at', async () => {
    const left = await leftCopies(
      copyFolder(['code_sign_clone.quit'], [], ['code_sign_clone.quit']),
      [],
    )
    assert.deepEqual(left, [])
  })

  it('finds nothing where Chrome makes no copies', async () => {
    const none: CopyFolder = {
      folder: null,
      list: () => Promise.reject(new Error('not listed')),
      holders: () => Promise.reject(new Error('not asked')),
      exists: () => Promise.reject(new Error('not asked')),
    }
    assert.deepEqual(await leftCopies(none, []), [])
  })

  it('fails when it cannot tell whether a copy is held', async () => {
    const unsure: CopyFolder = {
      folder: '/copies',
      list: () => Promise.resolve(['code_sign_clone.new']),
      holders: () => Promise.reject(new Error('could not tell')),
      exists: () => Promise.resolve(true),
    }
    await assert.rejects(leftCopies(unsure, []), /could not tell/)
  })
})

describe('the copy check with the real lsof', { skip: process.platform !== 'darwin' }, () => {
  it('counts a copy whose file is held open, and not one nothing holds', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'prowlet-test-copies-'))
    try {
      for (const name of ['code_sign_clone.held', 'code_sign_clone.left']) {
        await mkdir(join(folder, name))
        await writeFile(join(folder, name, 'app'), 'x')
      }
      const copies: CopyFolder = {
        folder,
        list: (f) => readdir(f),
        holders: nodeHolders,
        exists: pathExists,
      }
      const handle = await open(join(folder, 'code_sign_clone.held', 'app'), 'r')
      try {
        assert.deepEqual(await leftCopies(copies, []), [join(folder, 'code_sign_clone.left')])
      } finally {
        await handle.close()
      }
      assert.deepEqual((await leftCopies(copies, [])).sort(), [
        join(folder, 'code_sign_clone.held'),
        join(folder, 'code_sign_clone.left'),
      ])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})

describe('the screenshot runs', () => {
  const made: string[] = []
  after(async () => {
    for (const folder of made) await rm(folder, { recursive: true, force: true })
  })

  it('keeps the newest runs and removes only older folders named as the harness names its runs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'prowlet-test-shots-'))
    made.push(root)
    const runs = Array.from({ length: 7 }, (_, i) => `run-shot0${i}`)
    for (const [i, name] of runs.entries()) {
      const run = join(root, name)
      await mkdir(run)
      await writeFile(join(run, 'shot.png'), '')
      const at = new Date(Date.UTC(2026, 11, 20, 10, i))
      await utimes(run, at, at)
    }
    // Names the harness never makes, however old: a person's own folders under a folder they chose.
    for (const name of ['mine', 'run-logs', 'run-2025', 'run-0']) {
      await mkdir(join(root, name))
      const old = new Date(Date.UTC(2020, 0, 1))
      await utimes(join(root, name), old, old)
    }
    await writeFile(join(root, 'run-notes.txt'), '')
    const elsewhere = await mkdtemp(join(tmpdir(), 'prowlet-test-elsewhere-'))
    made.push(elsewhere)
    await symlink(elsewhere, join(root, 'run-linkxx'))

    const removed = await pruneRuns(root, 3)

    assert.deepEqual(
      removed.sort(),
      runs.slice(0, 4).map((n) => join(root, n)),
    )
    assert.deepEqual(
      (await readdir(root)).sort(),
      [
        'mine',
        'run-0',
        'run-2025',
        'run-linkxx',
        'run-logs',
        'run-notes.txt',
        ...runs.slice(4),
      ].sort(),
    )
    assert.deepEqual(await readdir(elsewhere), [])
  })

  it('does nothing when the folder does not exist yet', async () => {
    assert.deepEqual(await pruneRuns(join(tmpdir(), 'prowlet-test-no-such-folder-x7'), 3), [])
  })
})
