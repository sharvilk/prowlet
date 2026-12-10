// The files of the menu bar's applet bundle: the packaged owl pictures copied in, and the bundle deleted. The applet
// itself is compiled by `osacompile` (core/menubar-install.ts); this is the part that needs the file system directly.
//
//   addResources(bundle) ─► <bundle>/Contents/Resources/tiles/<state>-<pixels>.png  +  written-by-prowlet
//   removeBundle(bundle) ─► only <folder named menubar>/PRowlet.app, a real folder holding that marker
//
// A bundle PRowlet did not build, a link, and a path anywhere else are refused before anything is deleted.

import { copyFile, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BUNDLE_MARKER, BUNDLE_NAME, MENUBAR_FOLDER, TILES_FOLDER } from '../core/menubar-applet.js'
import type { AppletFiles } from '../core/ports.js'

/** Where the built package keeps the pictures: `dist/menubar-tiles`, beside `dist/ports` (the build copies `src/menubar-tiles` there). */
export const DEFAULT_TILES_FOLDER = fileURLToPath(new URL('../menubar-tiles/', import.meta.url))

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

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

    async removeBundle(bundle) {
      let found
      try {
        found = await lstat(bundle)
      } catch (error) {
        if (isMissing(error)) return
        throw error
      }
      if (basename(bundle) !== BUNDLE_NAME || basename(dirname(bundle)) !== MENUBAR_FOLDER) {
        throw new Error('not a menu bar app of PRowlet')
      }
      if (!found.isDirectory()) throw new Error('the menu bar app is not a folder')
      try {
        await lstat(join(bundle, 'Contents', 'Resources', BUNDLE_MARKER))
      } catch {
        throw new Error('PRowlet did not build this app')
      }
      await rm(bundle, { recursive: true })
    },
  }
}
