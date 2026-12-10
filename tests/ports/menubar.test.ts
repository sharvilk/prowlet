// The applet's files over a real temporary folder: the pictures copied in, and the one kind of folder that may be deleted.

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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

const made = (name: string): string => {
  const folder = join(scratch, name, 'menubar')
  mkdirSync(folder, { recursive: true })
  return join(folder, 'PRowlet.app')
}

describe('addResources', () => {
  it('copies every picture into the bundle and marks it as built by PRowlet', async () => {
    const bundle = made('add')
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
    const bundle = made('missing')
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
    const bundle = made('remove')
    await files.addResources(bundle)
    writeFileSync(join(bundle, '..', 'PRowlet.applescript'), 'source')
    await files.removeBundle(bundle)
    assert.equal(existsSync(bundle), false)
    assert.ok(existsSync(join(bundle, '..', 'PRowlet.applescript')), 'the source beside it stays')
    await files.removeBundle(bundle)
  })

  it('does nothing for a bundle that is not there', async () => {
    await files.removeBundle(join(scratch, 'ghost', 'menubar', 'PRowlet.app'))
  })

  it("refuses a folder without PRowlet's marker", async () => {
    const bundle = made('foreign')
    mkdirSync(join(bundle, 'Contents'), { recursive: true })
    writeFileSync(join(bundle, 'Contents', 'keep.txt'), 'mine')
    await assert.rejects(files.removeBundle(bundle), /did not build/)
    assert.ok(existsSync(join(bundle, 'Contents', 'keep.txt')))
  })

  it('refuses a path with another name or another parent, even one with the marker', async () => {
    const other = join(scratch, 'elsewhere', 'menubar', 'Other.app')
    mkdirSync(join(other, 'Contents', 'Resources'), { recursive: true })
    writeFileSync(join(other, 'Contents', 'Resources', BUNDLE_MARKER), '')
    await assert.rejects(files.removeBundle(other), /not a menu bar app/)

    const wrongParent = join(scratch, 'wrong', 'folder', 'PRowlet.app')
    mkdirSync(join(wrongParent, 'Contents', 'Resources'), { recursive: true })
    writeFileSync(join(wrongParent, 'Contents', 'Resources', BUNDLE_MARKER), '')
    await assert.rejects(files.removeBundle(wrongParent), /not a menu bar app/)
    assert.ok(existsSync(other) && existsSync(wrongParent))
  })

  it('refuses a link, and leaves what it points at alone', async () => {
    const real = join(scratch, 'real-target')
    mkdirSync(join(real, 'Contents', 'Resources'), { recursive: true })
    writeFileSync(join(real, 'Contents', 'Resources', BUNDLE_MARKER), '')
    const bundle = made('link')
    symlinkSync(real, bundle)
    await assert.rejects(files.removeBundle(bundle), /not a folder/)
    assert.ok(existsSync(join(real, 'Contents', 'Resources', BUNDLE_MARKER)))
  })
})
