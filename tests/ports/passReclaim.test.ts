// A service that is killed leaves its `claude` running and its folder behind; the next start ends the one and removes the other.

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'

import { DEFAULT_TIMEOUTS } from '../../src/core/giveUp.js'
import {
  groupMembers,
  judgePass,
  longestPassMs,
  reclaimSentence,
} from '../../src/core/passRecovery.js'
import type { PassNote, ProcessRow } from '../../src/core/passRecovery.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { nodePassLedger } from '../../src/ports/passLedger.js'
import { parseTableLine, reclaimKilledPasses } from '../../src/ports/passReclaim.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { WORKSPACE_FOLDER, workspaceLeftovers } from '../../src/ports/workspace.js'

const T = Date.parse('2026-12-21T10:00:00')
const OWN = 900
const SERVICE = 500

const note = (over: Partial<PassNote> = {}): PassNote => ({
  version: 1,
  pgid: 700,
  startedAt: T,
  servicePid: SERVICE,
  jobId: 7,
  folder: '/x/prowlet-workspaces/run-a/tree',
  ...over,
})
const row = (pid: number, pgid: number, startedAt = T): ProcessRow => ({ pid, pgid, startedAt })

describe('judging a note against the process table', () => {
  it('leaves everything alone while the service that wrote it runs', () => {
    const rows = [row(SERVICE, 1, T - 60_000), row(700, 700)]
    assert.deepEqual(judgePass(note(), rows, OWN), { kind: 'service-alive' })
  })

  it('leaves this very process alone', () => {
    assert.deepEqual(judgePass(note({ servicePid: OWN }), [], OWN), { kind: 'service-alive' })
  })

  it('does not take a program that reused the service number for the service', () => {
    const rows = [row(SERVICE, 1, T + 60_000), row(700, 700)]
    assert.deepEqual(judgePass(note(), rows, OWN), { kind: 'end-group' })
  })

  it('ends a group whose leader started with the pass', () => {
    const rows = [row(700, 700, T - 2_000), row(701, 700, T - 1_000)]
    assert.deepEqual(judgePass(note(), rows, OWN), { kind: 'end-group' })
  })

  it('ends a group whose leader is gone but whose grandchildren run', () => {
    assert.deepEqual(judgePass(note(), [row(701, 700)], OWN), { kind: 'end-group' })
  })

  it('only clears a note whose group has no process left', () => {
    assert.deepEqual(judgePass(note(), [row(1, 1)], OWN), { kind: 'gone' })
  })

  it('never signals a group whose leader is another program that got the number later', () => {
    assert.deepEqual(judgePass(note(), [row(700, 700, T + 3_600_000)], OWN), { kind: 'reused' })
    assert.deepEqual(judgePass(note(), [row(700, 700, T - 3_600_000)], OWN), { kind: 'reused' })
  })

  it('refuses group 0, group 1, a fraction and this process', () => {
    for (const pgid of [0, 1, -5, 2.5, Number.NaN]) {
      assert.deepEqual(judgePass(note({ pgid }), [row(1, 1), row(0, 0)], OWN), { kind: 'refused' })
    }
    assert.deepEqual(judgePass(note(), [row(OWN, 700)], OWN), { kind: 'refused' })
  })

  it('names a group for what it holds', () => {
    assert.equal(groupMembers([row(1, 5), row(2, 6), row(3, 5)], 5).length, 2)
  })

  it('says what a start did, or nothing when it found nothing', () => {
    const none = { ended: 0, cleared: 0, foldersRemoved: 0, kept: 0, problems: [] }
    assert.equal(reclaimSentence(none), null)
    assert.equal(
      reclaimSentence({ ...none, ended: 1, foldersRemoved: 2, problems: ['one thing failed'] }),
      'ended 1 review process a service that was killed left running; removed 2 leftover workspace folders; one thing failed',
    )
  })

  it('takes the longest of the pass timeouts', () => {
    assert.equal(longestPassMs(DEFAULT_TIMEOUTS), 20 * 60_000)
  })

  it('reads a line of the process table', () => {
    const parsed = parseTableLine('  123   120 Mon Dec  7 09:05:03 2026')
    assert.equal(parsed?.pid, 123)
    assert.equal(parsed?.pgid, 120)
    assert.equal(parsed?.startedAt, new Date('Dec 7, 2026 09:05:03').getTime())
    assert.equal(parseTableLine('garbage'), null)
  })
})

function psLine(r: ProcessRow): string {
  const d = new Date(r.startedAt)
  const [dow, mon, day, year] = d.toDateString().split(' ')
  const time = d.toTimeString().slice(0, 8)
  return `${r.pid} ${r.pgid} ${dow} ${mon} ${day} ${time} ${year}`
}

const okRan = (stdout: string): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

const parents: string[] = []
afterEach(async () => {
  for (const p of parents.splice(0)) await rm(p, { recursive: true, force: true })
})

async function scratch(): Promise<{ parent: string; base: string; passes: string }> {
  const parent = await mkdtemp(join(tmpdir(), 'prowlet-reclaim-'))
  parents.push(parent)
  const base = join(parent, WORKSPACE_FOLDER)
  await mkdir(base, { mode: 0o700 })
  await chmod(base, 0o700)
  return { parent, base, passes: join(parent, 'passes') }
}

/** A run folder with a tree in it, as a checkout makes it. */
async function runFolder(base: string, name: string, ageMs = 0): Promise<string> {
  const dir = join(base, name)
  await mkdir(join(dir, 'tree'), { recursive: true })
  if (ageMs > 0) {
    const when = new Date(Date.now() - ageMs)
    await utimes(dir, when, when)
  }
  return dir
}

type Rig = {
  signals: string[]
  rows: ProcessRow[]
  /** When set, the rows of this group disappear at that signal. */
  dies: { pgid: number; at: NodeJS.Signals } | null
  broken: boolean
}

function fakeMachine(rig: Rig) {
  const processes: ProcessPort = {
    run: () =>
      Promise.resolve(
        rig.broken
          ? { ...okRan(''), exit: { code: 1, signal: null } }
          : okRan([...rig.rows, row(1, 1, T - 86_400_000)].map(psLine).join('\n')),
      ),
  }
  const signalGroup = (pgid: number, signal: NodeJS.Signals): void => {
    rig.signals.push(`${signal} ${pgid}`)
    if (rig.dies !== null && rig.dies.pgid === pgid && rig.dies.at === signal) {
      rig.rows = rig.rows.filter((r) => r.pgid !== pgid)
    }
  }
  return { processes, signalGroup, sleep: () => Promise.resolve() }
}

function deps(
  s: { parent: string; passes: string },
  rig: Rig,
  now = Date.now(),
): Parameters<typeof reclaimKilledPasses>[0] {
  return {
    passesDir: s.passes,
    now: () => now,
    ownPid: OWN,
    timeouts: DEFAULT_TIMEOUTS,
    tempParent: s.parent,
    graceMs: 1000,
    ...fakeMachine(rig),
  }
}

function writeNote(s: { passes: string }, n: PassNote): void {
  const ledger = nodePassLedger({ dir: s.passes, now: () => n.startedAt, servicePid: n.servicePid })
  ledger.begin({ pgid: n.pgid, folder: n.folder, jobId: n.jobId })
}

const rigOf = (rows: ProcessRow[], over: Partial<Rig> = {}): Rig => ({
  signals: [],
  rows,
  dies: null,
  broken: false,
  ...over,
})

describe('what a start does with the notes a killed service left', () => {
  it('ends a group that still runs (SIGTERM first), removes its folder and strikes the note out', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a')
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([row(700, 700, now - 1000), row(701, 700, now)], {
      dies: { pgid: 700, at: 'SIGTERM' },
    })
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.deepEqual(rig.signals, ['SIGTERM 700'])
    assert.equal(report.ended, 1)
    assert.equal(report.foldersRemoved, 1)
    assert.equal(existsSync(dir), false)
    assert.deepEqual(await readdir(s.passes), [])
  })

  it('kills a group that ignores SIGTERM', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a')
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([row(700, 700, now)], { dies: { pgid: 700, at: 'SIGKILL' } })
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.deepEqual(rig.signals, ['SIGTERM 700', 'SIGKILL 700'])
    assert.equal(report.ended, 1)
    assert.equal(existsSync(dir), false)
  })

  it('keeps the note and says so when a group will not end', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a', 60 * 60_000)
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([row(700, 700, now)])
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.equal(report.ended, 0)
    assert.equal(report.kept, 1)
    assert.match(report.problems.join(' '), /would not end/)
    assert.equal(existsSync(dir), true, 'the folder of a group still running is kept')
    assert.equal((await readdir(s.passes)).length, 1)
  })

  it('only clears a note whose group is gone, signals nothing and removes its folder', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a')
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([row(1, 1)])
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.deepEqual(rig.signals, [])
    assert.equal(report.cleared, 1)
    assert.equal(report.ended, 0)
    assert.equal(existsSync(dir), false)
    assert.deepEqual(await readdir(s.passes), [])
  })

  it('never signals a group whose number another program reused', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a')
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([row(700, 700, now + 3_600_000)])
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.deepEqual(rig.signals, [])
    assert.equal(report.cleared, 1)
    assert.deepEqual(await readdir(s.passes), [])
  })

  it('touches nothing while the service that wrote the note runs', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a', 60 * 60_000)
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([row(SERVICE, 1, now - 10_000), row(700, 700, now)])
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.deepEqual(rig.signals, [])
    assert.equal(report.kept, 1)
    assert.equal(existsSync(dir), true)
    assert.equal((await readdir(s.passes)).length, 1)
  })

  it('ends nothing and keeps the notes when the process table cannot be read', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a', 60 * 60_000)
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([], { broken: true })
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.deepEqual(rig.signals, [])
    assert.equal(report.kept, 1)
    assert.match(report.problems.join(' '), /process table could not be read/)
    assert.equal(existsSync(dir), true)
  })

  it('removes an old folder no note owns and keeps a fresh one, and one a kept note owns', async () => {
    const s = await scratch()
    const old = await runFolder(s.base, 'run-old', 60 * 60_000)
    const oldCheck = await runFolder(s.base, 'check-old', 60 * 60_000)
    const fresh = await runFolder(s.base, 'run-fresh', 60_000)
    const owned = await runFolder(s.base, 'run-owned', 60 * 60_000)
    const stranger = await runFolder(s.base, 'other-folder', 60 * 60_000)
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(owned, 'tree') }))
    const rig = rigOf([row(SERVICE, 1, now - 10_000)])
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.equal(report.foldersRemoved, 2)
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(oldCheck), false)
    assert.equal(existsSync(fresh), true)
    assert.equal(existsSync(owned), true)
    assert.equal(existsSync(stranger), true)
  })

  it('leaves a link in the workspace folder alone', async () => {
    const s = await scratch()
    const target = await mkdtemp(join(tmpdir(), 'prowlet-target-'))
    parents.push(target)
    await writeFile(join(target, 'precious'), 'x')
    await symlink(target, join(s.base, 'run-link'))
    await reclaimKilledPasses(deps(s, rigOf([])))
    assert.equal(existsSync(join(target, 'precious')), true)
  })

  it('removes nothing when the workspace folder is open to other users', async () => {
    const s = await scratch()
    const old = await runFolder(s.base, 'run-old', 60 * 60_000)
    await chmod(s.base, 0o777)
    const report = await reclaimKilledPasses(deps(s, rigOf([])))
    assert.equal(report.foldersRemoved, 0)
    assert.equal(existsSync(old), true)
    await chmod(s.base, 0o700)
  })

  it('drops a note it cannot read without signalling anything', async () => {
    const s = await scratch()
    await mkdir(s.passes, { recursive: true })
    await writeFile(join(s.passes, '1-2-3.json'), '{not json')
    const rig = rigOf([row(2, 2)])
    const report = await reclaimKilledPasses(deps(s, rig))
    assert.deepEqual(rig.signals, [])
    assert.equal(report.cleared, 1)
    assert.deepEqual(await readdir(s.passes), [])
  })

  it('does not name a folder outside the workspace folder, even when a note does', async () => {
    const s = await scratch()
    const outside = await mkdtemp(join(tmpdir(), 'prowlet-outside-'))
    parents.push(outside)
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(outside, 'tree') }))
    await reclaimKilledPasses(deps(s, rigOf([row(1, 1)]), now))
    assert.equal(existsSync(outside), true)
  })

  it('the doctor still counts the folders that are left', async () => {
    const s = await scratch()
    await runFolder(s.base, 'run-fresh', 1000)
    await reclaimKilledPasses(deps(s, rigOf([])))
    assert.equal((await workspaceLeftovers(s.parent))?.count, 1)
  })
})

const SERVICE_SOURCE = (urls: { process: string; ledger: string }) => `
import { join } from 'node:path'
import { nodeProcesses } from '${urls.process}'
import { nodePassLedger } from '${urls.ledger}'
const [passesDir, runDir, fakeClaude, ready] = process.argv.slice(2)
const ledger = nodePassLedger({ dir: passesDir, now: Date.now, servicePid: process.pid })
nodeProcesses.run(process.execPath, [fakeClaude, ready], {
  cwd: runDir, env: {}, timeoutMs: 120000, group: true,
  onStart: ({ pid }) => { ledger.begin({ pgid: pid, folder: join(runDir, 'tree'), jobId: 7 }) },
})
setInterval(() => {}, 1000)
`

// The fake `claude`: leads its group, starts a grandchild in it and runs until it is ended.
const FAKE_CLAUDE = `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(process.argv[2], process.pid + ' ' + child.pid)
setInterval(() => {}, 1000)
`

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('a service killed with SIGKILL in the middle of a pass', () => {
  it('leaves its claude running and its folder behind, and the next start ends the one and removes the other', async () => {
    const s = await scratch()
    const runDir = await runFolder(s.base, 'run-killed')
    const claude = join(s.parent, 'claude.cjs')
    const service = join(s.parent, 'service.mjs')
    const ready = join(s.parent, 'ready')
    await writeFile(claude, FAKE_CLAUDE)
    await writeFile(
      service,
      SERVICE_SOURCE({
        process: new URL('../../src/ports/process.js', import.meta.url).href,
        ledger: new URL('../../src/ports/passLedger.js', import.meta.url).href,
      }),
    )
    let servicePid = 0
    const serviceRun = nodeProcesses.run(
      process.execPath,
      [service, s.passes, runDir, claude, ready],
      {
        cwd: s.parent,
        env: {},
        timeoutMs: 120_000,
        onStart: ({ pid }) => {
          servicePid = pid
        },
      },
    )
    let claudePid = 0
    let grandchild = 0
    try {
      for (let i = 0; i < 100 && !existsSync(ready); i++) await wait(100)
      assert.ok(existsSync(ready), 'the fake claude did not start')
      await wait(200)
      ;[claudePid, grandchild] = readFileSync(ready, 'utf8').split(' ').map(Number) as [
        number,
        number,
      ]

      process.kill(servicePid, 'SIGKILL')
      assert.equal((await serviceRun).exit.signal, 'SIGKILL')
      await wait(500)

      // The leak: nothing signalled the pass's group, so it runs on beside a service that is gone.
      assert.equal(alive(claudePid), true, 'the pass was expected to outlive its killed service')
      assert.equal(alive(grandchild), true)
      assert.equal(existsSync(runDir), true)
      assert.equal((await readdir(s.passes)).length, 1)

      const report = await reclaimKilledPasses({
        passesDir: s.passes,
        processes: nodeProcesses,
        now: Date.now,
        ownPid: process.pid,
        timeouts: DEFAULT_TIMEOUTS,
        tempParent: s.parent,
        graceMs: 2000,
      })

      assert.deepEqual(report, { ended: 1, cleared: 0, foldersRemoved: 1, kept: 0, problems: [] })
      assert.equal(alive(claudePid), false, 'the old pass still runs after the start')
      assert.equal(alive(grandchild), false)
      assert.equal(existsSync(runDir), false)
      assert.deepEqual(await readdir(s.passes), [])
    } finally {
      for (const pid of [claudePid, grandchild]) {
        if (pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL')
      }
      if (servicePid > 1 && alive(servicePid)) process.kill(servicePid, 'SIGKILL')
    }
  })
})

describe('the notes on disk', () => {
  it('writes one private file per run in flight and removes it at the end', async () => {
    const s = await scratch()
    const ledger = nodePassLedger({ dir: s.passes, now: () => T, servicePid: SERVICE })
    const end = ledger.begin({ pgid: 700, folder: '/w/prowlet-workspaces/run-a/tree', jobId: null })
    const files = await readdir(s.passes)
    assert.deepEqual(files, [`${T}-700-${SERVICE}.json`])
    assert.equal((await stat(join(s.passes, files[0] as string))).mode & 0o777, 0o600)
    assert.deepEqual(ledger.list()[0]?.note, {
      version: 1,
      pgid: 700,
      startedAt: T,
      servicePid: SERVICE,
      jobId: null,
      folder: '/w/prowlet-workspaces/run-a/tree',
    })
    end()
    end()
    assert.deepEqual(await readdir(s.passes), [])
  })

  it('never throws when the folder cannot be written', async () => {
    const s = await scratch()
    await writeFile(s.passes, 'a file where the folder should be')
    const ledger = nodePassLedger({ dir: s.passes, now: () => T, servicePid: SERVICE })
    assert.doesNotThrow(() => ledger.begin({ pgid: 700, folder: '/x', jobId: null })())
  })

  it('the process port names the program just after it starts, and not when it cannot', async () => {
    const seen: number[] = []
    const ran = await nodeProcesses.run(process.execPath, ['-e', ''], {
      cwd: tmpdir(),
      env: {},
      timeoutMs: 10_000,
      group: true,
      onStart: ({ pid }) => seen.push(pid),
    })
    assert.equal(ran.exit.code, 0)
    assert.equal(seen.length, 1)
    assert.ok((seen[0] as number) > 1)
    await assert.rejects(
      nodeProcesses.run('/definitely/not/here', [], {
        cwd: tmpdir(),
        env: {},
        timeoutMs: 1000,
        onStart: ({ pid }) => seen.push(pid),
      }),
    )
    assert.equal(seen.length, 1)
  })
})
