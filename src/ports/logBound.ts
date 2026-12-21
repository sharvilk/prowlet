// Keeps the service log from growing without end. launchd and systemd append everything the service prints to
// `prowlet.log`; nothing else ever shortens it, so this does.
//
//   prowlet.log over the limit?  ─ no ─► left alone
//        │ yes
//        ▼
//   read its last `keep` bytes, from the start of a whole line
//        ▼
//   prowlet.log.1  ◄── written whole beside it, then renamed over the old .1
//        ▼
//   prowlet.log    ◄── truncated to nothing, in place (the file is never renamed or replaced)
//
// The writer holds prowlet.log open for appending (systemd's `append:` documents it; launchd's descriptors carry the
// append flag on a running service), so after the truncation its next write lands at the new end of the file and leaves no hole. The one thing
// that can be lost is a line written between reading the size and the truncation (the time .1 takes to write).

import { lstat, open } from 'node:fs/promises'

import { writeFileAtomic } from './files.js'

/** A log longer than this many bytes is cut down. */
export const LOG_LIMIT_BYTES = 5 * 1024 * 1024
/** The newest part of a long log that goes to `.1`. */
export const LOG_KEEP_BYTES = 1024 * 1024
/** The file the newest part is kept in. */
export const OLD_LOG_SUFFIX = '.1'

export type LogBound = 'missing' | 'within' | 'bounded'

/** Cuts the log at `path` down when it is over `limit`; the thrown error is the caller's to tell once. */
export async function boundLog(
  path: string,
  sizes: { limit?: number; keep?: number } = {},
): Promise<LogBound> {
  const limit = sizes.limit ?? LOG_LIMIT_BYTES
  const keep = sizes.keep ?? LOG_KEEP_BYTES
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
  if (!info.isFile()) throw new Error('the service log is not a plain file')
  if (info.size <= limit) return 'within'

  const handle = await open(path, 'r+')
  try {
    const { size } = await handle.stat()
    // replaced or shrunk since the first look: not ours to cut
    if (size <= limit) return 'within'
    const start = Math.max(0, size - keep)
    const tail = Buffer.alloc(size - start)
    const { bytesRead } = await handle.read(tail, 0, tail.length, start)
    let kept = tail.subarray(0, bytesRead)
    if (start > 0) {
      // the cut usually lands inside a line: begin at the next whole one; with no newline, at the next whole character
      const newline = kept.indexOf(0x0a)
      if (newline >= 0) kept = kept.subarray(newline + 1)
      else {
        let skip = 0
        while (skip < kept.length && (kept[skip]! & 0xc0) === 0x80) skip++
        kept = kept.subarray(skip)
      }
    }
    // the bytes as they are: the log may hold text that is not UTF-8
    await writeFileAtomic(`${path}${OLD_LOG_SUFFIX}`, kept, info.mode & 0o777)
    await handle.truncate(0)
  } finally {
    await handle.close()
  }
  return 'bounded'
}
