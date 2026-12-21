// The files `init` and `service` write: whole or not at all. The text goes to a temporary file in
// the same folder (created exclusively, with the final permissions from the start), is flushed,
// and is renamed over the target, so a crash or a full disk leaves the old file or none, never half
// of a new one. The temporary file is removed when anything fails.

import { randomBytes } from 'node:crypto'
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { FilePort } from '../core/ports.js'

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

/** Writes the whole file or none of it, as `FilePort.writeAtomic` does, from text or from raw bytes. */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  mode: number,
  privateFolder = false,
): Promise<void> {
  const folder = dirname(path)
  await mkdir(folder, { recursive: true, ...(privateFolder ? { mode: 0o700 } : {}) })
  const temporary = join(folder, `.${randomBytes(6).toString('hex')}.tmp`)
  try {
    const handle = await open(temporary, 'wx', mode)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await chmod(temporary, mode) // the process umask may have cleared bits at creation
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  // The rename itself reaches the disk only when the folder is flushed; where that is not possible it is skipped.
  try {
    const directory = await open(folder, 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  } catch {
    // best effort
  }
}

export const nodeFiles: FilePort = {
  async read(path) {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  },

  writeAtomic: (path, text, mode, privateFolder = false) =>
    writeFileAtomic(path, text, mode, privateFolder),

  async append(path, text, mode, privateFolder = false) {
    await mkdir(dirname(path), { recursive: true, ...(privateFolder ? { mode: 0o700 } : {}) })
    await appendFile(path, text, { encoding: 'utf8', mode })
  },

  async inspect(path) {
    try {
      const info = await lstat(path)
      return {
        kind: info.isFile() ? 'file' : info.isDirectory() ? 'dir' : 'other',
        mode: info.mode & 0o777,
        uid: info.uid,
        nlink: info.nlink,
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      throw error
    }
  },

  async readStrict(path) {
    let bytes: Buffer
    try {
      bytes = await readFile(path)
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      throw Object.assign(new Error('the file is not valid UTF-8'), { code: 'EBADUTF8' })
    }
  },

  async listStrict(path) {
    try {
      return await readdir(path)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  },

  async remove(path) {
    await rm(path, { force: true })
  },

  async stat(path) {
    try {
      const info = await lstat(path)
      return {
        kind: info.isFile() ? 'file' : info.isDirectory() ? 'dir' : 'other',
        mode: info.mode & 0o777,
        uid: info.uid,
      }
    } catch {
      return undefined
    }
  },

  async list(path) {
    try {
      const names = await readdir(path)
      const out: { name: string; mtimeMs: number }[] = []
      for (const name of names) {
        try {
          out.push({ name, mtimeMs: (await lstat(join(path, name))).mtimeMs })
        } catch {
          // gone since the listing
        }
      }
      return out
    } catch {
      return []
    }
  },

  async realpath(path) {
    try {
      return await realpath(path)
    } catch {
      return undefined
    }
  },

  async exists(path) {
    try {
      await stat(path)
      return true
    } catch {
      return false
    }
  },
}
