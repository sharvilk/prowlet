// The files side of the workspace sanitizer: make a folder under PRowlet's own temp root, fill it
// from a commit with git, list it without following links, apply a sanitize plan, and remove it.

import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  statfs,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import {
  checkoutCommands,
  checkoutPathsCommand,
  checkoutRefusal,
  commitPresentCommand,
  DEFAULT_CHECKOUT_LIMITS,
  lostToOneName,
  missingFromDisk,
  treeSizesCommand,
  hasOverlongName,
  gitEnv,
  initCommand,
  lsFilesCommand,
  lsTreeCommand,
  readTreeDryRunCommand,
  objectsDirCommand,
  pathsInIndex,
} from '../core/checkout.js'
import type { CheckoutLimits, GitCommand, Found } from '../core/checkout.js'
import { errorCodeOf, fail } from '../core/engineTypes.js'
import { leavesFolder } from '../core/pathEnv.js'
import type { ProcessPort } from '../core/ports.js'
import type { FileFacts, WorkspacePort } from '../core/runner.js'
import { INSTRUCTION_NAMES } from '../core/sanitize.js'
import { rejectTempRoot } from '../core/tempRoot.js'
import type { SanitizeAction, TreeEntry } from '../core/sanitize.js'
import { folderBytes } from './cloneStore.js'
import { LOOKUP_GIT_ARGS } from '../core/lookupServer.js'
import type { LookupGit } from '../core/lookupServer.js'
import { FACTS_FILE } from '../core/lookupFacts.js'
import type { StoredFacts } from '../core/lookupFacts.js'

/** The folder under the temp location that holds every run's workspace. */
export const WORKSPACE_FOLDER = 'prowlet-workspaces'
const RUN_PREFIX = 'run-'
const CHECK_PREFIX = 'check-'
const TREE_NAME = 'tree'
const SCRATCH_NAME = 'scratch'
const GIT_TIMEOUT_MS = 120_000
/** How much of a file is searched for a NUL byte: git's own limit for deciding a file is binary. */
export const NUL_SCAN_BYTES = 8000
/** The most of a tree's path list kept: far more than a real repository has, so a cut list is a failure. */
const TREE_LIST_CAP = 64 * 1024 * 1024

function inside(root: string, path: string): string {
  const full = resolve(root, path)
  const rel = relative(root, full)
  if (rel === '' || leavesFolder(rel) || isAbsolute(rel))
    throw new Error(`path leaves the tree: ${path}`)
  return full
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

/** Opens each written path, by the name the commit gives it, without following a link at its end. */
async function foundAt(root: string, paths: readonly string[]): Promise<Found[]> {
  const found: Found[] = []
  for (const path of paths) {
    const full = join(root, path)
    try {
      const info = await lstat(full, { bigint: true })
      found.push({
        id: `${info.dev}:${info.ino}`,
        filledFolder: info.isDirectory() && (await readdir(full)).length > 0,
      })
    } catch {
      found.push(null)
    }
  }
  return found
}

async function walk(root: string, folder: string, out: TreeEntry[]): Promise<void> {
  for (const item of await readdir(join(root, folder), { withFileTypes: true })) {
    const path = folder === '' ? item.name : `${folder}/${item.name}`
    if (item.isSymbolicLink()) {
      out.push({ path, kind: 'symlink', target: await readlink(join(root, path)) })
    } else if (item.isDirectory()) {
      out.push({ path, kind: 'dir' })
      await walk(root, path, out)
    } else {
      out.push({ path, kind: 'file' })
    }
  }
}

/**
 * A fresh empty folder for one clear check, under the same private temporary root the review
 * workspaces use (a root that fails the same ownership and permission checks is refused). `remove`
 * deletes it and never throws. Returns null when the root cannot be used.
 */
export async function makeCheckFolder(
  tempParent: string = tmpdir(),
): Promise<{ dir: string; remove(): Promise<void> } | null> {
  const base = join(tempParent, WORKSPACE_FOLDER)
  try {
    await mkdir(base, { recursive: true, mode: 0o700 })
    const info = await lstat(base)
    const problem = rejectTempRoot(
      {
        isDirectory: info.isDirectory(),
        isSymbolicLink: info.isSymbolicLink(),
        uid: info.uid,
        mode: info.mode,
      },
      process.getuid?.(),
    )
    if (problem !== undefined) return null
    const dir = await mkdtemp(join(base, CHECK_PREFIX))
    return { dir, remove: () => rm(dir, { recursive: true, force: true }).catch(() => undefined) }
  } catch {
    return null
  }
}

/** The name of the small file made, and removed, to see that files can still be created in the run folder. */
export const PROBE_FILE = 'space-probe'

async function canCreateFile(folder: string): Promise<boolean> {
  const file = join(folder, PROBE_FILE)
  try {
    await (await open(file, 'wx')).close()
    await unlink(file)
    return true
  } catch {
    return false
  }
}

/** The errors a file system answers a name it cannot store with. */
const NAME_REFUSED = new Set(['EILSEQ', 'EINVAL', 'ENAMETOOLONG'])

/** Whether the volume of `runDir` refuses a part of one of the paths: each part that is not plain ASCII is tried there. */
async function volumeRefuses(paths: readonly string[], runDir: string): Promise<boolean> {
  const probe = join(runDir, 'name-probe')
  await mkdir(probe, { recursive: true })
  const parts = new Set(paths.flatMap((path) => path.split('/')))
  for (const part of parts) {
    if (Buffer.byteLength(part) === part.length) continue
    const file = join(probe, part)
    try {
      await (await open(file, 'w')).close()
      await unlink(file)
    } catch (error) {
      if (NAME_REFUSED.has(errorCodeOf(error))) return true
    }
  }
  return false
}

/**
 * After `read-tree` or `checkout-index` failed on a commit that is in the clone: true only when
 * the names in its tree are what git cannot write; anything else (a full disk, an I/O error,
 * missing objects, a cut listing) is false and goes to the breaker. `checkout-index` is judged by
 * the index `read-tree` made (a component of 256 bytes or more, the checkout folder's real path
 * plus the file's path of 1024 bytes or more, or a name the volume refuses when it is tried there); `read-tree` by two reads that write no index: the
 * commit's tree can still be listed (objects are there) and `read-tree -n` fails too (git refused
 * the names), and a small file can still be created in the run folder (the dry run needs its lock).
 * The listings keep the raw output, with no trimming, and the 64 MiB list cap.
 */
async function namesRefused(
  step: string,
  commit: string,
  scratch: string,
  tree: string,
  env: Record<string, string>,
  processes: ProcessPort,
  signal: AbortSignal | undefined,
  /** For a narrowed write: the paths it wrote, the only ones whose names can be at fault. */
  wrote?: readonly string[],
): Promise<boolean> {
  const read = async (command: GitCommand) => {
    const ran = await processes.run('git', command.args, {
      cwd: scratch,
      env: command.env,
      timeoutMs: GIT_TIMEOUT_MS,
      group: true,
      outputCap: TREE_LIST_CAP,
      ...(signal === undefined ? {} : { signal }),
    })
    const finished = !ran.aborted && !ran.timedOut && !ran.truncated && ran.exit.code !== null
    return { finished, ok: finished && ran.exit.code === 0, stdout: ran.stdout }
  }
  if (step === 'read-tree') {
    if (!(await read(lsTreeCommand(commit, env))).ok) return false
    const dry = await read(readTreeDryRunCommand(commit, env))
    // The dry run writes no index but makes and removes its lock file, so when no file can be made
    // here the machine is at fault, not the names.
    return dry.finished && !dry.ok && (await canCreateFile(dirname(scratch)))
  }
  if (step !== 'checkout-index') return false
  const listed = await read(lsFilesCommand(env))
  if (!listed.ok) return false
  const indexed = listed.stdout.split('\0')
  const written = wrote === undefined ? null : new Set(wrote)
  const named = written === null ? indexed : indexed.filter((path) => written.has(path))
  return hasOverlongName(named, tree, process.platform) || volumeRefuses(named, dirname(scratch))
}

export function nodeWorkspace(
  processes: ProcessPort,
  env: Readonly<Record<string, string | undefined>>,
  tempParent: string = tmpdir(),
  limits: CheckoutLimits = DEFAULT_CHECKOUT_LIMITS,
): WorkspacePort {
  const base = join(tempParent, WORKSPACE_FOLDER)
  return {
    async checkout(repoDir, commit, signal, options) {
      let runDir: string | undefined
      try {
        await mkdir(base, { recursive: true, mode: 0o700 })
        const info = await lstat(base)
        const problem = rejectTempRoot(
          {
            isDirectory: info.isDirectory(),
            isSymbolicLink: info.isSymbolicLink(),
            uid: info.uid,
            mode: info.mode,
          },
          process.getuid?.(),
        )
        if (problem !== undefined) return fail('checkout-failed', problem)
        runDir = await mkdtemp(join(base, RUN_PREFIX))
        const tree = join(runDir, TREE_NAME)
        const scratch = join(runDir, SCRATCH_NAME)
        await mkdir(tree, { mode: 0o700 })
        const home = runDir
        const index = join(runDir, 'index')
        const gitDir = join(scratch, '.git')

        const git = async (command: GitCommand, cwd: string) => {
          const ran = await processes.run('git', command.args, {
            cwd,
            env: command.env,
            timeoutMs: GIT_TIMEOUT_MS,
            group: true,
            ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
            ...(signal === undefined ? {} : { signal }),
          })
          if (ran.aborted || ran.exit.code !== 0 || ran.timedOut || ran.truncated) {
            if (ran.aborted) return fail('aborted', 'the review was cancelled')
            const why = ran.timedOut
              ? 'ran out of time'
              : ran.truncated
                ? 'printed more than the cap'
                : ran.exit.code === null
                  ? 'was ended by a signal'
                  : `exited with code ${ran.exit.code}`
            const detail = `git ${command.name} ${why}`
            return {
              ...fail('checkout-failed', detail),
              plainExit: ran.exit.code !== null && !ran.timedOut && !ran.truncated,
            }
          }
          return { ok: true as const, value: ran.stdout.trim() }
        }
        const abandon = async () => {
          if (runDir !== undefined) await rm(runDir, { recursive: true, force: true })
        }

        const asked = await git(
          objectsDirCommand(repoDir, gitEnv(env, { indexFile: index, home })),
          runDir,
        )
        if (!asked.ok) {
          await abandon()
          return asked
        }
        if (asked.value === '') {
          await abandon()
          return fail('checkout-failed', 'git did not say where the objects are')
        }
        const objectsDir = resolve(repoDir, asked.value)
        const privateEnv = gitEnv(env, { indexFile: index, home, gitDir, objectsDir })
        await mkdir(scratch, { mode: 0o700 })
        const made = await git(
          initCommand(scratch, gitEnv(env, { indexFile: index, home })),
          runDir,
        )
        if (!made.ok) {
          await abandon()
          return made
        }
        const present = await git(commitPresentCommand(commit, privateEnv), scratch)
        if (!present.ok) {
          await abandon()
          return present
        }
        /** A git listing, whole: a cut one is not an answer. */
        const listing = async (command: GitCommand) => {
          const ran = await processes.run('git', command.args, {
            cwd: scratch,
            env: command.env,
            timeoutMs: GIT_TIMEOUT_MS,
            group: true,
            outputCap: TREE_LIST_CAP,
            ...(signal === undefined ? {} : { signal }),
          })
          if (ran.aborted) return fail('aborted', 'the review was cancelled')
          // a size listing past the cap names more files than any limit allows
          if (ran.truncated && command.name === 'ls-tree') {
            return fail('files-too-large', 'git ls-tree listed too much')
          }
          if (ran.timedOut || ran.truncated || ran.exit.code !== 0) {
            return fail('checkout-failed', `git ${command.name} did not finish`)
          }
          return { ok: true as const, value: ran.stdout }
        }
        let wrote: string[] | undefined
        for (const planned of checkoutCommands(commit, tree, privateEnv)) {
          let command = planned
          if (planned.name === 'checkout-index') {
            if (options?.only !== undefined) {
              const listed = await listing(lsFilesCommand(privateEnv))
              if (!listed.ok) {
                await abandon()
                return listed
              }
              wrote = pathsInIndex(options.only, listed.value)
              command = checkoutPathsCommand(tree, wrote, privateEnv)
            }
            // nothing is written before every file's size and name is known
            const sizes = await listing(treeSizesCommand(commit, privateEnv))
            if (!sizes.ok) {
              await abandon()
              return sizes
            }
            const { bavail, bsize } = await statfs(runDir)
            const refused = checkoutRefusal(
              sizes.value,
              limits,
              bavail * bsize,
              wrote === undefined ? undefined : new Set(wrote),
            )
            if (refused !== null) {
              await abandon()
              return fail(refused, 'the files were not checked out')
            }
            // Nothing to write: the tree is left empty.
            if (wrote?.length === 0) continue
          }
          const done = await git(command, scratch)
          if (!done.ok) {
            // Git saying no is the pull request's fault only when its names are the reason; a
            // full disk, an I/O error or missing objects behind the commit are not, and go to the
            // breaker as an ordinary failure.
            // The file system measures the path with every link resolved (TMPDIR often reaches the
            // folder through one), so the rule is applied to the folder's real path.
            const measured = await realpath(tree).catch(() => tree)
            const ownNames =
              'plainExit' in done && done.plainExit
                ? await namesRefused(
                    command.name,
                    commit,
                    scratch,
                    measured,
                    privateEnv,
                    processes,
                    signal,
                    wrote,
                  )
                : false
            await abandon()
            return ownNames
              ? fail('unreadable-tree', done.failure.detail)
              : { ok: false as const, failure: done.failure }
          }
        }
        const listed = wrote === undefined ? await listing(lsFilesCommand(privateEnv)) : null
        if (listed !== null && !listed.ok) {
          await abandon()
          return listed
        }
        const written = wrote ?? (listed?.value ?? '').split('\0').filter((path) => path !== '')
        const entries: TreeEntry[] = []
        await walk(tree, '', entries)
        const onDisk = entries.map((entry) => entry.path)
        if (missingFromDisk(written, onDisk) && lostToOneName(await foundAt(tree, written))) {
          await abandon()
          return fail('unreadable-tree', 'two names of the commit are one on this volume')
        }
        // The folder's real path, once: claude prints and checks paths by it, and TMPDIR may reach the folder
        // through a link.
        const real = await realpath(tree)
        return { ok: true, value: real === tree ? { root: tree } : { root: tree, realRoot: real } }
      } catch (error) {
        if (runDir !== undefined)
          await rm(runDir, { recursive: true, force: true }).catch(() => undefined)
        return fail('checkout-failed', `the checkout failed (${errorCodeOf(error)})`)
      }
    },

    async list(root) {
      const out: TreeEntry[] = []
      await walk(root, '', out)
      return out
    },

    async treePaths(root) {
      const runDir = dirname(root)
      if (
        basename(root) !== TREE_NAME ||
        dirname(runDir) !== base ||
        !basename(runDir).startsWith(RUN_PREFIX)
      ) {
        throw new Error('not a folder this workspace made')
      }
      const scratch = join(runDir, SCRATCH_NAME)
      const privateEnv = gitEnv(env, {
        indexFile: join(runDir, 'index'),
        home: runDir,
        gitDir: join(scratch, '.git'),
      })
      const ran = await processes.run('git', lsFilesCommand(privateEnv).args, {
        cwd: scratch,
        env: privateEnv,
        timeoutMs: GIT_TIMEOUT_MS,
        group: true,
        outputCap: TREE_LIST_CAP,
      })
      if (ran.aborted || ran.timedOut || ran.truncated || ran.exit.code !== 0)
        throw new Error('git ls-files did not finish')
      return ran.stdout.split('\0').filter((path) => path !== '')
    },

    async kernelHits(root) {
      const folders = [
        '',
        ...(await this.list(root)).filter((e) => e.kind === 'dir').map((e) => e.path),
      ]
      const hits: string[] = []
      for (const folder of folders) {
        for (const name of INSTRUCTION_NAMES) {
          const path = folder === '' ? name : `${folder}/${name}`
          if (await exists(join(root, path))) hits.push(path)
        }
      }
      return hits
    },

    async fileFacts(root, path): Promise<FileFacts> {
      const full = inside(root, path)
      let info
      try {
        info = await lstat(full)
      } catch (error) {
        if (errorCodeOf(error) === 'ENOENT')
          return { regular: false, executable: false, hasNul: false }
        throw error
      }
      if (!info.isFile()) return { regular: false, executable: false, hasNul: false }
      const handle = await open(full, 'r')
      try {
        const buffer = Buffer.alloc(NUL_SCAN_BYTES)
        const { bytesRead } = await handle.read(buffer, 0, NUL_SCAN_BYTES, 0)
        return {
          regular: true,
          executable: (info.mode & 0o111) !== 0,
          hasNul: buffer.subarray(0, bytesRead).includes(0),
        }
      } finally {
        await handle.close()
      }
    },

    async readText(root, path, maxBytes): Promise<string | null> {
      try {
        const full = inside(root, path)
        if (!(await lstat(full)).isFile()) return null
        const handle = await open(full, 'r')
        try {
          const buffer = Buffer.alloc(maxBytes + 1)
          const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0)
          return bytesRead > maxBytes ? null : buffer.subarray(0, bytesRead).toString('utf8')
        } finally {
          await handle.close()
        }
      } catch {
        return null
      }
    },

    async apply(root, actions: readonly SanitizeAction[]) {
      for (const action of actions) {
        if (action.type === 'remove') {
          const target = inside(root, action.path)
          if (!(await lstat(target)).isSymbolicLink()) throw new Error(`not a link: ${action.path}`)
          await unlink(target)
        } else {
          const from = inside(root, action.from)
          const to = inside(root, action.to)
          if (await exists(to)) throw new Error(`rename target exists: ${action.to}`)
          await rename(from, to)
        }
      }
    },

    async shareWithLookups(root, repoDir, facts) {
      const runDir = dirname(root)
      if (
        basename(root) !== TREE_NAME ||
        dirname(runDir) !== base ||
        !basename(runDir).startsWith(RUN_PREFIX)
      ) {
        throw new Error('not a folder this workspace made')
      }
      const command = objectsDirCommand(
        repoDir,
        gitEnv(env, { indexFile: join(runDir, 'index'), home: runDir }),
      )
      const ran = await processes.run('git', command.args, {
        cwd: runDir,
        env: command.env,
        timeoutMs: GIT_TIMEOUT_MS,
        group: true,
      })
      const objects = ran.stdout.trim()
      if (ran.timedOut || ran.truncated || ran.exit.code !== 0 || objects === '') {
        throw new Error('git did not say where the objects are')
      }
      const stored: StoredFacts = { ...facts, objectsDir: resolve(repoDir, objects) }
      await writeFile(join(runDir, FACTS_FILE), JSON.stringify(stored), { mode: 0o600, flag: 'wx' })
      return runDir
    },

    async dispose(root) {
      const runDir = dirname(root)
      if (
        basename(root) !== TREE_NAME ||
        dirname(runDir) !== base ||
        !basename(runDir).startsWith(RUN_PREFIX)
      ) {
        throw new Error('refusing to remove a folder this workspace did not make')
      }
      await rm(runDir, { recursive: true, force: true })
    },
  }
}

/**
 * git for a lookup, in the private repository of the checkout in `runDir`: no configuration, hook or attribute of
 * the reviewed repository or of its clone is in it. A command that fails, runs out of time or prints past the cap
 * answers null. It is not started in a group of its own, so it stays in the pass's group and ends with it.
 */
export function lookupGit(
  processes: ProcessPort,
  env: Readonly<Record<string, string | undefined>>,
  runDir: string,
  objectsDir: string,
  timeoutMs: number,
  signal?: AbortSignal,
): (args: readonly string[], cap: number) => ReturnType<LookupGit> {
  const scratch = join(runDir, SCRATCH_NAME)
  const privateEnv = {
    ...gitEnv(env, {
      indexFile: join(runDir, 'index'),
      home: runDir,
      gitDir: join(scratch, '.git'),
      objectsDir,
    }),
    GIT_NO_LAZY_FETCH: '1',
  }
  return async (args, cap) => {
    if (signal?.aborted === true) return null
    try {
      const ran = await processes.run('git', [...LOOKUP_GIT_ARGS, ...args], {
        cwd: scratch,
        env: privateEnv,
        timeoutMs,
        outputCap: cap,
        endAtCap: true,
        graceMs: 1000,
        ...(signal === undefined ? {} : { signal }),
      })
      return ran.timedOut || ran.truncated || ran.aborted || ran.exit.code !== 0 ? null : ran.stdout
    } catch {
      return null
    }
  }
}

/** The workspace folder under the temp location, or null when it is not one this module may touch (missing, a link, not the owner's, open to others). */
async function safeBase(tempParent: string): Promise<string | null> {
  const base = join(tempParent, WORKSPACE_FOLDER)
  try {
    const info = await lstat(base)
    const problem = rejectTempRoot(
      {
        isDirectory: info.isDirectory(),
        isSymbolicLink: info.isSymbolicLink(),
        uid: info.uid,
        mode: info.mode,
      },
      process.getuid?.(),
    )
    return problem === undefined ? base : null
  } catch {
    return null
  }
}

/** True for a name PRowlet gives its run and check folders. */
function isOwnName(name: string): boolean {
  return name.startsWith(RUN_PREFIX) || name.startsWith(CHECK_PREFIX)
}

/**
 * The `run-*` or `check-*` folder a pass's working folder belongs to: the folder itself for a check folder, the one that
 * holds it for a checkout's `tree`. Null for any other path, so only a folder this module makes can be named.
 */
export function workspaceFolderOf(folder: string, tempParent: string = tmpdir()): string | null {
  const base = join(tempParent, WORKSPACE_FOLDER)
  const candidate = basename(folder) === TREE_NAME ? dirname(folder) : folder
  return dirname(candidate) === base && isOwnName(basename(candidate)) ? candidate : null
}

/** One folder is only removed when it is a real folder, not a link, and the owner's. */
async function removeIfOurs(path: string): Promise<'removed' | 'absent' | 'refused'> {
  let info
  try {
    info = await lstat(path)
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT' ? 'absent' : 'refused'
  }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.()) {
    return 'refused'
  }
  await rm(path, { recursive: true, force: true })
  return 'removed'
}

/** Removes the run or check folder a pass's working folder belongs to (see `workspaceFolderOf`). Rejects when it could not be removed. */
export async function removePassFolder(
  folder: string,
  tempParent: string = tmpdir(),
): Promise<'removed' | 'absent' | 'refused'> {
  const target = workspaceFolderOf(folder, tempParent)
  if (target === null || (await safeBase(tempParent)) === null) return 'refused'
  return removeIfOurs(target)
}

/**
 * Removes the `run-*` and `check-*` folders no pass owns (`owned` holds the folders still named by a note) that were last
 * changed more than `olderThanMs` before `now`. They are only ever made by PRowlet; the workspace folder must be a real,
 * private folder of the owner's and each folder a real folder of the owner's, or it is left. Returns how many were
 * removed and a sentence for each that could not be.
 */
export async function removeOldWorkspaceFolders(
  owned: ReadonlySet<string>,
  olderThanMs: number,
  now: number,
  tempParent: string = tmpdir(),
  /** At most this many are removed, the oldest first; the rest wait for the next call. */
  limit: number = Number.POSITIVE_INFINITY,
): Promise<{ removed: number; problems: string[] }> {
  const base = await safeBase(tempParent)
  if (base === null) return { removed: 0, problems: [] }
  let names: string[]
  try {
    names = (await readdir(base, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isOwnName(entry.name))
      .map((entry) => entry.name)
  } catch {
    return { removed: 0, problems: ['the workspace folder could not be read'] }
  }
  let removed = 0
  const problems: string[] = []
  const old: { path: string; changedAt: number }[] = []
  for (const name of names) {
    const path = join(base, name)
    if (owned.has(path)) continue
    try {
      const info = await lstat(path)
      if (now - info.mtimeMs > olderThanMs) old.push({ path, changedAt: info.mtimeMs })
    } catch (error) {
      problems.push(`a leftover workspace folder could not be removed (${errorCodeOf(error)})`)
    }
  }
  old.sort((a, b) => a.changedAt - b.changedAt)
  for (const { path } of old.slice(0, limit)) {
    try {
      if ((await removeIfOurs(path)) === 'removed') removed++
    } catch (error) {
      problems.push(`a leftover workspace folder could not be removed (${errorCodeOf(error)})`)
    }
  }
  return { removed, problems }
}

/** The `run-*` and `check-*` folders left under the temp location's workspace folder: how many and how much disk they use; null when unreadable. */
export async function workspaceLeftovers(
  tempParent: string = tmpdir(),
): Promise<{ count: number; bytes: number } | null> {
  const base = join(tempParent, WORKSPACE_FOLDER)
  let names: string[]
  try {
    names = (await readdir(base, { withFileTypes: true }))
      .filter(
        (entry) =>
          entry.isDirectory() &&
          (entry.name.startsWith(RUN_PREFIX) || entry.name.startsWith(CHECK_PREFIX)),
      )
      .map((entry) => entry.name)
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { count: 0, bytes: 0 } : null
  }
  try {
    let bytes = 0
    for (const name of names) bytes += await folderBytes(join(base, name))
    return { count: names.length, bytes }
  } catch {
    return null
  }
}
