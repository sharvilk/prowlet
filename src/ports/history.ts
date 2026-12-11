// Moving PRowlet's history aside for `prowlet reset`: the state database with its write-ahead and shared-memory
// files, and the service log, go into a new folder under `<state folder>/backups/`. Nothing is deleted. Anything else
// in the state folder (the settings, the clones, the window token) is never named here, so it is never touched.
//
//   <state folder>/state.db, state.db-wal, state.db-shm, prowlet.log   (each only if present)
//        │  one rename each, in this order
//        ▼
//   <state folder>/backups/reset-YYYYMMDD-HHMMSS[-2, -3 ...]/            mode 0700, made fresh, never reused
//
// When a rename fails part-way, what was already moved is moved back before the call rejects; `restored` on the
// error says whether that worked. `undo` on a finished move does the same later (the fresh database failed to open):
// whatever now sits at the original names is removed first, because that is only what the failed attempt made.

import { chmod, lstat, mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import type { HistoryPort, MovedAside } from '../core/ports.js'

export const BACKUPS_FOLDER = 'backups'
const FOLDER_MODE = 0o700
const MAX_SUFFIX = 1000

/** A move that failed; `restored` says whether what had been moved is back where it was. */
export class MoveAsideError extends Error {
  readonly restored: boolean
  readonly code: string
  readonly folder: string
  constructor(code: string, restored: boolean, folder: string) {
    super(`the history could not be moved (${code})`)
    this.name = 'MoveAsideError'
    this.code = code
    this.restored = restored
    this.folder = folder
  }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? 'unknown'

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return false
    throw error
  }
}

/** Makes `<parent>/<name>`, or `<name>-2`, `-3` ... when that exists; mode 0700. Returns its path. */
async function freshFolder(parent: string, name: string): Promise<string> {
  await mkdir(parent, { recursive: true, mode: FOLDER_MODE })
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const path = join(parent, n === 1 ? name : `${name}-${n}`)
    try {
      await mkdir(path, { mode: FOLDER_MODE })
      await chmod(path, FOLDER_MODE)
      return path
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error
    }
  }
  throw Object.assign(new Error('no free backup folder name'), { code: 'EEXIST' })
}

export function nodeHistory(
  paths: { folder: string; state: string; log: string },
  /** Replaces the rename, to make one fail; only tests pass it. */
  fs: { rename: typeof rename } = { rename },
): HistoryPort {
  const files = [paths.state, `${paths.state}-wal`, `${paths.state}-shm`, paths.log]

  const putBack = async (
    from: string,
    moved: readonly string[],
    freshMade: boolean,
  ): Promise<boolean> => {
    let ok = true
    if (freshMade) {
      // the fresh database, with whichever side files, must not sit beside the old one coming back
      for (const path of files.slice(0, 3)) {
        try {
          await rm(path, { force: true })
        } catch {
          ok = false
        }
      }
    }
    for (const name of [...moved].reverse()) {
      const original = join(dirname(paths.state), name)
      try {
        await fs.rename(join(from, name), original)
      } catch {
        ok = false
      }
    }
    if (ok) {
      try {
        if ((await readdir(from)).length === 0) await rmdir(from)
      } catch {
        // an empty leftover folder is harmless
      }
    }
    return ok
  }

  return {
    async present() {
      const found: string[] = []
      for (const path of files) if (await exists(path)) found.push(basename(path))
      return found
    },

    async moveAside(stamp) {
      const target = await freshFolder(join(paths.folder, BACKUPS_FOLDER), `reset-${stamp}`)
      const moved: string[] = []
      try {
        for (const path of files) {
          if (!(await exists(path))) continue
          await fs.rename(path, join(target, basename(path)))
          moved.push(basename(path))
        }
      } catch (error) {
        const restored = await putBack(target, moved, false)
        throw new MoveAsideError(codeOf(error), restored, target)
      }
      const result: MovedAside = {
        folder: target,
        moved,
        undo: () => putBack(target, moved, true),
      }
      return result
    },
  }
}
