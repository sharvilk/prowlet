// The owner's notes folder, `<state folder>/profile/`: whole-file writes, mode 0600 in folders of mode 0700, and a
// refusal to follow a link. What the files hold is core/memory.ts.

import { join } from 'node:path'

import type { FilePort, ProfilePort } from '../core/ports.js'

export const PROFILE_FOLDER = 'profile'
const FILE_MODE = 0o600

/** A name that stays inside the folder: plain segments only, no `.` or `..`. */
function inside(root: string, name: string): string {
  const parts = name.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw Object.assign(new Error('a notes file name must stay inside the profile folder'), {
      code: 'EINVAL',
    })
  }
  return join(root, ...parts)
}

export function nodeProfile(stateFolder: string, files: FilePort): ProfilePort {
  const root = join(stateFolder, PROFILE_FOLDER)
  return {
    async read(name) {
      const path = inside(root, name)
      const facts = await files.stat(path)
      if (facts === undefined) return undefined
      if (facts.kind !== 'file') {
        throw Object.assign(new Error('a notes file is not a plain file'), { code: 'ENOTFILE' })
      }
      return files.read(path)
    },

    async write(name, text) {
      await files.writeAtomic(inside(root, name), text, FILE_MODE, true)
    },

    async list(folder) {
      const names = await files.list(inside(root, folder))
      return names.map((entry) => entry.name).sort()
    },
  }
}
