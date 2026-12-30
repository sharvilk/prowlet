// Looking a program up on PATH, for the one program PRowlet starts on a pull request's behalf
// (`claude`). The lookup is done here, before the start, so the answer is an absolute path that
// cannot depend on the folder the program runs in: empty and relative PATH entries are ignored, the
// file must be a regular executable one, and a file inside the workspace is never an answer.

import { access, constants, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'

import { leavesFolder, pathEntries } from '../core/pathEnv.js'
import type { ProgramFinder } from '../core/ports.js'

async function isRegularExecutable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false
    await access(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function insideRoot(file: string, root: string): Promise<boolean> {
  const [realFile, realRoot] = await Promise.all([realpath(file), realpath(root)])
  const rel = relative(realRoot, realFile)
  return rel === '' || (!leavesFolder(rel) && !isAbsolute(rel))
}

export const nodeProgramFinder: ProgramFinder = {
  async find(name, pathValue, excludeRoot) {
    if (name === '' || name.includes('/')) return undefined
    for (const entry of pathEntries(pathValue)) {
      const file = join(entry, name)
      if (!(await isRegularExecutable(file))) continue
      if (excludeRoot !== undefined && (await insideRoot(file, excludeRoot).catch(() => true)))
        continue
      return file
    }
    return undefined
  },
}
