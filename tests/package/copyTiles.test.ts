// `copyTiles` in scripts/copy-window.mjs: the owl pictures go into the built package folder, and nothing else from
// their source folder does.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..', '..')

type Copier = { copyTiles(dist?: string): string }

let scratch: string
let copier: Copier
before(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'prowlet-copy-tiles-'))
  copier = (await import(pathToFileURL(join(ROOT, 'scripts', 'copy-window.mjs')).href)) as Copier
})
after(() => rmSync(scratch, { recursive: true, force: true }))

describe('copyTiles', () => {
  it('copies the twenty pictures to <dist>/menubar-tiles and leaves the README behind', () => {
    const dist = join(scratch, 'fresh')
    mkdirSync(dist)
    const target = copier.copyTiles(dist)
    assert.equal(target, join(dist, 'menubar-tiles'))
    const copied = readdirSync(target)
    assert.equal(copied.length, 20)
    assert.ok(copied.every((name) => name.endsWith('.png')))
    assert.ok(copied.includes('needs-reviewing-40.png'))
  })

  it('replaces what was there, so a stale picture does not stay', () => {
    const dist = join(scratch, 'stale')
    mkdirSync(join(dist, 'menubar-tiles'), { recursive: true })
    writeFileSync(join(dist, 'menubar-tiles', 'old-16.png'), 'stale')
    copier.copyTiles(dist)
    assert.equal(existsSync(join(dist, 'menubar-tiles', 'old-16.png')), false)
    assert.ok(existsSync(join(dist, 'menubar-tiles', 'idle-20.png')))
  })
})
