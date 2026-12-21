// The test runner (scripts/run-tests.mjs): a run leaves nothing behind, and the runner fails the run that does.
// Each case starts the real runner on a tiny suite written into a temp folder.

import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

type Sink = { write(text: string): void }
type RunnerModule = {
  removeStaleRuns(
    root: string,
    running?: (pid: number) => boolean,
    err?: Sink,
    remove?: (path: string, err?: Sink) => boolean,
  ): string[]
  removeTree(path: string, err?: Sink): boolean
  buildArgs(argv: string[]): string[]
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
  // Some tests make folders that cannot be written; the runner's own removal makes them writable first, and one that
  // still fails never stops the rest from going.
  const failed = made.filter((dir) => !runner.removeTree(dir, { write: () => undefined }))
  assert.deepEqual(failed, [], 'every folder the tests made is removed')
})

/** Runs the real runner on one suite file with `base` as the system temp folder; resolves to what it did. */
async function runSuite(
  base: string,
  body: string,
  options: { runner?: string; timeoutMs?: number } = {},
): Promise<{ code: number | null; stderr: string; dir: string; timedOut: boolean }> {
  const dir = folder()
  const file = join(dir, 'suite.test.mjs')
  writeFileSync(
    file,
    `import { it } from 'node:test'\nimport { tmpdir } from 'node:os'\nimport { mkdtempSync, rmSync, writeFileSync } from 'node:fs'\nimport { spawn } from 'node:child_process'\nimport { join } from 'node:path'\nit('x', async () => {\n${body}\n})\n`,
  )
  const ran = await nodeProcesses.run(process.execPath, [options.runner ?? RUNNER, file], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, TMPDIR: base },
    timeoutMs: options.timeoutMs ?? 60_000,
  })
  return { code: ran.exit.code, stderr: ran.stderr, dir, timedOut: ran.timedOut }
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

describe('the test runner, run through a link and with signals', () => {
  it('fails a failing suite when started through a symbolic link to the runner', async () => {
    const base = folder()
    const link = join(folder(), 'linked-runner.mjs')
    symlinkSync(RUNNER, link)
    const ran = await runSuite(base, `throw new Error('no')`, { runner: link })
    assert.equal(ran.code, 1)
  })

  it('passes a passing suite when started through a symbolic link to the runner', async () => {
    const base = folder()
    const link = join(folder(), 'linked-runner.mjs')
    symlinkSync(RUNNER, link)
    const ran = await runSuite(base, '', { runner: link })
    assert.equal(ran.code, 0, ran.stderr)
    assert.deepEqual(readdirSync(join(base, 'prowlet-tests')), [])
  })

  it('passes the signal on to the whole suite group, removes the run folder and exits 128 plus the signal', async () => {
    const base = folder()
    const pidFile = join(folder(), 'pid')
    const ran = await runSuite(
      base,
      `const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
writeFileSync(${JSON.stringify(pidFile)}, String(c.pid))
mkdtempSync(join(tmpdir(), 'left-by-a-stopped-run-'))
await new Promise((resolve) => setTimeout(resolve, 60000))`,
      { timeoutMs: 3000 },
    )
    assert.equal(ran.timedOut, true)
    assert.equal(ran.code, 143, ran.stderr)
    assert.doesNotMatch(ran.stderr, /left \d+ item/, 'a stopped run is not judged for leftovers')
    assert.deepEqual(readdirSync(join(base, 'prowlet-tests')), [])
    const pid = Number(readFileSync(pidFile, 'utf8'))
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the suite group was ended')
  })

  it('treats a suite that removed its own temp folder as having left nothing', async () => {
    const base = folder()
    const ran = await runSuite(base, `rmSync(tmpdir(), { recursive: true, force: true })`)
    assert.equal(ran.code, 0, ran.stderr)
  })

  it('does not call a process that is still exiting a stray', async () => {
    const base = folder()
    const ran = await runSuite(
      base,
      `spawn(process.execPath, ['-e', 'setTimeout(() => {}, 150)'], { stdio: 'ignore' }).unref()`,
    )
    assert.equal(ran.code, 0, ran.stderr)
  })

  it('fails a suite that passed but left a read-only folder, names it and still removes it', async () => {
    const base = folder()
    const ran = await runSuite(
      base,
      `import('node:fs').then(({ mkdirSync, chmodSync }) => {
  const d = join(tmpdir(), 'locked')
  mkdirSync(join(d, 'inner'), { recursive: true })
  writeFileSync(join(d, 'inner', 'f'), 'x')
  chmodSync(join(d, 'inner'), 0o500)
})
await new Promise((resolve) => setTimeout(resolve, 200))`,
    )
    assert.equal(ran.code, 1, ran.stderr)
    assert.match(ran.stderr, /prowlet-tests\/run-\d+-[0-9a-f]+\/locked/)
    assert.doesNotMatch(ran.stderr, /could not remove/)
    assert.deepEqual(readdirSync(join(base, 'prowlet-tests')), [])
  })

  it('refuses a tests root that is a symbolic link and deletes nothing through it', async () => {
    const base = folder()
    const target = folder()
    mkdirSync(join(target, 'run-999999-aa11'))
    symlinkSync(target, join(base, 'prowlet-tests'))
    const ran = await runSuite(base, '')
    assert.equal(ran.code, 2)
    assert.match(ran.stderr, /prowlet-tests is a symbolic link; refusing to run/)
    assert.deepEqual(readdirSync(target), ['run-999999-aa11'])
  })

  it('refuses a tests root that other users can open', async () => {
    const base = folder()
    const root = join(base, 'prowlet-tests')
    mkdirSync(root)
    chmodSync(root, 0o755)
    const ran = await runSuite(base, '')
    assert.equal(ran.code, 2)
    assert.match(ran.stderr, /is open to other users/)
  })
})

describe('the arguments the runner gives node --test', () => {
  const GLOB = '.test-dist/tests/**/*.test.js'
  it('uses the default concurrency and glob when given nothing', () => {
    assert.deepEqual(runner.buildArgs([]), ['--test-concurrency=4', GLOB])
  })
  it('adds a flag to the defaults', () => {
    assert.deepEqual(runner.buildArgs(['--test-name-pattern=x']), [
      '--test-concurrency=4',
      GLOB,
      '--test-name-pattern=x',
    ])
  })
  it('lets a file path replace only the glob, and a concurrency flag replace only the concurrency', () => {
    assert.deepEqual(runner.buildArgs(['.test-dist/tests/a.test.js']), [
      '--test-concurrency=4',
      '.test-dist/tests/a.test.js',
    ])
    assert.deepEqual(runner.buildArgs(['--test-concurrency=1']), [GLOB, '--test-concurrency=1'])
  })
  it('drops a leading --', () => {
    assert.deepEqual(runner.buildArgs(['--', 'a.test.js']), ['--test-concurrency=4', 'a.test.js'])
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

  it('removes a stale folder that holds a read-only subfolder', async () => {
    const base = folder()
    const root = runner.testsRoot(base)
    const gone = await deadPid()
    const stale = join(root, `run-${gone}-ee55`)
    mkdirSync(join(stale, 'locked'), { recursive: true })
    writeFileSync(join(stale, 'locked', 'f'), 'x')
    chmodSync(join(stale, 'locked'), 0o500)
    assert.deepEqual(runner.removeStaleRuns(root), [`run-${gone}-ee55`])
    assert.equal(existsSync(stale), false)
  })

  it('warns and goes on when one folder cannot be removed', async () => {
    const base = folder()
    const root = runner.testsRoot(base)
    const gone = await deadPid()
    mkdirSync(join(root, `run-${gone}-aa11`), { recursive: true })
    mkdirSync(join(root, `run-${gone}-bb22`))
    const said: string[] = []
    const removed = runner.removeStaleRuns(
      root,
      () => false,
      { write: (text) => said.push(text) },
      (path, err) => {
        if (path.endsWith('aa11')) {
          err?.write(`run-tests: could not remove ${path}\n`)
          return false
        }
        return runner.removeTree(path, err)
      },
    )
    assert.deepEqual(removed, [`run-${gone}-bb22`])
    assert.match(said.join(''), /could not remove .*aa11/)
  })

  it(
    'prints could not remove for a folder it cannot delete, and does not throw',
    { skip: process.getuid?.() === 0 },
    async () => {
      const base = folder()
      const root = runner.testsRoot(base)
      const gone = await deadPid()
      mkdirSync(join(root, `run-${gone}-ff66`), { recursive: true })
      chmodSync(root, 0o500)
      const said: string[] = []
      try {
        assert.equal(
          runner.removeTree(join(root, `run-${gone}-ff66`), { write: (t) => said.push(t) }),
          false,
        )
        assert.deepEqual(
          runner.removeStaleRuns(root, () => false, { write: (t) => said.push(t) }),
          [],
        )
      } finally {
        chmodSync(root, 0o700)
      }
      assert.match(said.join(''), /could not remove .*ff66/)
    },
  )
})
