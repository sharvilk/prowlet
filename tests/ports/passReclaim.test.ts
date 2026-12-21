// A service that is killed leaves its `claude` running and its folder behind; the next start ends the one and removes the other.

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import {
  chmod,
  lstat,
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
import type { JudgeFacts, PassNote, ProcessRow } from '../../src/core/passRecovery.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { nodePassLedger } from '../../src/ports/passLedger.js'
import {
  parseTableLine,
  realPidAnswers,
  reclaimKilledPasses,
  signalGroup,
} from '../../src/ports/passReclaim.js'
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
const facts = (over: Partial<JudgeFacts> = {}): JudgeFacts => ({
  ownPid: OWN,
  maxRunMs: 20 * 60_000,
  servicePidAnswers: false,
  ...over,
})
const row = (pid: number, pgid: number, startedAt = T): ProcessRow => ({ pid, pgid, startedAt })

describe('judging a note against the process table', () => {
  it('leaves everything alone while the service that wrote it runs', () => {
    const rows = [row(SERVICE, 1, T - 60_000), row(700, 700)]
    assert.deepEqual(judgePass(note(), rows, facts()), { kind: 'service-alive' })
  })

  it('leaves this very process alone', () => {
    assert.deepEqual(judgePass(note({ servicePid: OWN }), [], facts()), { kind: 'service-alive' })
  })

  it('does not take a program that reused the service number for the service', () => {
    const rows = [row(SERVICE, 1, T + 60_000), row(700, 700)]
    assert.deepEqual(judgePass(note(), rows, facts()), { kind: 'end-group' })
  })

  it('ends a group whose leader started with the pass', () => {
    const rows = [row(700, 700, T - 2_000), row(701, 700, T - 1_000)]
    assert.deepEqual(judgePass(note(), rows, facts()), { kind: 'end-group' })
  })

  it('ends a group whose leader is gone but whose grandchildren run', () => {
    assert.deepEqual(judgePass(note(), [row(701, 700)], facts()), { kind: 'end-group' })
  })

  it('only clears a note whose group has no process left', () => {
    assert.deepEqual(judgePass(note(), [row(1, 1)], facts()), { kind: 'gone' })
  })

  it('never signals a group whose leader is another program that got the number later', () => {
    assert.deepEqual(judgePass(note(), [row(700, 700, T + 3_600_000)], facts()), { kind: 'reused' })
    assert.deepEqual(judgePass(note(), [row(700, 700, T - 3_600_000)], facts()), { kind: 'reused' })
  })

  it('refuses group 0, group 1, a fraction and this process', () => {
    for (const pgid of [0, 1, -5, 2.5, Number.NaN]) {
      assert.deepEqual(judgePass(note({ pgid }), [row(1, 1), row(0, 0)], facts()), {
        kind: 'refused',
      })
    }
    assert.deepEqual(judgePass(note(), [row(OWN, 700)], facts()), { kind: 'refused' })
  })

  it('names a group for what it holds', () => {
    assert.equal(groupMembers([row(1, 5), row(2, 6), row(3, 5)], 5).length, 2)
  })

  it('says what a start did, or nothing when it found nothing', () => {
    const none = { ended: 0, cleared: 0, foldersRemoved: 0, kept: 0, heldJobs: [], problems: [] }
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
  /** The milliseconds the start spent waiting. */
  slept: number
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
  const sleep = (ms: number): Promise<void> => {
    rig.slept += ms
    return Promise.resolve()
  }
  return { processes, signalGroup, sleep }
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
    // Never the real probe: a made-up service id could belong to a live process on the machine running the tests.
    pidAnswers: () => false,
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
  slept: 0,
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
    const dir = await runFolder(s.base, 'run-a', 7 * 3_600_000)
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
    const dir = await runFolder(s.base, 'run-a', 7 * 3_600_000)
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
    const dir = await runFolder(s.base, 'run-a', 7 * 3_600_000)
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
    const old = await runFolder(s.base, 'run-old', 7 * 3_600_000)
    const oldCheck = await runFolder(s.base, 'check-old', 7 * 3_600_000)
    const fresh = await runFolder(s.base, 'run-fresh', 60_000)
    const midReview = await runFolder(s.base, 'run-mid', 2 * 3_600_000)
    const owned = await runFolder(s.base, 'run-owned', 7 * 3_600_000)
    const stranger = await runFolder(s.base, 'other-folder', 7 * 3_600_000)
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(owned, 'tree') }))
    const rig = rigOf([row(SERVICE, 1, now - 10_000)])
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.equal(report.foldersRemoved, 2)
    assert.equal(existsSync(old), false)
    assert.equal(existsSync(oldCheck), false)
    assert.equal(existsSync(fresh), true)
    assert.equal(
      existsSync(midReview),
      true,
      'younger than a whole review: another PRowlet may own it',
    )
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
    const old = await runFolder(s.base, 'run-old', 7 * 3_600_000)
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

// The fake `claude`: leads its group, starts a grandchild in it and ends itself after a minute if nothing ended it.
const FAKE_CLAUDE = `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
writeFileSync(process.argv[2], process.pid + ' ' + child.pid)
setTimeout(() => process.exit(0), 60000)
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

      assert.deepEqual(report, {
        ended: 1,
        cleared: 0,
        foldersRemoved: 1,
        kept: 0,
        heldJobs: [],
        problems: [],
      })
      assert.equal(alive(claudePid), false, 'the old pass still runs after the start')
      assert.equal(alive(grandchild), false)
      assert.equal(existsSync(runDir), false)
      assert.deepEqual(await readdir(s.passes), [])
    } finally {
      // Whatever happened above, everything this test started goes: the group the fake service's note names (the group
      // of the fake claude, which this test started), the pids read from the ready file, and the fake service itself.
      const groups = new Set<number>()
      if (claudePid > 1) groups.add(claudePid)
      for (const stored of nodePassLedger({ dir: s.passes, now: Date.now, servicePid: 0 }).list()) {
        if (stored.note !== null && stored.note.pgid > 1) groups.add(stored.note.pgid)
      }
      if (existsSync(ready)) {
        const [first] = readFileSync(ready, 'utf8').split(' ').map(Number)
        if (first !== undefined && first > 1) groups.add(first)
      }
      for (const pgid of groups) {
        try {
          process.kill(-pgid, 'SIGKILL')
        } catch {
          // already gone
        }
      }
      if (grandchild > 1 && alive(grandchild)) process.kill(grandchild, 'SIGKILL')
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

describe('a group whose leader is gone', () => {
  const DAY_MS = 86_400_000
  it('is ended when every member started while the pass could have had descendants', () => {
    const rows = [row(701, 700, T + 30_000), row(702, 700, T + 5 * 60_000)]
    assert.deepEqual(judgePass(note(), rows, facts()), { kind: 'end-group' })
  })

  it('is never signalled when a member started days after the note: the number was reused', () => {
    assert.deepEqual(judgePass(note(), [row(701, 700, T + 3 * DAY_MS)], facts()), {
      kind: 'reused',
    })
  })

  it('is never signalled when a member predates the note', () => {
    assert.deepEqual(judgePass(note(), [row(701, 700, T - 60_000)], facts()), { kind: 'reused' })
  })

  it('is never signalled when only one member is out of the window', () => {
    const rows = [row(701, 700, T + 30_000), row(702, 700, T + 3 * DAY_MS)]
    assert.deepEqual(judgePass(note(), rows, facts()), { kind: 'reused' })
  })

  it('goes by the longest pass time it is given', () => {
    const rows = [row(701, 700, T + 40 * 60_000)]
    assert.deepEqual(judgePass(note(), rows, facts({ maxRunMs: 20 * 60_000 })), { kind: 'reused' })
    assert.deepEqual(judgePass(note(), rows, facts({ maxRunMs: 60 * 60_000 })), {
      kind: 'end-group',
    })
  })

  it('is not signalled by a start (stale note, member started days later)', async () => {
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a')
    writeNote(s, note({ startedAt: T, folder: join(dir, 'tree') }))
    const rig = rigOf([row(701, 700, T + 3 * 86_400_000)])
    const report = await reclaimKilledPasses(deps(s, rig, T + 3 * 86_400_000))
    assert.deepEqual(rig.signals, [])
    assert.equal(report.cleared, 1)
    assert.equal(report.ended, 0)
  })
})

describe('a service whose table row could not be read', () => {
  it('is still the service when its id answers a probe, so nothing is ended', async () => {
    assert.deepEqual(judgePass(note(), [row(700, 700)], facts({ servicePidAnswers: true })), {
      kind: 'service-alive',
    })
    const s = await scratch()
    const dir = await runFolder(s.base, 'run-a')
    const now = Date.now()
    writeNote(s, note({ startedAt: now, folder: join(dir, 'tree') }))
    const rig = rigOf([row(700, 700, now)])
    const report = await reclaimKilledPasses({ ...deps(s, rig, now), pidAnswers: () => true })
    assert.deepEqual(rig.signals, [])
    assert.equal(report.kept, 1)
  })
})

describe('a job whose run may still be going is not put back', () => {
  it('lists the job of each kept note: a group that would not end, an unreadable table, a live service', async () => {
    const stuck = await scratch()
    const stuckDir = await runFolder(stuck.base, 'run-a')
    const now = Date.now()
    writeNote(stuck, note({ startedAt: now, jobId: 7, folder: join(stuckDir, 'tree') }))
    const first = await reclaimKilledPasses(deps(stuck, rigOf([row(700, 700, now)]), now))
    assert.deepEqual(first.heldJobs, [7])

    const blind = await scratch()
    const blindDir = await runFolder(blind.base, 'run-a')
    writeNote(blind, note({ startedAt: now, jobId: 8, folder: join(blindDir, 'tree') }))
    const second = await reclaimKilledPasses(deps(blind, rigOf([], { broken: true }), now))
    assert.deepEqual(second.heldJobs, [8])

    const live = await scratch()
    const liveDir = await runFolder(live.base, 'run-a')
    writeNote(live, note({ startedAt: now, jobId: 9, folder: join(liveDir, 'tree') }))
    const third = await reclaimKilledPasses(
      deps(live, rigOf([row(SERVICE, 1, now - 10_000), row(700, 700, now)]), now),
    )
    assert.deepEqual(third.heldJobs, [9])
  })

  it('lists no job for a note that was ended, cleared, or belongs to no job', async () => {
    const s = await scratch()
    const now = Date.now()
    const a = await runFolder(s.base, 'run-a')
    const b = await runFolder(s.base, 'run-b')
    writeNote(s, note({ startedAt: now, pgid: 700, jobId: 1, folder: join(a, 'tree') }))
    writeNote(s, note({ startedAt: now, pgid: 710, jobId: null, folder: join(b, 'tree') }))
    const rig = rigOf([row(700, 700, now)], { dies: { pgid: 700, at: 'SIGTERM' } })
    const report = await reclaimKilledPasses(deps(s, rig, now))
    assert.deepEqual(report.heldJobs, [])
    assert.equal(report.ended, 1)
    assert.equal(report.cleared, 1)
  })

  it('says so in one history sentence', () => {
    const base = { ended: 0, cleared: 0, foldersRemoved: 0, kept: 2, problems: [] }
    assert.equal(
      reclaimSentence({ ...base, heldJobs: [1] }),
      '1 review was left as it is, not put back in the queue, because a run left for it may still be going; the next start tries again',
    )
    assert.match(
      reclaimSentence({ ...base, heldJobs: [1, 2] }) ?? '',
      /^2 reviews were left as they are, not put back in the queue, because a run left for them may still be going/,
    )
  })
})

describe('ending many groups takes one wait, not one each', () => {
  const stuckNotes = async (count: number) => {
    const s = await scratch()
    const now = Date.now()
    const rows: ProcessRow[] = []
    for (let i = 0; i < count; i++) {
      const dir = await runFolder(s.base, `run-${i}`)
      const pgid = 700 + i
      writeNote(s, note({ startedAt: now, pgid, jobId: i + 1, folder: join(dir, 'tree') }))
      rows.push(row(pgid, pgid, now))
    }
    return { s, now, rows }
  }

  it('asks every group to end first, then kills what is left, and waits about one grace and one wait in all', async () => {
    const { s, now, rows } = await stuckNotes(6)
    const rig = rigOf(rows)
    const report = await reclaimKilledPasses({ ...deps(s, rig, now), graceMs: 1000 })
    const expected = [700, 701, 702, 703, 704, 705]
    assert.deepEqual(rig.signals, [
      ...expected.map((g) => `SIGTERM ${g}`),
      ...expected.map((g) => `SIGKILL ${g}`),
    ])
    assert.equal(report.kept, 6)
    assert.equal(report.ended, 0)
    assert.deepEqual(report.heldJobs, [1, 2, 3, 4, 5, 6])
    assert.ok(rig.slept <= 1000 + 3000 + 500, `waited ${rig.slept} ms for six stuck groups`)
  })

  it('never spends more than the total deadline however long the grace is', async () => {
    const { s, now, rows } = await stuckNotes(4)
    const rig = rigOf(rows)
    await reclaimKilledPasses({ ...deps(s, rig, now), graceMs: 600_000, deadlineMs: 2000 })
    assert.ok(rig.slept <= 2000 + 500, `waited ${rig.slept} ms under a 2 s deadline`)
  })

  it('ends the groups that go and keeps only the ones that stay', async () => {
    const { s, now, rows } = await stuckNotes(3)
    const rig = rigOf(rows, { dies: { pgid: 701, at: 'SIGTERM' } })
    const report = await reclaimKilledPasses({ ...deps(s, rig, now), graceMs: 1000 })
    assert.equal(report.ended, 1)
    assert.equal(report.kept, 2)
    assert.deepEqual(report.heldJobs, [1, 3])
  })
})

describe('the folder boundary: a note only ever names a folder this module made', () => {
  const survives = async (folderOf: (s: { parent: string; base: string }) => Promise<string>) => {
    const s = await scratch()
    const now = Date.now()
    const folder = await folderOf(s)
    writeNote(s, note({ startedAt: now, folder }))
    await reclaimKilledPasses(deps(s, rigOf([row(1, 1)]), now))
    return s
  }
  const outside = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'prowlet-outside-'))
    parents.push(dir)
    await mkdir(join(dir, 'run-x', 'tree'), { recursive: true })
    await mkdir(join(dir, 'check-x'), { recursive: true })
    return dir
  }

  it('a run-x or check-x folder outside the workspace folder is not removed', async () => {
    const out = await outside()
    for (const name of ['run-x', 'check-x', join('run-x', 'tree')]) {
      await survives(() => Promise.resolve(join(out, name)))
    }
    assert.equal(existsSync(join(out, 'run-x', 'tree')), true)
    assert.equal(existsSync(join(out, 'check-x')), true)
  })

  it('a path that climbs out of one run folder into another is not removed', async () => {
    const s = await survives(async (t) => {
      await mkdir(join(t.base, 'run-x'))
      await mkdir(join(t.base, 'run-y', 'tree'), { recursive: true })
      return `${t.base}/run-x/../run-y/tree`
    })
    assert.equal(existsSync(join(s.base, 'run-y', 'tree')), true)
    assert.equal(existsSync(join(s.base, 'run-x')), true)
  })

  it('the clone store and any other folder beside the run folders are not removed', async () => {
    const s = await scratch()
    const now = Date.now()
    for (const name of ['clones', 'other']) {
      await mkdir(join(s.base, name, 'tree'), { recursive: true })
      await writeFile(join(s.base, name, 'keep'), 'x')
      writeNote(s, note({ startedAt: now, pgid: 700 + name.length, folder: join(s.base, name) }))
      writeNote(
        s,
        note({ startedAt: now, pgid: 800 + name.length, folder: join(s.base, name, 'tree') }),
      )
    }
    await reclaimKilledPasses(deps(s, rigOf([row(1, 1)]), now))
    for (const name of ['clones', 'other']) {
      assert.equal(existsSync(join(s.base, name, 'keep')), true, `${name} was removed`)
      assert.equal(existsSync(join(s.base, name, 'tree')), true)
    }
  })

  it('a run-* that is a link is left, and so is what it points at', async () => {
    const target = await mkdtemp(join(tmpdir(), 'prowlet-target-'))
    parents.push(target)
    await mkdir(join(target, 'tree'))
    await writeFile(join(target, 'precious'), 'x')
    const s = await survives(async (t) => {
      await symlink(target, join(t.base, 'run-link'))
      return join(t.base, 'run-link', 'tree')
    })
    assert.equal((await lstat(join(s.base, 'run-link'))).isSymbolicLink(), true)
    assert.equal(existsSync(join(target, 'precious')), true)
  })

  it('a run-* that is a plain file is left', async () => {
    const s = await survives(async (t) => {
      await writeFile(join(t.base, 'run-file'), 'x')
      return join(t.base, 'run-file')
    })
    assert.equal(existsSync(join(s.base, 'run-file')), true)
  })
})

describe('signalling a group', () => {
  it('never signals group 0, group 1, a negative or fractional number, or anything that is not a number', () => {
    const calls: [number, string | number | undefined][] = []
    const real = process.kill
    process.kill = ((pid: number, signal?: string | number) => {
      calls.push([pid, signal])
      return true
    }) as typeof process.kill
    try {
      for (const pgid of [0, 1, -1, -700, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        signalGroup(pgid, 'SIGTERM')
      }
      signalGroup(4242, 'SIGKILL')
    } finally {
      process.kill = real
    }
    assert.deepEqual(calls, [[-4242, 'SIGKILL']])
  })
})

describe('the real signal-0 probe', () => {
  it('says yes for this process and no for a process that has been reaped', async () => {
    assert.equal(realPidAnswers(process.pid), true)
    let pid = 0
    await nodeProcesses.run(process.execPath, ['-e', ''], {
      cwd: tmpdir(),
      env: {},
      timeoutMs: 10_000,
      onStart: (started) => {
        pid = started.pid
      },
    })
    assert.ok(pid > 1)
    assert.equal(realPidAnswers(pid), false)
    for (const odd of [0, 1, -3, 2.5, Number.NaN]) assert.equal(realPidAnswers(odd), false)
  })
})
