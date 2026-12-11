// The owner's notes folder, `<state folder>/profile/`: whole-file writes, mode 0600 in folders of mode 0700, and a
// refusal to go through a link. What the files hold is core/memory.ts.
//
// A symbolic link is refused wherever it sits: as the file itself, or as `profile/` or a folder inside it (each folder
// from `profile/` down to the file's parent is looked at without following a link). A file with more than one hard link
// is not written or appended to, so a log that is a hard link to something elsewhere is never changed through it. The
// state folder above `profile/` is not checked: it is the owner's own, and the other state files live in it too. A
// folder that already exists with looser permissions is left as it is; only a folder this port makes is 0700.
//
// Only a missing path reads as "not there". Any other failure (a permission error, say) is an error, so a folder the
// owner cannot read never looks like "no notes". File text must be valid UTF-8; anything else rejects with `EBADUTF8`.

import { join } from 'node:path'

import type { FilePort, ProfilePort } from '../core/ports.js'

export const PROFILE_FOLDER = 'profile'
const FILE_MODE = 0o600

const refuse = (message: string, code: string): Error => Object.assign(new Error(message), { code })

/** A name that stays inside the folder: plain segments only, no `.` or `..`. */
function segmentsOf(name: string): string[] {
  const parts = name.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw refuse('a notes file name must stay inside the profile folder', 'EINVAL')
  }
  return parts
}

export function nodeProfile(stateFolder: string, files: FilePort): ProfilePort {
  const root = join(stateFolder, PROFILE_FOLDER)

  /** The path of `name`, after each folder above it (and `profile/` itself) was found to be a folder or missing. */
  async function checked(name: string): Promise<string> {
    const parts = segmentsOf(name)
    let folder = root
    for (const part of [null, ...parts.slice(0, -1)]) {
      if (part !== null) folder = join(folder, part)
      const facts = await files.inspect(folder)
      if (facts !== undefined && facts.kind !== 'dir') {
        throw refuse('a notes folder is a link or not a folder', 'ENOTDIR')
      }
    }
    return join(root, ...parts)
  }

  /** Whether the path is a plain file; refuses one that is something else, and (for a change) one with several hard links. */
  async function plainOrMissing(path: string, forChange: boolean): Promise<boolean> {
    const facts = await files.inspect(path)
    if (facts === undefined) return false
    if (facts.kind !== 'file') throw refuse('a notes file is not a plain file', 'ENOTFILE')
    if (forChange && facts.nlink > 1) {
      throw refuse('a notes file has more than one hard link', 'EMLINK')
    }
    return true
  }

  return {
    async read(name) {
      const path = await checked(name)
      return (await plainOrMissing(path, false)) ? files.readStrict(path) : undefined
    },

    async write(name, text) {
      const path = await checked(name)
      await plainOrMissing(path, true)
      await files.writeAtomic(path, text, FILE_MODE, true)
    },

    async append(name, text) {
      const path = await checked(name)
      await plainOrMissing(path, true)
      await files.append(path, text, FILE_MODE, true)
    },

    async list(folder) {
      const path = join(await checked(`${folder}/x`), '..')
      const names: string[] = []
      for (const entry of await files.listStrict(path)) {
        if ((await files.inspect(join(path, entry)))?.kind === 'file') names.push(entry)
      }
      return names.sort()
    },
  }
}
