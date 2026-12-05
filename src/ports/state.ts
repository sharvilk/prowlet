// Atomic state writes: the file is written whole to a temporary file beside it, flushed, then
// renamed over the target, then the folder is flushed so the rename itself survives a crash. A
// reader sees the old file or the new one, never half of either, and a crash leaves at worst a
// stray temporary file. Files are owner-only (0600), their folders 0700.

import { randomBytes } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export const FILE_MODE = 0o600
export const DIR_MODE = 0o700

/** Flushes a folder's entries to disk so a rename in it survives a crash. */
export async function syncDir(dir: string, opener: typeof open = open): Promise<void> {
  let handle
  try {
    handle = await opener(dir, 'r')
    await handle.sync()
  } catch (error) {
    // Some platforms refuse to open or sync a folder; any other failure is real.
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EPERM' && code !== 'EINVAL' && code !== 'EISDIR') throw error
  } finally {
    await handle?.close()
  }
}

export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  syncFolder: (dir: string) => Promise<void> = syncDir,
): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  const temp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    const file = await open(temp, 'wx', FILE_MODE)
    try {
      await file.writeFile(data)
      // The mode given to open is cut by the umask; this sets it exactly.
      await file.chmod(FILE_MODE)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temp, path)
    await syncFolder(dir)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}
