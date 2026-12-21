// The test runner (scripts/run-tests.mjs): a run leaves nothing behind, and the runner fails the run that does.
// Each case starts the real runner on a tiny suite written into a temp folder.

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { nodeProcesses } from '../../src/ports/process.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const RUNNER = join(ROOT, 'scripts', 'run-tests.mjs')

type RunnerModule = {
  removeStaleRuns(root: string, running?: (pid: number) => boolean): string[]
  testsRoot(base?: string): string
}
const runner = (await import(pathToFileURL(RUNNER).href)) as RunnerModule

const made: string[] = []
const folder = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'prowlet-runner-test-'))
  made.push(dir)
  return dir
}
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

/** Runs the real runner on one suite file with `base` as the system temp folder; resolves to what it did. */
async function runSuite(
  base: string,
  body: string,
): Promise<{ code: number | null; stderr: string; dir: string }> {
  const dir = folder()
  const file = join(dir, 'suite.test.mjs')
  writeFileSync(
    file,
    `import { it } from 'node:test'\nimport { tmpdir } from 'node:os'\nimport { mkdtempSync, rmSync, writeFileSync } from 'node:fs'\nimport { spawn } from 'node:child_process'\nimport { join } from 'node:path'\nit('x', () => {\n${body}\n})\n`,
  )
  const ran = await nodeProcesses.run(process.execPath, [RUNNER, file], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, TMPDIR: base },
    timeoutMs: 60_000,
  })
  return { code: ran.exit.code, stderr: ran.stderr, dir }
}

describe('the test runner', () => {
  it('passes a suite that leaves nothing, and removes its run folder', async () => {
    const base = folder()
    const ran = await runSuite(
      base,
      `const dir = mkdtempSync(join(tmpdir(), 'tidy-'))\nrmSync(dir, { recursive: true })`,
    )
    assert.equal(ran.code, 0, ran.stderr)
    assert.equal(ran.stderr, '')
    assert.deepEqual(readdirSync(join(base, 'prowlet-tests')), [])
  })

  it('runs the suite with its temp folder inside the run folder', async () => {
    const base = folder()
    const ran = await runSuite(
      base,
      `if (!tmpdir().includes('prowlet-tests')) throw new Error('tmpdir is ' + tmpdir())`,
    )
    assert.equal(ran.code, 0, ran.stderr)
  })

  it('fails a suite that leaves a folder, names it, and removes it afterwards', async () => {
    const base = folder()
    const ran = await runSuite(base, `mkdtempSync(join(tmpdir(), 'planted-'))`)
    assert.equal(ran.code, 1)
    assert.match(ran.stderr, /left 1 item\(s\) in its temp folder/)
    assert.match(ran.stderr, /prowlet-tests\/run-\d+-[0-9a-f]+\/planted-\w+/)
    assert.deepEqual(readdirSync(join(base, 'prowlet-tests')), [])
  })

  it('fails a suite that leaves a process in its group, names its pid and ends it', async () => {
    const base = folder()
    const pidFile = join(folder(), 'pid')
    const ran = await runSuite(
      base,
      `const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
c.unref()
writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))`,
    )
    const pid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(ran.code, 1)
    assert.match(ran.stderr, new RegExp(`left 1 process\\(es\\) running: ${pid}\\b`))
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the runner ended it')
  })

  it('keeps the exit code of a suite that fails', async () => {
    const base = folder()
    const ran = await runSuite(base, `throw new Error('no')`)
    assert.equal(ran.code, 1)
  })
})

describe('removing earlier run folders', () => {
  const deadPid = async (): Promise<number> => {
    const ran = await nodeProcesses.run(process.execPath, ['-e', 'console.log(process.pid)'], {
      cwd: ROOT,
      env: { PATH: process.env.PATH },
      timeoutMs: 30_000,
    })
    return Number(ran.stdout.trim())
  }

  it('removes a folder whose process is gone and nothing else', async () => {
    const base = folder()
    const root = runner.testsRoot(base)
    const gone = await deadPid()
    mkdirSync(join(root, `run-${gone}-aa11`), { recursive: true })
    writeFileSync(join(root, `run-${gone}-aa11`, 'file'), 'x')
    mkdirSync(join(root, `run-${process.pid}-bb22`))
    mkdirSync(join(root, 'other-folder'))
    writeFileSync(join(root, `run-${gone}-cc33`), 'a file, not a folder')
    const outside = folder()
    symlinkSync(outside, join(root, `run-${gone}-dd44`))
    const removed = runner.removeStaleRuns(root)
    assert.deepEqual(removed, [`run-${gone}-aa11`])
    assert.deepEqual(
      readdirSync(root).sort(),
      ['other-folder', `run-${gone}-cc33`, `run-${gone}-dd44`, `run-${process.pid}-bb22`].sort(),
    )
    assert.ok(existsSync(outside), 'a link is never followed')
  })

  it('does nothing when the root does not exist', () => {
    assert.deepEqual(runner.removeStaleRuns(join(folder(), 'missing')), [])
  })
})
