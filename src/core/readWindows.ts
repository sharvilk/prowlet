// The Read calls a pass is given for a file that one Read cannot return whole: the `offset` and `limit` of each changed
// range with some lines around it, worked out here so the model does not have to. Pure. What counts as read is still
// only what a successful Read returned (coverage.ts): a window that fails leaves its lines unread.
//
//   changed ranges ─► lines around each ─► close ones joined ─► cut to WINDOW_LINES ─► [{ offset, limit }]
//                                                                  more than MAX_WINDOWS ─► none (stays unread)

import { DEFAULT_READ_LINES } from './coverage.js'

/**
 * The most bytes a file may hold and still be asked for whole. One Read returns about 25,000 tokens: a longer file
 * comes back as its first page only (54 KB of a 192 KB file, as measured), and what lies past that page stays unread.
 * So a file over this size, which is under one page, is asked for by the ranges that changed. Claude Code refuses a
 * whole Read altogether above 256 KiB.
 */
export const READ_WHOLE_MAX_BYTES = 48 * 1024

/** Lines shown before and after a changed range. */
export const WINDOW_CONTEXT = 20
/** Ranges no further apart than this are read in one call. */
export const WINDOW_JOIN_GAP = 100
/** The most lines one of these calls asks for: a large file often has long lines, and one call has a size limit. */
export const WINDOW_LINES = 500
/** The most calls one file is given; a file that needs more is not asked for in windows. */
export const MAX_WINDOWS = 8

export type ReadWindow = { offset: number; limit: number }

type Range = { start: number; end: number }

/** Whether some changed line lies past what a Read with no `limit` returns. */
export const endsPastOneRead = (hunks: readonly Range[]): boolean =>
  hunks.some((hunk) => hunk.end > DEFAULT_READ_LINES)

/**
 * The calls that together return every line of `hunks`, or null when there would be more than MAX_WINDOWS. A file with
 * no changed lines (a rename) gets its first lines, since one successful Read is all it needs.
 */
export function readWindows(hunks: readonly Range[]): ReadWindow[] | null {
  if (hunks.length === 0) return [{ offset: 1, limit: WINDOW_LINES }]
  const joined: Range[] = []
  for (const hunk of [...hunks].sort((a, b) => a.start - b.start)) {
    const start = Math.max(1, hunk.start - WINDOW_CONTEXT)
    const end = Math.max(start, hunk.end + WINDOW_CONTEXT)
    const last = joined[joined.length - 1]
    if (last !== undefined && start - last.end <= WINDOW_JOIN_GAP)
      last.end = Math.max(last.end, end)
    else joined.push({ start, end })
  }
  const windows: ReadWindow[] = []
  for (const range of joined) {
    for (let at = range.start; at <= range.end; at += WINDOW_LINES) {
      if (windows.length === MAX_WINDOWS) return null
      windows.push({ offset: at, limit: Math.min(WINDOW_LINES, range.end - at + 1) })
    }
  }
  return windows
}
