// The disk side of PRowlet's own clones: where a repository's bare clone lives, how big the store is,
// and the one safe way a clone comes into being.
//
//   <state folder>/clones/            0700
//     <owner>/                        0700, lower case
//       <name>.git/                   a bare clone, made only by `makeClone` below
//       .<name>.git.tmp-<random>/     a clone in progress; never used, removed when its clone ends
//
// A clone is made in the temporary sibling and renamed into place only when git succeeded, so a
// folder PRowlet renamed into place is a finished clone (one a person made or damaged by hand is
// caught by the runner's check before it is used). A crash can leave a temporary folder
// behind: it is never trusted, it counts toward the store's size, and it is not removed by anything
// but a person.

import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { REPO_NAME } from '../core/config.js'

export const CLONES_FOLDER = 'clones'
const BYTES_PER_BLOCK = 512

/** `<clones folder>/<owner>/<name>.git`, lower case; null when the name is not a GitHub repository's. */
export function cloneDirFor(clonesDir: string, owner: string, name: string): string | null {
  if (!REPO_NAME.test(`${owner}/${name}`) || name === '.' || name === '..') return null
  return join(clonesDir, owner.toLowerCase(), `${name.toLowerCase()}.git`)
}

/**
 * Disk space the folder uses, in bytes (what `du` counts, links not followed); 0 when it is not there.
 * Throws when any folder or file in it cannot be read, since a size that skips them would be too small.
 */
export async function folderBytes(root: string): Promise<number> {
  let total = 0
  const pending = [root]
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (isGone(error)) continue
      throw error
    }
    const files: string[] = []
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) pending.push(path)
      else files.push(path)
    }
    const sizes = await Promise.all(
      files.map(async (path) => {
        try {
          return (await lstat(path)).blocks * BYTES_PER_BLOCK
        } catch (error) {
          if (isGone(error)) return 0
          throw error
        }
      }),
    )
    for (const size of sizes) total += size
  }
  return total
}

/** A file that vanished while the store was being measured (a clone ending) is not an error. */
function isGone(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ENOENT'
}

export async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Runs `clone` with the path of a fresh temporary sibling of `finalDir` and renames it into place
 * if `clone` says it worked. The temporary folder is removed on every other outcome.
 * Returns whether `finalDir` is a finished clone now (it also is when another run won the race).
 */
export async function makeClone(
  clonesDir: string,
  finalDir: string,
  clone: (tempDir: string, ownerDir: string) => Promise<boolean>,
): Promise<boolean> {
  const ownerDir = join(finalDir, '..')
  await mkdir(ownerDir, { recursive: true, mode: 0o700 })
  await chmod(clonesDir, 0o700)
  await chmod(ownerDir, 0o700)
  const tempDir = join(
    ownerDir,
    `.${finalDir.split('/').pop() ?? 'clone'}.tmp-${randomBytes(6).toString('hex')}`,
  )
  let placed = false
  try {
    if (!(await clone(tempDir, ownerDir))) return false
    try {
      await rename(tempDir, finalDir)
      placed = true
    } catch {
      return await isFolder(finalDir)
    }
    return true
  } finally {
    if (!placed) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
