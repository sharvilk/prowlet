import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { inForeground, nodeProcesses, OUTPUT_CAP } from '../../src/ports/process.js'

const base = { cwd: process.cwd(), env: { PATH: process.env.PATH }, timeoutMs: 20_000 }
const node = process.execPath

describe('whether this process is in front', () => {
  it('is yes where there is no `ps`, and no when it does not answer in time', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prowlet-ps-'))
    try {
      const slow = join(dir, 'ps')
      await writeFile(slow, '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 })
      const began = performance.now()
      assert.equal(inForeground(slow, 100), false)
      assert.ok(performance.now() - began < 3_000)
      assert.equal(inForeground(join(dir, 'missing')), true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('process port', () => {
  it('passes each argument through as one string, never through a shell', async () => {
    const hostile = [
      'a b',
      '; echo injected',
      '$(echo injected)',
      '`echo injected`',
      "it's",
      '*',
      '',
    ]
    const ran = await nodeProcesses.run(
      node,
      ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...hostile],
      base,
    )
    assert.deepEqual(ran.exit, { code: 0, signal: null })
    assert.deepEqual(JSON.parse(ran.stdout), hostile)
  })

  it('does not expand a command line given as the file', async () => {
    await assert.rejects(nodeProcesses.run('echo hello && echo injected', [], base), {
      code: 'ENOENT',
    })
  })

  it('gives the program only the environment it is given', async () => {
    const ran = await nodeProcesses.run(
      node,
      ['-e', 'process.stdout.write(String(process.env.PROWLET_PROBE))'],
      { ...base, env: { ...base.env, PROWLET_PROBE: 'yes', LEFT_OUT: undefined } },
    )
    assert.equal(ran.stdout, 'yes')
  })

  it('reports a non-zero exit and what the program wrote', async () => {
    const ran = await nodeProcesses.run(node, ['-e', 'console.error("bad"); process.exit(3)'], base)
    assert.deepEqual(ran.exit, { code: 3, signal: null })
    assert.equal(ran.stderr, 'bad\n')
    assert.equal(ran.timedOut, false)
  })

  it('asks a program that runs too long to end, with SIGTERM', async () => {
    const ran = await nodeProcesses.run(node, ['-e', 'setTimeout(() => {}, 60000)'], {
      ...base,
      timeoutMs: 300,
    })
    assert.equal(ran.timedOut, true)
    assert.deepEqual(ran.exit, { code: null, signal: 'SIGTERM' })
  })

  it('kills a program that ignores SIGTERM once the grace period is over', async () => {
    const started = Date.now()
    const ran = await nodeProcesses.run(
      node,
      [
        '-e',
        "console.log(process.pid); process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)",
      ],
      { ...base, timeoutMs: 500, graceMs: 300 },
    )
    assert.equal(ran.timedOut, true)
    assert.equal(ran.killed, true)
    assert.deepEqual(ran.exit, { code: null, signal: 'SIGKILL' })
    assert.ok(Date.now() - started < 10_000)
    const pid = Number(ran.stdout.trim())
    assert.ok(pid > 0)
    let gone = false
    for (let i = 0; i < 20 && !gone; i++) {
      try {
        process.kill(pid, 0)
        await new Promise((resolve) => setTimeout(resolve, 50))
      } catch (error) {
        gone = (error as NodeJS.ErrnoException).code === 'ESRCH'
      }
    }
    assert.ok(gone, 'the child is still running')
  })

  it('does not mark a program that ended on SIGTERM as killed', async () => {
    const ran = await nodeProcesses.run(node, ['-e', 'setTimeout(() => {}, 60000)'], {
      ...base,
      timeoutMs: 300,
    })
    assert.equal(ran.killed, false)
    assert.equal(ran.truncated, false)
  })

  it('cuts output on a character boundary and says it was cut', async () => {
    // 1 MiB is not a multiple of 3, so the cap falls inside a three-byte character.
    const ran = await nodeProcesses.run(
      node,
      ['-e', "process.stdout.write('\u20ac'.repeat(400000))"],
      base,
    )
    assert.equal(ran.truncated, true)
    assert.ok(!ran.stdout.includes('\ufffd'))
    assert.equal(ran.stdout.length, Math.floor(OUTPUT_CAP / 3))
    assert.ok(/^\u20ac+$/.test(ran.stdout))
  })

  it('ends a program that keeps running as soon as its output passes the cap, when asked to', async () => {
    const started = Date.now()
    const ran = await nodeProcesses.run(
      node,
      ['-e', "process.stdout.write('x'.repeat(2_000_000)); setTimeout(() => undefined, 60000)"],
      { ...base, endAtCap: true },
    )
    assert.ok(Date.now() - started < 10_000, 'it did not wait for the timeout')
    assert.deepEqual([ran.truncated, ran.stdoutTruncated, ran.timedOut], [true, true, false])
    assert.equal(ran.exit.signal, 'SIGTERM')
  })

  it('keeps up to the per-run output cap, and the default stays for every other run', async () => {
    const program = ['-e', "process.stdout.write('x'.repeat(2_000_000))"]
    const wide = await nodeProcesses.run(node, program, { ...base, outputCap: 4 * 1024 * 1024 })
    assert.deepEqual([wide.truncated, wide.stdout.length], [false, 2_000_000])
    const plain = await nodeProcesses.run(node, program, base)
    assert.deepEqual([plain.truncated, plain.stdout.length], [true, OUTPUT_CAP])
  })

  it('cuts at a per-run cap smaller than the default, never keeping more than it', async () => {
    const ran = await nodeProcesses.run(node, ['-e', "process.stdout.write('x'.repeat(5000))"], {
      ...base,
      outputCap: 1000,
    })
    assert.deepEqual([ran.truncated, ran.stdoutTruncated, ran.stdout.length], [true, true, 1000])
  })

  it('keeps all of standard output with an infinite stdoutCap, while standard error stays under the default', async () => {
    const program = [
      '-e',
      "process.stdout.write('x'.repeat(3_000_000)); process.stderr.write('e'.repeat(2_000_000))",
    ]
    const ran = await nodeProcesses.run(node, program, { ...base, stdoutCap: Infinity })
    assert.equal(ran.stdout.length, 3_000_000)
    assert.equal(ran.stdoutTruncated, false)
    assert.equal(ran.stderr.length, OUTPUT_CAP)
    assert.equal(ran.truncated, true, 'the error stream was still cut')
  })

  it('cuts standard output at a stdoutCap smaller than the default', async () => {
    const ran = await nodeProcesses.run(node, ['-e', "process.stdout.write('x'.repeat(5000))"], {
      ...base,
      stdoutCap: 700,
    })
    assert.deepEqual([ran.stdoutTruncated, ran.stdout.length], [true, 700])
  })

  it('says which stream hit the cap', async () => {
    const ran = await nodeProcesses.run(
      node,
      ['-e', "process.stderr.write('e'.repeat(2_000_000))"],
      base,
    )
    assert.deepEqual([ran.truncated, ran.stdoutTruncated], [true, false])
  })
})

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    try {
      process.kill(pid, 0)
      await new Promise((resolve) => setTimeout(resolve, 50))
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH'
    }
  }
  return false
}

// A program that starts a grandchild and writes the grandchild's pid to a file of its own (so a test
// can clean up without trusting the code under test), then runs `after`.
const withGrandchild = (pidFile: string, stdio: string, after: string): string[] => [
  '-e',
  `const { spawn } = require('node:child_process');
   const g = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)"], { stdio: ${stdio} });
   g.unref();
   require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
   ${after}`,
]

// Runs `body` with a fresh pid file, and always kills the grandchild afterwards.
async function grandchildTest(
  body: (pidFile: string, pid: () => number) => Promise<void>,
): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'prowlet-gc-'))
  const pidFile = join(folder, 'pid')
  const pid = (): number => Number(readFileSync(pidFile, 'utf8'))
  try {
    await body(pidFile, pid)
  } finally {
    try {
      process.kill(pid(), 'SIGKILL')
    } catch {
      // no pid file, or already gone
    }
    await rm(folder, { recursive: true, force: true })
  }
}

describe('process port, process groups', () => {
  it('ends the grandchildren with the program at the timeout', () =>
    grandchildTest(async (pidFile, pid) => {
      const ran = await nodeProcesses.run(
        node,
        withGrandchild(pidFile, "['ignore', 'ignore', 'ignore']", 'setTimeout(() => {}, 60000)'),
        { ...base, timeoutMs: 600, graceMs: 300, group: true },
      )
      assert.equal(ran.timedOut, true)
      assert.ok(pid() > 0)
      assert.ok(await gone(pid()), 'the grandchild is still running')
    }))

  it('resolves when the program exits even if a grandchild holds its pipes, and ends the grandchild', () =>
    grandchildTest(async (pidFile, pid) => {
      const started = Date.now()
      const ran = await nodeProcesses.run(
        node,
        withGrandchild(pidFile, "['ignore', 'inherit', 'inherit']", ''),
        {
          ...base,
          timeoutMs: 20_000,
          group: true,
        },
      )
      assert.deepEqual(ran.exit, { code: 0, signal: null })
      assert.equal(ran.timedOut, false)
      assert.ok(Date.now() - started < 10_000)
      assert.ok(await gone(pid()), 'the grandchild is still running')
    }))

  it('leaves a grandchild alone when no group is asked for, but still resolves on exit', () =>
    grandchildTest(async (pidFile, pid) => {
      const ran = await nodeProcesses.run(
        node,
        withGrandchild(pidFile, "['ignore', 'inherit', 'inherit']", ''),
        base,
      )
      assert.deepEqual(ran.exit, { code: 0, signal: null })
      assert.equal(await gone(pid()), false)
    }))

  it('writes the given input to standard input and closes it', async () => {
    const ran = await nodeProcesses.run(
      node,
      [
        '-e',
        "let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => process.stdout.write(s.toUpperCase()))",
      ],
      { ...base, stdin: 'hello €' },
    )
    assert.equal(ran.stdout, 'HELLO €'.toUpperCase())
  })

  it('does not fail when the program exits without reading its input', async () => {
    const ran = await nodeProcesses.run(node, ['-e', ''], { ...base, stdin: 'x'.repeat(5_000_000) })
    assert.equal(ran.exit.code, 0)
  })

  it('ends the program when the signal is aborted, and says so', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 200)
    const ran = await nodeProcesses.run(node, ['-e', 'setTimeout(() => {}, 60000)'], {
      ...base,
      group: true,
      signal: controller.signal,
    })
    assert.equal(ran.aborted, true)
    assert.equal(ran.timedOut, false)
    assert.deepEqual(ran.exit, { code: null, signal: 'SIGTERM' })
  })

  it('ends at once a program whose signal was already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const ran = await nodeProcesses.run(node, ['-e', 'setTimeout(() => {}, 60000)'], {
      ...base,
      signal: controller.signal,
    })
    assert.equal(ran.aborted, true)
  })

  it('resolves, with the stream marked cut and no text, when the output cannot be turned into a string', async () => {
    const real = Buffer.prototype.toString
    Buffer.prototype.toString = function (this: Buffer, ...args: Parameters<Buffer['toString']>) {
      if (args[0] === 'utf8' && real.call(this, 'latin1').includes('TOO-LONG-MARKER')) {
        throw Object.assign(new Error('Cannot create a string longer than the limit'), {
          code: 'ERR_STRING_TOO_LONG',
        })
      }
      return real.apply(this, args)
    } as typeof Buffer.prototype.toString
    try {
      const ran = await nodeProcesses.run(
        node,
        ['-e', 'process.stdout.write("TOO-LONG-MARKER")'],
        base,
      )
      assert.deepEqual(ran.exit, { code: 0, signal: null })
      assert.equal(ran.stdout, '')
      assert.equal(ran.stdoutTruncated, true)
      assert.equal(ran.truncated, true)
    } finally {
      Buffer.prototype.toString = real
    }
  })
})
