// The files of the menu bar's applet bundle: the packaged owl pictures copied in, the finished bundle moved into place
// and a bundle deleted. The applet itself is compiled by `osacompile` (core/menubar-install.ts); this is the part that
// needs the file system directly.
//
//   <state folder>/menubar/build/PRowlet.app   where install builds, signs and marks it
//   <state folder>/menubar/PRowlet.app         where it runs from
//
//   addResources(bundle) ─► <bundle>/Contents/Resources/tiles/<state>-<pixels>.png  +  written-by-prowlet
//   <state folder>/menubar/previous/PRowlet.app  where the old app waits during a swap, outside the build folder
//   <state folder>/menubar/install.lock         the lock around an install or a remove
//
//   swapIn(state)        ─► build/PRowlet.app takes the place of PRowlet.app (the old one waits in previous/ until the move
//                           worked; when it cannot be put back it stays there and the call rejects with OldAppKept)
//   removeBundle(bundle, state) ─► only <state>/menubar/PRowlet.app, a real folder holding that marker
//   clearBuild(state)    ─► the build folder, nothing else, and only one PRowlet made (it holds the marker) or an empty one
//   lock(state)          ─► install.lock, created exclusively; null while a live process holds it
//
// Every path that is moved or deleted is judged by its real path against the state folder's real path, so a link
// anywhere on the way (the menubar folder itself included) is refused, and the marker is read again right before a
// delete. A bundle PRowlet did not build and a path anywhere else are refused before anything is touched.

import type { Stats } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BUILD_FOLDER,
  BUNDLE_MARKER,
  BUNDLE_NAME,
  LOCK_FILE,
  MENUBAR_FOLDER,
  OldAppKept,
  PREVIOUS_FOLDER,
  TILES_FOLDER,
} from '../core/menubar-applet.js'
import type { AppletFiles } from '../core/ports.js'

/** Where the built package keeps the pictures: `dist/menubar-tiles`, beside `dist/ports` (the build copies `src/menubar-tiles` there). */
export const DEFAULT_TILES_FOLDER = fileURLToPath(new URL('../menubar-tiles/', import.meta.url))

/** A lock this old is taken over even if its process id is alive: an install takes a minute, and ids get reused. */
const LOCK_STALE_MS = 10 * 60_000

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

/** Whether the lock file names a live process and is recent; a file that cannot be read counts as held, never as free. */
async function lockIsHeld(file: string): Promise<boolean> {
  try {
    const found = await lstat(file)
    if (Date.now() - found.mtimeMs > LOCK_STALE_MS) return false
    const pid = Number((await readFile(file, 'utf8')).trim())
    if (!Number.isInteger(pid) || pid < 1) return false
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM'
    }
  } catch (error) {
    return !isMissing(error)
  }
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
      const waiting = join(parent, PREVIOUS_FOLDER)
      const previous = join(waiting, BUNDLE_NAME)
      await requireOurs(staged, build)
      // An old app left behind by a swap that could not undo itself: put it back, or drop it when a bundle is there.
      if ((await lstatOrNull(previous)) !== null) {
        if ((await lstatOrNull(bundle)) === null) await rename(previous, bundle)
        else {
          await requireOurs(previous, waiting)
          await rm(previous, { recursive: true })
        }
      }
      const old = await lstatOrNull(bundle)
      if (old !== null) {
        await requireOurs(bundle, parent)
        await mkdir(waiting, { recursive: true, mode: 0o700 })
        await rename(bundle, previous)
      }
      try {
        await rename(staged, bundle)
      } catch (error) {
        if (old === null) throw error
        try {
          await rename(previous, bundle)
        } catch {
          throw new OldAppKept(previous)
        }
        throw error
      }
      // The new bundle is in place; failing to tidy up is not a failed install.
      await rm(previous, { recursive: true, force: true }).catch(() => undefined)
      await rm(build, { recursive: true, force: true }).catch(() => undefined)
    },

    async clearBuild(stateFolder) {
      const parent = await menubarFolder(stateFolder)
      const build = join(parent, BUILD_FOLDER)
      const found = await lstatOrNull(build)
      if (found === null) return
      if (!found.isDirectory()) throw new Error('the menu bar build folder is not a folder')
      await requireRealFolder(build, build)
      const inside = await readdir(build)
      if (inside.length > 0 && !inside.includes(BUNDLE_MARKER)) {
        throw new Error('the menu bar build folder was not made by PRowlet')
      }
      await rm(build, { recursive: true })
    },

    async lock(stateFolder) {
      const folder = await menubarFolder(stateFolder)
      await mkdir(folder, { recursive: true, mode: 0o700 })
      const file = join(folder, LOCK_FILE)
      const mine = `${process.pid}\n`
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await writeFile(file, mine, { flag: 'wx', mode: 0o600 })
          return async () => {
            if ((await readFile(file, 'utf8').catch(() => null)) === mine) {
              await rm(file, { force: true })
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          if (await lockIsHeld(file)) return null
          await rm(file, { force: true })
        }
      }
      return null
    },
  }
}
