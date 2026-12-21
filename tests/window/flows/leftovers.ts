// What a flows run could leave on the machine, and the checks that it leaves nothing: a copy of Chrome's app in the
// user's temp area, and screenshot folders piling up run after run.
//
//   before start ──► list the copy folder ─┐
//   after Chrome ends ─► list it again ────┴─► new copies no process holds open ──► the run fails, naming each one
//   at start ──► screenshot runs past the newest KEEP_RUNS are removed (only `run-*` folders this harness made)

import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { nodeProcesses } from '../../../src/ports/process.js'

/** How many screenshot runs are kept, newest first; older run folders are removed when a run starts. */
export const KEEP_RUNS = 5

/** The names `mkdtemp(join(root, 'run-'))` makes: only these are ever removed from the screenshot folder. */
const RUN_NAME = /^run-[A-Za-z0-9]{6}$/

const COPY_PREFIX = 'code_sign_clone.'

export type CopyFolder = {
  /** The folder Chrome puts its app copies in, or null where Chrome makes none. */
  folder: string | null
  list(folder: string): Promise<string[]>
  /** How many processes hold a file under `path` open. */
  holders(path: string): Promise<number>
  /** Whether `path` is still there (a copy can go between the listing and the look). */
  exists(path: string): Promise<boolean>
}

/**
 * The copies that appeared since `before` and that no process holds open: the ones the run's own Chrome left. A copy
 * a running Chrome holds (the owner's own browser, started during the run) is not counted.
 */
export async function leftCopies(copies: CopyFolder, before: readonly string[]): Promise<string[]> {
  if (copies.folder === null) return []
  const left: string[] = []
  for (const name of await copies.list(copies.folder)) {
    if (!name.startsWith(COPY_PREFIX) || before.includes(name)) continue
    const path = join(copies.folder, name)
    // A copy that went away while it was looked at (the owner's own Chrome quit) was not left behind.
    if (!(await copies.exists(path))) continue
    const held = await copies.holders(path)
    if (held === 0 && (await copies.exists(path))) left.push(path)
  }
  return left
}

const listOrNone = async (folder: string): Promise<string[]> => {
  try {
    return await readdir(folder)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

const quiet = { env: { PATH: process.env['PATH'] }, timeoutMs: 30_000 }

/** Whether something is at `path`, without following a link. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** How many processes hold a file under `path` open, by `lsof`; an answer it cannot read throws. */
export async function nodeHolders(path: string): Promise<number> {
  // macOS's lsof exits 1 whenever some file under the folder is not open, even when it printed holders, so the
  // process ids it prints are the answer; any other exit, or a line that is not a process id, is no answer.
  const ran = await nodeProcesses.run('lsof', ['-t', '+D', path], { cwd: '/', ...quiet })
  const lines = ran.stdout.split('\n').filter((line) => line.trim() !== '')
  const answered = !ran.timedOut && (ran.exit.code === 0 || ran.exit.code === 1)
  if (!answered || lines.some((line) => !/^\d+$/.test(line.trim())))
    throw new Error(`could not tell whether a process holds ${path}`)
  return lines.length
}

/** Chrome's copy folder on macOS, found from the user's temp area; no folder elsewhere. */
export async function nodeCopyFolder(): Promise<CopyFolder> {
  const none: CopyFolder = {
    folder: null,
    list: listOrNone,
    holders: () => Promise.resolve(0),
    exists: () => Promise.resolve(false),
  }
  if (process.platform !== 'darwin') return none
  const temp = await nodeProcesses.run('getconf', ['DARWIN_USER_TEMP_DIR'], { cwd: '/', ...quiet })
  const userTemp = temp.stdout.trim()
  if (temp.exit.code !== 0 || userTemp === '')
    throw new Error('could not find the user temp folder')
  return {
    folder: join(userTemp, '..', 'X', 'com.google.Chrome.code_sign_clone'),
    list: listOrNone,
    holders: nodeHolders,
    exists: pathExists,
  }
}

/**
 * Removes the screenshot runs under `root` past the newest `keep`. Only folders named the way the harness names its
 * runs are touched; a link, a file or any other name is left alone, and one that goes away meanwhile is skipped.
 */
export async function pruneRuns(root: string, keep: number): Promise<string[]> {
  const runs: { path: string; at: number }[] = []
  for (const name of await listOrNone(root)) {
    if (!RUN_NAME.test(name)) continue
    const path = join(root, name)
    try {
      const facts = await lstat(path)
      if (facts.isDirectory()) runs.push({ path, at: facts.mtimeMs })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const old = runs.sort((a, b) => b.at - a.at).slice(keep)
  for (const run of old) await rm(run.path, { recursive: true, force: true })
  return old.map((run) => run.path)
}
