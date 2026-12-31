import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { formatLock } from '../../src/core/lockfile.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { fileLock } from '../../src/ports/lockfile.js'
import { nodeProcesses } from '../../src/ports/process.js'

let dir: string
let path: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-lock-'))
  path = join(dir, 'state', 'prowlet.lock')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const SELF = 500
const STARTED = 'Tue Nov 25 10:00:00 2026'
const ran = (code: number, stdout: string): Ran => ({
  exit: { code, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

/** A process table with the given rows: pid -> `lstart comm`; a pid not in it is no process (exit 1). */
function table(rows: Record<number, string>): ProcessPort {
  return {
    run: (_file, args) => {
      const pid = Number(args[1])
      const row = rows[pid]
      return Promise.resolve(row === undefined ? ran(1, '') : ran(0, `${row}\n`))
    },
  }
}

const lockAt = (processes: ProcessPort, selfPid = SELF) => fileLock({ path, processes, selfPid })

describe('the single-instance lock', () => {
  it('is taken, records this process and when it started, is private, and is released', async () => {
    const lock = lockAt(table({ [SELF]: `${STARTED} /usr/local/bin/node` }))
    const got = await lock.acquire()
    assert.ok(got.ok)
    assert.equal(await readFile(path, 'utf8'), formatLock({ pid: SELF, started: STARTED }))
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.deepEqual(await lock.inspect(), { held: true, pid: SELF }) // the holder asking about its own lock
    await got.release()
    await assert.rejects(stat(path), { code: 'ENOENT' })
    assert.deepEqual(await readdir(join(dir, 'state')), [])
  })

  async function leave(content: string): Promise<void> {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(dir, 'state'), { recursive: true })
    await writeFile(path, content)
  }

  it('is refused while a live PRowlet holds it, and says which process', async () => {
    const other = 'Tue Nov 25 09:00:00 2026'
    await leave(formatLock({ pid: 4123, started: other }))
    const lock = lockAt(table({ [SELF]: `${STARTED} node`, 4123: `${other} /usr/local/bin/node` }))
    assert.deepEqual(await lock.acquire(), { ok: false, heldBy: 4123 })
    assert.deepEqual(await lock.inspect(), { held: true, pid: 4123 })
    assert.deepEqual(await readdir(join(dir, 'state')), ['prowlet.lock'])
  })

  it('treats a MainThread holder (Node 24 on Linux) like node: refused with the recorded start, replaced otherwise', async () => {
    const other = 'Tue Nov 25 09:00:00 2026'
    await leave(formatLock({ pid: 4123, started: other }))
    const live = lockAt(table({ [SELF]: `${STARTED} MainThread`, 4123: `${other} MainThread` }))
    assert.deepEqual(await live.acquire(), { ok: false, heldBy: 4123 })
    const reused = lockAt(table({ [SELF]: `${STARTED} MainThread`, 4123: `${STARTED} MainThread` }))
    const got = await reused.acquire()
    assert.ok(got.ok)
    assert.equal(await readFile(path, 'utf8'), formatLock({ pid: SELF, started: STARTED }))
    await got.release()
  })

  it('takes over a lock whose process is gone', async () => {
    await leave(formatLock({ pid: 4123, started: STARTED }))
    const lock = lockAt(table({ [SELF]: `${STARTED} node` }))
    assert.deepEqual(await lock.inspect(), { held: false })
    const got = await lock.acquire()
    assert.ok(got.ok)
    assert.match(await readFile(path, 'utf8'), /^500\n/)
  })

  it('finds its own id in a lock it did not write stale (an earlier run with a reused id), and takes over', async () => {
    await leave(formatLock({ pid: SELF, started: 'Mon Nov 24 08:00:00 2026' }))
    const lock = lockAt(table({ [SELF]: `${STARTED} node` }))
    assert.deepEqual(await lock.inspect(), { held: false })
    const got = await lock.acquire()
    assert.ok(got.ok)
    assert.equal(await readFile(path, 'utf8'), formatLock({ pid: SELF, started: STARTED }))
    assert.deepEqual(await lock.inspect(), { held: true, pid: SELF })
    await got.release()
    assert.deepEqual(await lock.inspect(), { held: false })
  })

  it('stops counting itself as the holder once it has released the lock', async () => {
    const lock = lockAt(table({ [SELF]: `${STARTED} node` }))
    const got = await lock.acquire()
    assert.ok(got.ok)
    await got.release()
    await leave(formatLock({ pid: SELF, started: STARTED }))
    assert.deepEqual(await lock.inspect(), { held: false })
  })

  it('takes over a lock whose process id now belongs to another program', async () => {
    await leave(formatLock({ pid: 4123, started: STARTED }))
    const processes = table({ [SELF]: `${STARTED} node`, 4123: `${STARTED} /usr/bin/vim` })
    assert.ok((await lockAt(processes).acquire()).ok)
  })

  it('takes over a lock whose process id was reused later by another node', async () => {
    await leave(formatLock({ pid: 4123, started: STARTED }))
    const processes = table({
      [SELF]: `${STARTED} node`,
      4123: 'Wed Nov 26 08:00:00 2026 /usr/local/bin/node',
    })
    assert.ok((await lockAt(processes).acquire()).ok)
  })

  it('takes over a file that is not a lock', async () => {
    await leave('garbage')
    assert.ok((await lockAt(table({ [SELF]: `${STARTED} node` })).acquire()).ok)
  })

  it('lets exactly one of two simultaneous starters win', async () => {
    const processes = table({ [SELF]: `${STARTED} node`, 501: `${STARTED} node` })
    const [a, b] = await Promise.all([
      lockAt(processes, SELF).acquire(),
      lockAt(processes, 501).acquire(),
    ])
    assert.equal([a, b].filter((r) => r.ok).length, 1)
    assert.equal(
      (await readdir(join(dir, 'state'))).filter((n) => n.endsWith('.tmp')).length,
      0,
      'no temporary file is left',
    )
  })

  it('two processes finding the same stale lock: the slow one does not remove the fast one’s fresh lock', async () => {
    await leave(formatLock({ pid: 999999, started: STARTED }))
    // The order is made by events, not by delays: the slow one has judged the lock stale and is asking about its process
    // while the fast one replaces it, from start to end.
    let nowAsking = (): void => undefined
    const asking = new Promise<void>((resolve) => (nowAsking = resolve))
    let nowReplaced = (): void => undefined
    const replaced = new Promise<void>((resolve) => (nowReplaced = resolve))
    const tableOf = (askedAboutStale: () => Promise<void>): ProcessPort => ({
      run: async (_file, args) => {
        const pid = Number(args[1])
        if (pid !== 999999) return ran(0, `${STARTED} node\n`)
        await askedAboutStale()
        return ran(1, '')
      },
    })
    const slow = lockAt(
      tableOf(() => {
        nowAsking()
        return replaced
      }),
      SELF,
    ).acquire()
    await asking
    const b = await lockAt(
      tableOf(() => Promise.resolve()),
      501,
    ).acquire()
    nowReplaced()
    const a = await slow
    assert.equal([a, b].filter((r) => r.ok).length, 1)
    assert.deepEqual(b, { ok: true, release: (b as { release: unknown }).release })
    assert.deepEqual(a, { ok: false, heldBy: 501 })
    assert.match(await readFile(path, 'utf8'), /^501\n/)
    assert.deepEqual(await readdir(join(dir, 'state')), ['prowlet.lock'])
  })

  it('fails with the file system’s own code when the state folder cannot be made, for the command to word', async () => {
    await writeFile(join(dir, 'state'), 'a file where the folder should be')
    await assert.rejects(lockAt(table({ [SELF]: `${STARTED} node` })).acquire(), (error) =>
      ['EEXIST', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''),
    )
  })

  it('release leaves a lock that names another process alone', async () => {
    const lock = lockAt(table({ [SELF]: `${STARTED} node` }))
    const got = await lock.acquire()
    assert.ok(got.ok)
    await writeFile(path, formatLock({ pid: 999, started: '' }))
    await got.release()
    assert.match(await readFile(path, 'utf8'), /^999\n/)
  })

  it('works against this machine’s real ps: this very process counts as a live PRowlet', async () => {
    const processes: ProcessPort = nodeProcesses
    const lock = fileLock({ path, processes, selfPid: process.pid })
    const got = await lock.acquire()
    assert.ok(got.ok)
    const text = await readFile(path, 'utf8')
    assert.match(
      text,
      new RegExp(
        `^${process.pid}\\n[A-Z][a-z]{2} [A-Z][a-z]{2} \\d{1,2} \\d\\d:\\d\\d:\\d\\d \\d{4}\\n$`,
      ),
    )
    // A second process (pretend: another id) sees it held only if the recorded id is not its own.
    const other = fileLock({ path, processes, selfPid: process.pid + 1 })
    const answered = await nodeProcesses.run(
      'ps',
      ['-p', String(process.pid), '-o', 'lstart=,comm='],
      {
        cwd: dir,
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        timeoutMs: 5000,
      },
    )
    assert.deepEqual(
      await other.inspect(),
      { held: true, pid: process.pid },
      `ps answered for this process (lstart then comm): ${JSON.stringify(answered.stdout.trim())}; the lock holds ${JSON.stringify(text)}`,
    )
    await got.release()
  })

  it('falls back to the process id alone when ps cannot be run', async () => {
    const noPs: ProcessPort = { run: () => Promise.reject(new Error('no ps')) }
    await leave(formatLock({ pid: process.pid, started: STARTED }))
    const lock = fileLock({ path, processes: noPs, selfPid: process.pid + 1 })
    assert.deepEqual(await lock.acquire(), { ok: false, heldBy: process.pid })
    await leave(formatLock({ pid: 2147483000, started: STARTED }))
    assert.ok((await lock.acquire()).ok)
  })
})
