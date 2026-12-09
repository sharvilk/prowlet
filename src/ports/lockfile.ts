// The single-instance lock: `<state folder>/prowlet.lock`, holding the owner's process id and the
// time that process started. It is made whole in a temporary file and put in place with a hard link,
// which fails if the lock exists, so a reader never finds a half-written lock and two processes
// never both succeed. Whether a lock left behind is still held is decided in core/lockfile.ts from
// `ps` (the program's name and start time only, never its arguments).
//
//   acquire:  write .prowlet.lock.<random>.tmp ──link──► prowlet.lock
//                                                 │ exists: read it, ask ps about its process
//                                                 │   a live PRowlet ─► { ok: false, heldBy }
//                                                 │   anything else  ─► move it aside, check it is the
//                                                 │                     file that was judged, delete it, try again (3 times)
//   release:  remove prowlet.lock, only if it still names this process
//
// Replacing a stale lock: asking `ps` takes tens of milliseconds, and in that time another process
// may already have replaced the stale lock with its own. So the stale file is renamed to a unique
// name (atomic), and what was moved is compared with the text that was judged stale. If it is the
// same, it is deleted. If it is not (a fresh lock that arrived meanwhile), it is linked back at once
// and this process starts over, finding the other's lock live.
//
// `inspect` from the process that holds the lock (the local API runs inside it) answers held, with its own
// pid. Only a port that has itself acquired the lock and not yet released it says so; a starter still treats
// its own id in a leftover file as stale (core/lockfile.ts).
//
// Known limits: between the rename and the link back (two file system calls, no waiting on other
// programs) a third process could take the lock, in which case the put-back fails and that lock's
// owner and the third process both run; that needs three starters inside the same few
// microseconds after a crash. A reused process id that is another Node program (`node`, or
// `MainThread` on Linux with Node 24) started in the same second as the old PRowlet would look live.

import { randomBytes } from 'node:crypto'
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { LockError, formatLock, lockHolder, parseLock, parseProbe } from '../core/lockfile.js'
import type { LockPort, LockRecord, ProcessProbe } from '../core/lockfile.js'
import type { ProcessPort } from '../core/ports.js'
import { DIR_MODE, FILE_MODE } from './state.js'

const PS_FILES = ['/bin/ps', '/usr/bin/ps'] as const
const PS_TIMEOUT_MS = 5000
const ATTEMPTS = 3

export function fileLock(deps: {
  path: string
  processes: ProcessPort
  selfPid: number
  files?: readonly string[]
}): LockPort {
  /** True from the moment this port took the lock until it released it: then the lock's holder is this very process. */
  let owned = false

  /** The process table's answer for one id: the probe, null for no such process, or 'unknown' when `ps` cannot be run. */
  async function probe(pid: number): Promise<ProcessProbe | null | 'unknown'> {
    for (const file of deps.files ?? PS_FILES) {
      let ran
      try {
        ran = await deps.processes.run(file, ['-p', String(pid), '-o', 'lstart=,comm='], {
          cwd: '/',
          env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
          timeoutMs: PS_TIMEOUT_MS,
        })
      } catch {
        continue
      }
      if (ran.timedOut || ran.truncated) return 'unknown'
      if (ran.exit.code === 1 && ran.stdout.trim() === '') return null
      if (ran.exit.code !== 0) return 'unknown'
      return parseProbe(ran.stdout)
    }
    return 'unknown'
  }

  async function holder(record: LockRecord | null): Promise<'live' | 'stale'> {
    if (record === null) return 'stale'
    let answer = await probe(record.pid)
    if (answer === 'unknown') {
      // No process table: fall back to "is there such a process" and trust the lock.
      try {
        process.kill(record.pid, 0)
        answer = { started: record.started, name: 'node' }
      } catch (error) {
        answer =
          (error as NodeJS.ErrnoException).code === 'EPERM'
            ? { started: record.started, name: 'node' }
            : null
      }
    }
    return lockHolder({ record, probe: answer, selfPid: deps.selfPid })
  }

  async function readText(): Promise<string | 'missing'> {
    try {
      return await readFile(deps.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
      throw error
    }
  }

  async function read(): Promise<LockRecord | null | 'missing'> {
    const text = await readText()
    return text === 'missing' ? 'missing' : parseLock(text)
  }

  /** Removes the lock file, but only if it still holds `judged`, the text that was found stale. */
  async function removeStale(judged: string): Promise<void> {
    if ((await readText()) !== judged) return
    const aside = join(dirname(deps.path), `.prowlet.lock.${randomBytes(6).toString('hex')}.stale`)
    try {
      await rename(deps.path, aside)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    try {
      if ((await readFile(aside, 'utf8')) !== judged) {
        // Not the file that was judged: put it back (a link fails if another lock arrived since).
        await link(aside, deps.path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
      }
    } finally {
      await rm(aside, { force: true })
    }
  }

  return {
    async acquire() {
      const dir = dirname(deps.path)
      await mkdir(dir, { recursive: true, mode: DIR_MODE })
      const own = await probe(deps.selfPid)
      const started = own === null || own === 'unknown' ? '' : own.started
      const temp = join(dir, `.prowlet.lock.${randomBytes(6).toString('hex')}.tmp`)
      await writeFile(temp, formatLock({ pid: deps.selfPid, started }), {
        flag: 'wx',
        mode: FILE_MODE,
      })
      try {
        for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
          try {
            await link(temp, deps.path)
            owned = true
            return {
              ok: true as const,
              release: async () => {
                owned = false
                const now = await read().catch(() => 'missing' as const)
                if (now !== 'missing' && now !== null && now.pid === deps.selfPid) {
                  await rm(deps.path, { force: true })
                }
              },
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
          const text = await readText()
          if (text === 'missing') continue
          const existing = parseLock(text)
          if ((await holder(existing)) === 'live' && existing !== null) {
            return { ok: false as const, heldBy: existing.pid }
          }
          await removeStale(text)
        }
        throw new LockError('the lock could not be taken')
      } finally {
        await rm(temp, { force: true })
      }
    },

    async inspect() {
      const record = await read()
      if (record === 'missing' || record === null) return { held: false }
      // The holder asking about its own lock (the local API runs inside it) is live by definition; the
      // process table cannot say so, because a starter must see its own id as a leftover of an earlier life.
      if (owned && record.pid === deps.selfPid) return { held: true as const, pid: record.pid }
      return (await holder(record)) === 'live'
        ? { held: true as const, pid: record.pid }
        : { held: false }
    },
  }
}
