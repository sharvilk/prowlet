// How many lines a file of a checkout has, so an answer's `file` source can be held to a line that exists. It reads
// only a regular file that is not a link and is not past a size bound, and says nothing about the rest (null).

import { lstat, readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import type { FileLines } from '../core/askAnswer.js'
import { errorCodeOf } from '../core/engineTypes.js'
import { leavesFolder } from '../core/pathEnv.js'

/** The largest file whose lines are counted; a bigger one has no countable line and a source naming it is dropped. */
export const MAX_COUNTED_BYTES = 8 * 1024 * 1024

export function nodeFileLines(): FileLines {
  return {
    async lineCount(root, path) {
      const full = resolve(root, path)
      const rel = relative(root, full)
      if (rel === '' || leavesFolder(rel) || isAbsolute(rel)) return null
      let info
      try {
        info = await lstat(full)
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT' || errorCodeOf(error) === 'ENOTDIR') return null
        throw error
      }
      if (!info.isFile() || info.size > MAX_COUNTED_BYTES) return null
      const bytes = await readFile(full)
      if (bytes.includes(0)) return null
      let lines = 0
      for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) lines += 1
      return bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a ? lines + 1 : lines
    },
  }
}
