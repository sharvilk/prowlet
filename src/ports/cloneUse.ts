// Who is using which clone right now, shared by every part of the service that reads a clone (reviews, questions),
// so that a clone is tidied only while nobody is using it.
//
//   enter(dir, signal?) ─► users + 1; waits for a tidy that is running on that clone (a stop request ends the wait)
//   leave(dir, tidy) ─► users - 1; the last one out starts `tidy` (never awaited by the caller)
//   settled() ─► resolves when every tidy started so far has ended (tests only)
//   backOff(dir, until) / backedOff(dir, now) ─► a clone whose tidy ran out of time is left alone for a day
//
// A running review reads the clone's objects straight from it (its checkout borrows them), so git may not
// repack or prune the clone under it. Each use enters before it touches the clone and leaves after its last
// read; a tidy starts only when the count is back to zero, and a use that starts during a tidy waits for it.
// An entry is dropped when its count is zero and its tidy has ended, so the map holds only clones in use.

type Entry = { users: number; tidying: Promise<void> | null }

const entries = new Map<string, Entry>()
const running = new Set<Promise<void>>()
const reported = new Set<string>()

/**
 * Counts one more user of the clone, then waits for a tidy of it that is already running. A stop request ends
 * the wait: the count is given back and the answer is false (the caller must not use the clone, nor `leave`).
 */
export async function enter(dir: string, signal?: AbortSignal): Promise<boolean> {
  let entry = entries.get(dir)
  if (entry === undefined) {
    entry = { users: 0, tidying: null }
    entries.set(dir, entry)
  }
  entry.users += 1
  while (entry.tidying !== null) {
    if (signal?.aborted === true) {
      entry.users -= 1
      return false
    }
    const waiting = entry.tidying
    let onAbort: () => void = () => undefined
    const stopped = new Promise<void>((resolve) => {
      onAbort = () => resolve()
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([waiting, stopped])
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }
  return true
}

/**
 * One user less. The last one out starts `tidy`, which must not reject; the caller does not wait for it.
 * Calling it without a matching `enter` does nothing.
 */
export function leave(dir: string, tidy: () => Promise<void>): void {
  const entry = entries.get(dir)
  if (entry === undefined || entry.users === 0) return
  entry.users -= 1
  if (entry.users > 0 || entry.tidying !== null) return
  const tidying: Promise<void> = tidy()
    .catch(() => undefined)
    .finally(() => {
      entry.tidying = null
      running.delete(tidying)
      if (entry.users === 0 && entries.get(dir) === entry) entries.delete(dir)
    })
  entry.tidying = tidying
  running.add(tidying)
}

/** Resolves when every tidy started so far has ended. Only tests wait on it: a stopping service does not. */
export async function settled(): Promise<void> {
  while (running.size > 0) await Promise.all([...running])
}

/** True the first time it is asked for a clone, so a tidy that keeps failing is reported once, not at every review. */
export function firstFailure(dir: string): boolean {
  if (reported.has(dir)) return false
  reported.add(dir)
  return true
}

const quiet = new Map<string, number>()

/** Keeps a clone from being tidied before `until` (milliseconds since the epoch). */
export function backOff(dir: string, until: number): void {
  quiet.set(dir, until)
}

/** True while the clone is being left alone; the entry goes when its time has passed. */
export function backedOff(dir: string, now: number): boolean {
  const until = quiet.get(dir)
  if (until === undefined) return false
  if (now < until) return true
  quiet.delete(dir)
  return false
}
