// Runs the built test suite so that a run leaves nothing behind, and fails when one does. See scripts/README.md.

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const RUN_FOLDER = /^run-(\d+)-[0-9a-f]+$/
const DEFAULT_GLOB = '.test-dist/tests/**/*.test.js'
const GRACE_MS = 2000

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

/**
 * Removes the run folders of earlier runs whose process is gone. Only a real folder named `run-<pid>-<hex>` directly
 * under `root` is touched: a link, any other name and a folder whose process still runs are left alone.
 * Returns the names removed.
 */
export function removeStaleRuns(root, running = isRunning) {
  const removed = []
  let names
  try {
    names = readdirSync(root)
  } catch {
    return removed
  }
  for (const name of names) {
    const match = RUN_FOLDER.exec(name)
    if (!match) continue
    const path = join(root, name)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat || !stat.isDirectory()) continue
    if (running(Number(match[1]))) continue
    rmSync(path, { recursive: true, force: true })
    removed.push(name)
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
  return readdirSync(runFolder).map((name) => join(runFolder, name))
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
  mkdirSync(root, { recursive: true, mode: 0o700 })
  removeStaleRuns(root)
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
  let signalled = false
  const forward = (name) => () => {
    signalled = true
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
  const stray = groupMembers(pgid)
  if (stray.length > 0) {
    err.write(
      `run-tests: the suite left ${stray.length} process(es) running: ${stray.join(', ')}; ending them\n`,
    )
    await endGroup(pgid)
    failed = true
  }
  const left = leftovers(runFolder)
  if (left.length > 0 && !signalled) {
    err.write(`run-tests: the suite left ${left.length} item(s) in its temp folder:\n`)
    for (const path of left) err.write(`  ${path}\n`)
    failed = true
  }
  rmSync(runFolder, { recursive: true, force: true })

  if (signalled) return suite.code ?? 130
  if (suite.code !== 0) return suite.code ?? 1
  return failed ? 1 : 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args =
    process.argv.length > 2 ? process.argv.slice(2) : ['--test-concurrency=4', DEFAULT_GLOB]
  process.exitCode = await runTests(args)
}
