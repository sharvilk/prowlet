// The files of the menu bar's applet bundle: the packaged owl pictures copied in, the finished bundle moved into place
// and a bundle deleted. The applet itself is compiled by `osacompile` (core/menubar-install.ts); this is the part that
// needs the file system directly.
//
//   <state folder>/menubar/build/PRowlet.app   where install builds, signs and marks it
//   <state folder>/menubar/PRowlet.app         where it runs from
//
//   addResources(bundle) ─► <bundle>/Contents/Resources/tiles/<state>-<pixels>.png  +  written-by-prowlet
//   swapIn(state)        ─► build/PRowlet.app takes the place of PRowlet.app (the old one is kept until the move worked)
//   removeBundle(bundle, state) ─► only <state>/menubar/PRowlet.app, a real folder holding that marker
//   clearBuild(state)    ─► the build folder, nothing else
//
// Every path that is moved or deleted is judged by its real path against the state folder's real path, so a link
// anywhere on the way (the menubar folder itself included) is refused, and the marker is read again right before a
// delete. A bundle PRowlet did not build and a path anywhere else are refused before anything is touched.

import type { Stats } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BUILD_FOLDER,
  BUNDLE_MARKER,
  BUNDLE_NAME,
  MENUBAR_FOLDER,
  TILES_FOLDER,
} from '../core/menubar-applet.js'
import type { AppletFiles } from '../core/ports.js'

/** Where the built package keeps the pictures: `dist/menubar-tiles`, beside `dist/ports` (the build copies `src/menubar-tiles` there). */
export const DEFAULT_TILES_FOLDER = fileURLToPath(new URL('../menubar-tiles/', import.meta.url))

const PREVIOUS_BUNDLE = 'previous.app'

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

/** Throws unless `folder` is, by its real path, exactly `expected`. */
async function requireRealFolder(folder: string, expected: string): Promise<void> {
  let real: string
  try {
    real = await realpath(folder)
  } catch {
    throw new Error('not a menu bar app of PRowlet')
  }
  if (real !== expected) throw new Error('not a menu bar app of PRowlet')
}

async function menubarFolder(stateFolder: string): Promise<string> {
  return join(await realpath(stateFolder), MENUBAR_FOLDER)
}

/** Throws unless `bundle` is a real folder named PRowlet.app, directly inside `parent` (by real path), holding the marker. */
async function requireOurs(bundle: string, parent: string): Promise<void> {
  if (basename(bundle) !== BUNDLE_NAME) throw new Error('not a menu bar app of PRowlet')
  await requireRealFolder(dirname(bundle), parent)
  const found = await lstat(bundle)
  if (!found.isDirectory()) throw new Error('the menu bar app is not a folder')
  try {
    await lstat(join(bundle, 'Contents', 'Resources', BUNDLE_MARKER))
  } catch {
    throw new Error('PRowlet did not build this app')
  }
}

export function nodeAppletFiles(options: { tiles?: string } = {}): AppletFiles {
  const tiles = options.tiles ?? DEFAULT_TILES_FOLDER
  return {
    async addResources(bundle) {
      const names = (await readdir(tiles)).filter((name) => name.endsWith('.png'))
      if (names.length === 0) throw new Error('no tile pictures found')
      const resources = join(bundle, 'Contents', 'Resources')
      await mkdir(join(resources, TILES_FOLDER), { recursive: true })
      for (const name of names)
        await copyFile(join(tiles, name), join(resources, TILES_FOLDER, name))
      await writeFile(join(resources, BUNDLE_MARKER), 'Built by prowlet menubar install.\n', {
        mode: 0o644,
      })
    },

    async removeBundle(bundle, stateFolder) {
      if ((await lstatOrNull(bundle)) === null) return
      const parent = await menubarFolder(stateFolder)
      await requireOurs(bundle, parent)
      // The folder could have been swapped for a link between the checks and the delete; look again just before.
      await requireOurs(bundle, parent)
      await rm(bundle, { recursive: true })
    },

    async swapIn(stateFolder) {
      const parent = await menubarFolder(stateFolder)
      const build = join(parent, BUILD_FOLDER)
      const staged = join(build, BUNDLE_NAME)
      const bundle = join(parent, BUNDLE_NAME)
      const previous = join(build, PREVIOUS_BUNDLE)
      await requireOurs(staged, build)
      const old = await lstatOrNull(bundle)
      if (old !== null) {
        await requireOurs(bundle, parent)
        await rename(bundle, previous)
      }
      try {
        await rename(staged, bundle)
      } catch (error) {
        if (old !== null) await rename(previous, bundle)
        throw error
      }
      // The new bundle is in place; failing to tidy the build folder is not a failed install.
      await rm(build, { recursive: true, force: true }).catch(() => undefined)
    },

    async clearBuild(stateFolder) {
      const parent = await menubarFolder(stateFolder)
      const build = join(parent, BUILD_FOLDER)
      const found = await lstatOrNull(build)
      if (found === null) return
      if (!found.isDirectory()) throw new Error('the menu bar build folder is not a folder')
      await requireRealFolder(build, build)
      await rm(build, { recursive: true })
    },
  }
}
