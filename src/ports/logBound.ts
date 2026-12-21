// Keeps the service log from growing without end. launchd and systemd append everything the service prints to
// `prowlet.log`; nothing else ever shortens it, so this does.
//
//   prowlet.log over the limit?  ─ no ─► left alone
//        │ yes
//        ▼
//   open it (never through a link, and only the file just looked at), read its last `keep` bytes, from the start of a
//   whole line (from a whole character when the kept part holds no line to start at)
//        ▼
//   prowlet.log.1  ◄── written whole beside it, then renamed over the old .1
//        ▼
//   prowlet.log    ◄── truncated to nothing, in place (the file is never renamed or replaced)
//
// The writer holds prowlet.log open for appending (systemd's `append:` documents it; launchd's descriptors carry the
// append flag on a running service), so after the truncation its next write lands at the new end of the file and leaves no hole. The one thing
// that can be lost is a line written between reading the size and the truncation (the time .1 takes to write).

import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

import { writeWholeFile } from './files.js'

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
  /** Runs between the first look and the open, to put something else at the path; only tests pass it. */
  between: () => Promise<void> = () => Promise.resolve(),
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
  await between()

  // never through a link, and only the file that was looked at. The identity is device and inode: a file made after the
  // original was deleted can share its inode on some file systems; that is a file the owner's own account wrote.
  const handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW)
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
      throw new Error('the service log was replaced while it was being looked at')
    }
    const { size } = opened
    // replaced or shrunk since the first look: not ours to cut
    if (size <= limit) return 'within'
    // one byte before the kept part, to know whether the cut falls on a line start
    const start = Math.max(0, size - keep)
    const from = Math.max(0, start - 1)
    const read = Buffer.alloc(size - from)
    const { bytesRead } = await handle.read(read, 0, read.length, from)
    let kept: Uint8Array = read.subarray(0, bytesRead)
    if (start > 0) {
      const startsALine = kept[0] === 0x0a
      kept = kept.subarray(1)
      if (!startsALine) kept = fromWholeLine(kept)
    }
    // the bytes as they are: the log may hold text that is not UTF-8
    await writeWholeFile(`${path}${OLD_LOG_SUFFIX}`, kept, info.mode & 0o777)
    await handle.truncate(0)
  } finally {
    await handle.close()
  }
  return 'bounded'
}

/**
 * The cut landed inside a line: begin at the next whole one. When there is none to begin at (no newline, or the only one
 * is the last byte, a single line longer than the kept part), begin at the next whole character instead.
 */
function fromWholeLine(kept: Uint8Array): Uint8Array {
  const newline = kept.indexOf(0x0a)
  if (newline >= 0 && newline < kept.length - 1) return kept.subarray(newline + 1)
  let skip = 0
  while (skip < kept.length && (kept[skip]! & 0xc0) === 0x80) skip++
  return kept.subarray(skip)
}
