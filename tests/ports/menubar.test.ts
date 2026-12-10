// The applet's files over a real temporary folder: the pictures copied in, and the one kind of folder that may be deleted.

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { BUNDLE_MARKER } from '../../src/core/menubar-applet.js'
import { DEFAULT_TILES_FOLDER, nodeAppletFiles } from '../../src/ports/menubar.js'

const TILES = join(import.meta.dirname, '..', '..', '..', 'src', 'menubar-tiles')

let scratch: string
before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'prowlet-applet-files-'))
})
after(() => rmSync(scratch, { recursive: true, force: true }))

/** A state folder with its menubar folder, and the bundle path inside it. */
const made = (name: string): { state: string; bundle: string } => {
  const state = join(scratch, name)
  mkdirSync(join(state, 'menubar'), { recursive: true })
  return { state, bundle: join(state, 'menubar', 'PRowlet.app') }
}

/** A bundle PRowlet built, with its marker. */
const ours = (bundle: string): void => {
  mkdirSync(join(bundle, 'Contents', 'Resources'), { recursive: true })
  writeFileSync(join(bundle, 'Contents', 'Resources', BUNDLE_MARKER), '')
}

describe('addResources', () => {
  it('copies every picture into the bundle and marks it as built by PRowlet', async () => {
    const { bundle } = made('add')
    mkdirSync(join(bundle, 'Contents', 'Resources'), { recursive: true })
    await nodeAppletFiles({ tiles: TILES }).addResources(bundle)
    const copied = readdirSync(join(bundle, 'Contents', 'Resources', 'tiles'))
    assert.equal(copied.length, readdirSync(TILES).filter((n) => n.endsWith('.png')).length)
    assert.ok(copied.includes('needs-2-36.png') && copied.includes('problem-18.png'))
    assert.ok(
      copied.every((name) => name.endsWith('.png')),
      'no README or other file goes in',
    )
    assert.ok(existsSync(join(bundle, 'Contents', 'Resources', BUNDLE_MARKER)))
  })

  it('rejects, writing nothing, when the pictures are missing', async () => {
    const { bundle } = made('missing')
    await assert.rejects(nodeAppletFiles({ tiles: join(scratch, 'nope') }).addResources(bundle))
    const empty = join(scratch, 'empty-tiles')
    mkdirSync(empty)
    await assert.rejects(nodeAppletFiles({ tiles: empty }).addResources(bundle), /no tile pictures/)
    assert.equal(existsSync(bundle), false)
  })

  it('looks for the pictures beside the compiled ports, in dist/menubar-tiles', () => {
    assert.ok(DEFAULT_TILES_FOLDER.endsWith('/menubar-tiles/'))
  })
})

describe('removeBundle', () => {
  const files = nodeAppletFiles({ tiles: TILES })

  it('deletes a bundle PRowlet built, and nothing beside it', async () => {
    const { state, bundle } = made('remove')
    await files.addResources(bundle)
    writeFileSync(join(bundle, '..', 'PRowlet.applescript'), 'source')
    await files.removeBundle(bundle, state)
    assert.equal(existsSync(bundle), false)
    assert.ok(existsSync(join(bundle, '..', 'PRowlet.applescript')), 'the source beside it stays')
    await files.removeBundle(bundle, state)
  })

  it('does nothing for a bundle that is not there', async () => {
    const { state } = made('ghost')
    await files.removeBundle(join(state, 'menubar', 'PRowlet.app'), state)
  })

  it("refuses a folder without PRowlet's marker", async () => {
    const { state, bundle } = made('foreign')
    mkdirSync(join(bundle, 'Contents'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'keep.txt'), 'mine')
    await assert.rejects(files.removeBundle(bundle, state), /did not build/)
    assert.ok(existsSync(join(bundle, 'Contents', 'keep.txt')))
  })

  it('refuses a path with another name or another parent, even one with the marker', async () => {
    const { state } = made('names')
    const other = join(state, 'menubar', 'Other.app')
    ours(other)
    await assert.rejects(files.removeBundle(other, state), /not a menu bar app/)

    const wrongParent = join(state, 'folder', 'PRowlet.app')
    ours(wrongParent)
    await assert.rejects(files.removeBundle(wrongParent, state), /not a menu bar app/)

    const elsewhere = made('elsewhere')
    ours(elsewhere.bundle)
    await assert.rejects(files.removeBundle(elsewhere.bundle, state), /not a menu bar app/)
    assert.ok(existsSync(other) && existsSync(wrongParent) && existsSync(elsewhere.bundle))
  })

  it('refuses a link, and leaves what it points at alone', async () => {
    const real = join(scratch, 'real-target')
    ours(real)
    const { state, bundle } = made('link')
    symlinkSync(real, bundle)
    await assert.rejects(files.removeBundle(bundle, state), /not a folder/)
    assert.ok(existsSync(join(real, 'Contents', 'Resources', BUNDLE_MARKER)))
  })

  it('refuses a bundle whose menubar folder is a link to somewhere else, even with the marker', async () => {
    const state = join(scratch, 'linked-parent')
    mkdirSync(state)
    const target = join(scratch, 'linked-parent-target', 'menubar')
    ours(join(target, 'PRowlet.app'))
    symlinkSync(target, join(state, 'menubar'))
    await assert.rejects(
      files.removeBundle(join(state, 'menubar', 'PRowlet.app'), state),
      /not a menu bar app/,
    )
    assert.ok(existsSync(join(target, 'PRowlet.app', 'Contents', 'Resources', BUNDLE_MARKER)))
  })

  it('refuses a bundle in another state folder than the one it is told', async () => {
    const mine = made('state-mine')
    const theirs = made('state-theirs')
    ours(theirs.bundle)
    await assert.rejects(files.removeBundle(theirs.bundle, mine.state), /not a menu bar app/)
    assert.ok(existsSync(theirs.bundle))
  })

  it('accepts a state folder that is itself reached through a link', async () => {
    const real = made('real-state')
    ours(real.bundle)
    const alias = join(scratch, 'alias-state')
    symlinkSync(real.state, alias)
    await files.removeBundle(join(alias, 'menubar', 'PRowlet.app'), alias)
    assert.equal(existsSync(real.bundle), false)
  })
})

describe('swapIn', () => {
  const files = nodeAppletFiles({ tiles: TILES })
  const staged = (state: string): string => join(state, 'menubar', 'build', 'PRowlet.app')

  it('puts the built bundle in place of the old one and clears the build folder', async () => {
    const { state, bundle } = made('swap')
    ours(bundle)
    writeFileSync(join(bundle, 'old.txt'), 'old')
    ours(staged(state))
    writeFileSync(join(staged(state), 'new.txt'), 'new')
    await files.swapIn(state)
    assert.ok(existsSync(join(bundle, 'new.txt')))
    assert.equal(existsSync(join(bundle, 'old.txt')), false)
    assert.equal(existsSync(join(state, 'menubar', 'build')), false)
  })

  it('works when there is no old bundle', async () => {
    const { state, bundle } = made('swap-fresh')
    ours(staged(state))
    await files.swapIn(state)
    assert.ok(existsSync(join(bundle, 'Contents', 'Resources', BUNDLE_MARKER)))
  })

  it('refuses a built bundle without the marker, and leaves the old one', async () => {
    const { state, bundle } = made('swap-unmarked')
    ours(bundle)
    mkdirSync(join(staged(state), 'Contents'), { recursive: true })
    await assert.rejects(files.swapIn(state), /did not build/)
    assert.ok(existsSync(join(bundle, 'Contents', 'Resources', BUNDLE_MARKER)))
  })

  it('refuses an old bundle PRowlet did not build, and moves nothing', async () => {
    const { state, bundle } = made('swap-foreign')
    mkdirSync(join(bundle, 'Contents'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'keep.txt'), 'mine')
    ours(staged(state))
    await assert.rejects(files.swapIn(state), /did not build/)
    assert.ok(existsSync(join(bundle, 'Contents', 'keep.txt')))
    assert.ok(existsSync(staged(state)))
  })

  it('refuses a build folder that is a link', async () => {
    const { state } = made('swap-link')
    const target = join(scratch, 'swap-link-target')
    ours(join(target, 'PRowlet.app'))
    symlinkSync(target, join(state, 'menubar', 'build'))
    await assert.rejects(files.swapIn(state), /not a menu bar app/)
    assert.ok(existsSync(join(target, 'PRowlet.app')))
  })
})

describe('clearBuild', () => {
  const files = nodeAppletFiles({ tiles: TILES })

  it('deletes the build folder and nothing beside it', async () => {
    const { state } = made('clear')
    mkdirSync(join(state, 'menubar', 'build', 'PRowlet.app'), { recursive: true })
    writeFileSync(join(state, 'menubar', 'PRowlet.applescript'), 'source')
    await files.clearBuild(state)
    assert.equal(existsSync(join(state, 'menubar', 'build')), false)
    assert.ok(existsSync(join(state, 'menubar', 'PRowlet.applescript')))
    await files.clearBuild(state)
  })

  it('refuses a build folder that is a link, and leaves its target alone', async () => {
    const { state } = made('clear-link')
    const target = join(scratch, 'clear-link-target')
    mkdirSync(target)
    writeFileSync(join(target, 'keep.txt'), 'mine')
    symlinkSync(target, join(state, 'menubar', 'build'))
    await assert.rejects(files.clearBuild(state), /not a folder/)
    assert.ok(existsSync(join(target, 'keep.txt')))
  })
})

describe('the tile pictures', () => {
  it('are as wide and as high as the size in their name, and there is one per state and size', () => {
    const names = readdirSync(TILES).filter((name) => name.endsWith('.png'))
    assert.equal(names.length, 90)
    for (const name of names) {
      const match = /^[a-z0-9-]+-(\d+)\.png$/.exec(name)
      assert.ok(match !== null, name)
      const size = Number(match[1])
      const bytes = readFileSync(join(TILES, name))
      assert.equal(bytes.toString('latin1', 12, 16), 'IHDR', name)
      assert.equal(bytes.readUInt32BE(16), size, `${name} width`)
      assert.equal(bytes.readUInt32BE(20), size, `${name} height`)
    }
  })
})
