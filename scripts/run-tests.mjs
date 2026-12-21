// Runs the built test suite so that a run leaves nothing behind, and fails when one does. See scripts/README.md.

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const RUN_FOLDER = /^run-(\d+)-[0-9a-f]+$/
const GROUP_FILE = /^(run-\d+-[0-9a-f]+)\.pgid$/
const DEFAULT_GLOB = '.test-dist/tests/**/*.test.js'
const GRACE_MS = 2000
const STRAY_POLL_MS = 500
const DEFAULT_CONCURRENCY = '--test-concurrency=4'

/** The folder that holds every run folder: `<os temp>/prowlet-tests`. */
export function testsRoot(base = tmpdir()) {
  return join(base, 'prowlet-tests')
}

/** True when a process with this pid exists (a process we may not signal still exists). */
export function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

/** Makes a tree writable so it can be removed: a leftover read-only folder would otherwise stop `rm`. */
function makeWritable(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink()) return
  if (stat.isDirectory()) {
    chmodSync(path, 0o700)
    for (const name of readdirSync(path)) makeWritable(join(path, name))
  }
}

/** Removes a tree; on failure makes it writable and tries once more. Prints a line and returns false if it stays. */
export function removeTree(path, err = process.stderr) {
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {
    // fall through to the retry
  }
  try {
    makeWritable(path)
    rmSync(path, { recursive: true, force: true })
    return true
  } catch {
    err.write(`run-tests: could not remove ${path}\n`)
    return false
  }
}

/**
 * Makes sure `root` is a real folder owned by this user that nobody else can open (created so when missing), the same
 * rule the review workspaces' root follows. Returns a one-line reason when it is not, else undefined.
 */
export function checkRoot(root) {
  let stat = lstatSync(root, { throwIfNoEntry: false })
  if (stat === undefined) {
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 })
      stat = lstatSync(root)
    } catch (error) {
      return `${root} cannot be created (${error.code ?? error.message})`
    }
  }
  if (stat.isSymbolicLink()) return `${root} is a symbolic link`
  if (!stat.isDirectory()) return `${root} is not a folder`
  const uid = process.getuid?.()
  if (uid !== undefined && stat.uid !== uid) return `${root} belongs to another user`
  if ((stat.mode & 0o077) !== 0) return `${root} is open to other users (it must be mode 700)`
  return undefined
}

// Flags of `node --test` (Node 22 and 24) that take a value, which may be the next argument: that argument is the
// value, never a test file.
const VALUE_FLAGS = new Set([
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-timeout',
  '--test-shard',
  '--test-isolation',
  '--test-rerun-failures',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--test-global-setup',
  '--experimental-test-isolation',
  '--import',
  '--require',
  '-r',
  '--conditions',
  '-C',
  '--env-file',
  '--loader',
])

/**
 * Arguments for `node --test`: with none, every built test with the default concurrency. Flags alone are added to those
 * defaults; file paths (an argument with a `/` or ending in `.js`, that is not the value of a flag) replace only the
 * glob. A `--test-concurrency` flag replaces the default concurrency. A leading `--` (as `pnpm test -- ...` may pass)
 * is dropped.
 */
export function buildArgs(argv) {
  const given = argv[0] === '--' ? argv.slice(1) : argv
  let hasFiles = false
  for (let i = 0; i < given.length; i++) {
    const arg = given[i]
    if (VALUE_FLAGS.has(arg)) i++
    else if (!arg.startsWith('-') && (arg.includes('/') || arg.endsWith('.js'))) hasFiles = true
  }
  const hasConcurrency = given.some((a) => a.startsWith('--test-concurrency'))
  return [
    ...(hasConcurrency ? [] : [DEFAULT_CONCURRENCY]),
    ...(hasFiles ? [] : [DEFAULT_GLOB]),
    ...given,
  ]
}

const MAX_GROUP_FILE_BYTES = 16
const MAX_PID = 2 ** 31 - 1

/**
 * The process group id recorded in a `.pgid` file, or undefined when there is none or it is not a group id. Only a
 * regular file of a few bytes is read (a FIFO or a folder of that name is not), and only 1 < id <= 2^31 - 1 counts.
 */
function recordedGroup(file) {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > MAX_GROUP_FILE_BYTES) return undefined
    const pgid = Number(readFileSync(file, 'utf8').trim())
    return Number.isInteger(pgid) && pgid > 1 && pgid <= MAX_PID ? pgid : undefined
  } catch {
    return undefined
  }
}

/** Removes a `.pgid` file if that is what is at `path` (a regular file); anything odd is left, and never throws. */
function removeGroupFile(path) {
  try {
    if (lstatSync(path).isFile()) rmSync(path, { force: true })
  } catch {
    // not there, or not ours to remove
  }
}

/** True when some process is still in process group `pgid`; it never signals the group. */
export function isGroupRunning(pgid) {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

/**
 * Removes the run folders of earlier runs whose process is gone. Only a real folder named `run-<pid>-<hex>` directly
 * under `root` is touched: a link, any other name and a folder whose process still runs are left alone.
 * A run whose runner is gone but whose suite group (recorded beside the folder in `<folder>.pgid`) still has
 * processes is still running, and its folder is kept. A folder that cannot be removed is reported on `err` and skipped; the sweep never stops the run.
 * Returns the names removed.
 */
export function removeStaleRuns(
  root,
  running = isRunning,
  err = process.stderr,
  remove = removeTree,
  groupRunning = isGroupRunning,
) {
  const removed = []
  let names
  try {
    names = readdirSync(root)
  } catch {
    return removed
  }
  for (const name of names) {
    const orphan = GROUP_FILE.exec(name)
    if (orphan && !names.includes(orphan[1])) removeGroupFile(join(root, name))
    const match = RUN_FOLDER.exec(name)
    if (!match) continue
    const path = join(root, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat || !stat.isDirectory()) continue
    if (running(Number(match[1]))) continue
    const pgid = recordedGroup(`${path}.pgid`)
    if (pgid !== undefined && groupRunning(pgid)) continue
    if (remove(path, err)) {
      removed.push(name)
      removeGroupFile(`${path}.pgid`)
    }
  }
  return removed
}

/** The pids that are in process group `pgid`, read from `ps`, which macOS and Linux both have. */
export function groupMembers(pgid) {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
  if (ps.status !== 0) throw new Error(`ps failed (exit ${ps.status})`)
  const pids = []
  for (const line of ps.stdout.split('\n')) {
    const [pid, group] = line.trim().split(/\s+/).map(Number)
    if (group === pgid && pid !== process.pid) pids.push(pid)
  }
  return pids
}

/** Everything directly inside the run folder, as full paths. */
export function leftovers(runFolder) {
  try {
    return readdirSync(runFolder).map((name) => join(runFolder, name))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

/** The pids in the group, waiting up to `waitMs` for a process that is still exiting to be gone. */
async function strays(pgid, waitMs = STRAY_POLL_MS) {
  let members = groupMembers(pgid)
  for (let waited = 0; members.length > 0 && waited < waitMs; waited += 50) {
    await sleep(50)
    members = groupMembers(pgid)
  }
  return members
}

/** Ends every process in the group: SIGTERM, then SIGKILL after the grace. */
async function endGroup(pgid) {
  const signal = (name) => {
    try {
      process.kill(-pgid, name)
    } catch {
      // the group is already gone
    }
  }
  signal('SIGTERM')
  for (let waited = 0; waited < GRACE_MS && groupMembers(pgid).length > 0; waited += 50)
    await sleep(50)
  signal('SIGKILL')
}

/**
 * Runs `node --test` on `args` in a process group of its own with TMPDIR pointing at a fresh run folder, then checks
 * that nothing is left in the folder and no process in the group. Resolves to the exit code.
 */
export async function runTests(args, { base = tmpdir(), err = process.stderr } = {}) {
  const root = testsRoot(base)
  const problem = checkRoot(root)
  if (problem !== undefined) {
    err.write(`run-tests: ${problem}; refusing to run\n`)
    return 2
  }
  try {
    removeStaleRuns(root, isRunning, err)
  } catch (error) {
    err.write(`run-tests: could not clear earlier runs: ${error.message}\n`)
  }
  const runFolder = join(root, `run-${process.pid}-${randomBytes(4).toString('hex')}`)
  mkdirSync(runFolder, { mode: 0o700 })

  // A runner started from inside another test run must not hand its parent's reporter channel to the suite.
  const env = { ...process.env, TMPDIR: runFolder, NODE_DISABLE_COMPILE_CACHE: '1' }
  delete env.NODE_TEST_CONTEXT
  const child = spawn(process.execPath, ['--test', ...args], {
    detached: true,
    stdio: 'inherit',
    env,
  })
  const pgid = child.pid
  const groupFile = `${runFolder}.pgid`
  try {
    writeFileSync(groupFile, String(pgid), { mode: 0o600 })
  } catch {
    // without it a later start-up sweep judges this folder by this runner's pid alone
  }
  let signalled = 0
  const forward = (name) => () => {
    signalled = constants.signals[name]
    try {
      process.kill(-pgid, name)
    } catch {
      // already gone
    }
  }
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((name) => [name, forward(name)])
  for (const [name, handler] of handlers) process.on(name, handler)

  const suite = await new Promise((resolve) => {
    child.on('error', (error) => resolve({ code: 1, error }))
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  for (const [name, handler] of handlers) process.off(name, handler)

  let failed = false
  if (suite.error) {
    err.write(`run-tests: could not start node: ${suite.error.message}\n`)
    failed = true
  }
  let stray = []
  try {
    stray = await strays(pgid)
  } catch (error) {
    err.write(
      `run-tests: could not list the suite's processes (${error.message}); they were not checked\n`,
    )
    failed = true
  }
  if (stray.length > 0) {
    err.write(
      `run-tests: the suite left ${stray.length} process(es) running: ${stray.join(', ')}; ending them\n`,
    )
    await endGroup(pgid)
    failed = true
  }
  const left = leftovers(runFolder)
  if (left.length > 0 && signalled === 0) {
    err.write(`run-tests: the suite left ${left.length} item(s) in its temp folder:\n`)
    for (const path of left) err.write(`  ${path}\n`)
    failed = true
  }
  removeTree(runFolder, err)
  removeGroupFile(groupFile)

  if (signalled !== 0) return 128 + signalled
  if (suite.signal) return 128 + constants.signals[suite.signal]
  if (suite.code !== 0) return suite.code ?? 1
  return failed ? 1 : 0
}

// Compared by real path, so a run through a link to this file still runs.
const isMain = (() => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()
if (isMain) process.exitCode = await runTests(buildArgs(process.argv.slice(2)))
