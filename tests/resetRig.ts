// A state folder, a machine and a seeded old history for the `prowlet reset` tests: real files, real SQLite databases and
// the real history port, with the service manager, the lock and the terminal faked.

import { copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach } from 'node:test'

import type { LockPort } from '../src/core/lockfile.js'
import type { HistoryPort, Ran } from '../src/core/ports.js'
import type { WatchStore } from '../src/core/watch-ports.js'
import { nodeHistory } from '../src/ports/history.js'
import { openWatchStateReadOnly, openWatchStore } from '../src/ports/watch-store.js'
import { PLIST, rig } from './setup-rig.js'
import type { Options } from './setup-rig.js'

export let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'prowlet-reset-'))
})
afterEach(async () => {
  await rm(folder, { recursive: true, force: true })
})

export const at = (name: string): string => join(folder, name)
export const names = async (path = folder): Promise<string[]> => (await readdir(path)).sort()

export const JOB = {
  repo: 'o/n',
  number: 1,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 'old review',
  author: 'a',
  via: 'user' as const,
  state: 'queued' as const,
  source: 'notification' as const,
}
export const CHECK = {
  repo: 'o/n',
  number: 1,
  seenUpdatedAt: null,
  verdict: 'accepted' as const,
  reason: null,
  baseline: false,
  checkedAt: 1,
  fingerprint: null,
  detail: null,
}

export type Seed = {
  paused?: { at: number }
  pausedFor?: 'usage-limit'
  approvalsOff?: boolean
  requestChangesOff?: boolean
  /** No queued review: the database starts empty, for a test that writes its own jobs. */
  plain?: boolean
  /** Keep a real write-ahead log: the files are as a crash leaves them, the newest rows only in `state.db-wal`. */
  wal?: boolean
  /** Writes into the old database before it is closed. */
  write?: (store: WatchStore) => void
}

/** An old state folder: a database with a queued review, (when asked) switches, its side files, a log, the settings, a clone, the window token. */
export async function seedFolder(seed: Seed = {}): Promise<void> {
  const old = await openWatchStore(at('state.db'))
  if (seed.plain !== true) old.saveCheck(CHECK, JOB)
  if (seed.paused !== undefined) {
    old.patchState({
      paused: true,
      pausedAt: seed.paused.at,
      ...(seed.pausedFor === undefined ? {} : { pausedFor: seed.pausedFor }),
    })
  }
  if (seed.approvalsOff === true) old.patchState({ approvalsOff: true })
  if (seed.requestChangesOff === true) old.patchState({ requestChangesOff: true })
  seed.write?.(old)
  if (seed.wal === true) {
    // copy the three live files while the database is open, then put them back after it closed (and checkpointed)
    for (const name of ['state.db', 'state.db-wal', 'state.db-shm']) {
      await copyFile(at(name), at(`${name}.snap`))
    }
  }
  old.close()
  if (seed.wal === true) {
    for (const name of ['state.db', 'state.db-wal', 'state.db-shm']) {
      await rename(at(`${name}.snap`), at(name))
    }
  }
  await writeFile(at('prowlet.log'), 'old log\n')
  await writeFile(at('config.toml'), '[github]\naccount = "x"\n')
  await writeFile(at('config.toml.bak'), 'older settings\n')
  await writeFile(at('window-token'), 'token')
  await mkdir(at('clones/o'), { recursive: true })
  await writeFile(at('clones/o/n.git'), 'clone')
}

export async function plistOf(): Promise<string> {
  const first = await rig()
  await first.prowlet('service', 'install')
  return first.files.files.get(PLIST)?.text ?? ''
}

/** A rig whose state folder is the temporary one, with the real history port, real databases and a lock that records its use. */
export async function machine(
  options: {
    rig?: Options
    answers?: string[]
    interactive?: boolean
    lockHeldBy?: number
    failRename?: number
    /** Every rename from this one on fails (the rollback fails too). */
    failRenameFrom?: number
    openFreshFails?: boolean
    passOnStart?: boolean
    /** Replaces the lock (the real file lock, for one). */
    lock?: LockPort
    /** Wraps the history port, to make a step fail. */
    history?: (real: HistoryPort) => HistoryPort
    /** Wraps what the fake process table answers, by the command line (without the program's folder). */
    answer?: (line: string) => Ran | undefined
  } = {},
) {
  const r = await rig({
    answers: options.answers ?? [],
    interactive: options.interactive ?? false,
    ...options.rig,
  })
  const events: string[] = []
  const paths = {
    folder,
    config: at('config.toml'),
    state: at('state.db'),
    lock: at('prowlet.lock'),
    clones: at('clones'),
    log: at('prowlet.log'),
  }
  let renames = 0
  let lastOpened: WatchStore | undefined
  const history = nodeHistory(paths, {
    rename: (from, to) => {
      renames++
      if (
        renames === options.failRename ||
        (options.failRenameFrom !== undefined && renames >= options.failRenameFrom)
      ) {
        return Promise.reject(Object.assign(new Error('refused'), { code: 'EACCES' }))
      }
      return rename(from, to)
    },
  })
  let opened = 0
  r.ports.app = {
    ...r.ports.app,
    paths,
    history: (options.history ?? ((h) => h))({
      ...history,
      moveAside: (stamp) => {
        events.push('move')
        return history.moveAside(stamp)
      },
    }),
    openStore: async () => {
      opened++
      if (options.openFreshFails === true && opened === 1) {
        throw Object.assign(new Error('disk'), { code: 'ENOSPC' })
      }
      const store = await openWatchStore(paths.state)
      const handle: WatchStore = {
        ...store,
        close: () => {
          if (lastOpened === handle) lastOpened = undefined
          store.close()
        },
      }
      lastOpened = handle
      return handle
    },
    openStateReadOnly: () => openWatchStateReadOnly(paths.state),
    lock: options.lock ?? {
      inspect: () =>
        Promise.resolve(
          options.lockHeldBy === undefined
            ? { held: false as const }
            : { held: true as const, pid: options.lockHeldBy },
        ),
      acquire: () => {
        if (options.lockHeldBy !== undefined) {
          events.push('lock busy')
          return Promise.resolve({ ok: false as const, heldBy: options.lockHeldBy })
        }
        events.push('lock')
        return Promise.resolve({
          ok: true as const,
          release: () => {
            events.push('unlock')
            return Promise.resolve()
          },
        })
      },
    },
  }
  const groups: { line: string; group: boolean }[] = []
  const run = r.ports.processes.run
  r.ports.processes = {
    run: (file, args, runOptions) => {
      const word = args[0] ?? ''
      if (/(launchctl|systemctl)$/.test(file))
        groups.push({
          line: `${file.split('/').pop()} ${args.join(' ')}`,
          group: runOptions?.group === true,
        })
      if (/^(bootout|bootstrap|stop|start)$/.test(word)) events.push(`${word}`)
      if (word === '--user' && /^(stop|start)$/.test(args[1] ?? '')) events.push(args[1] as string)
      const line = [file.split('/').pop(), ...args].join(' ')
      const answer = options.answer?.(line)
      if (answer !== undefined) {
        void run(file, args, runOptions)
        return Promise.resolve(answer)
      }
      return run(file, args, runOptions)
    },
  }
  const sleep = r.ports.sleeper.sleep
  r.ports.sleeper = {
    sleep: (ms, signal) => {
      if (options.passOnStart !== false) lastOpened?.patchState({ lastPassAt: r.clock.now() + ms })
      return sleep(ms, signal)
    },
  }
  return { ...r, events, paths, groups }
}

export async function freshState(): Promise<WatchStore> {
  return openWatchStore(at('state.db'))
}
