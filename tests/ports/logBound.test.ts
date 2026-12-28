import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import type { Ran } from '../../src/core/ports.js'
import { boundLog } from '../../src/ports/logBound.js'
import { nodeProcesses } from '../../src/ports/process.js'

let dir: string
let log: string
let ender = new AbortController()

beforeEach(async () => {
  ender = new AbortController()
  dir = await mkdtemp(join(tmpdir(), 'prowlet-logbound-'))
  log = join(dir, 'prowlet.log')
})
afterEach(async () => {
  ender.abort()
  await rm(dir, { recursive: true, force: true })
})

const line = (n: number): string => `line ${String(n).padStart(6, '0')} ${'x'.repeat(40)}\n`
const numberOf = (text: string): number => Number(text.slice(5, 11))
const linesOf = (text: string): string[] => text.split('\n').filter((l) => l !== '')

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function until(what: string, done: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i++) await sleep(5)
  assert.ok(done(), `timed out waiting for ${what}`)
}

/**
 * Starts a child that opens the log for appending, as launchd and systemd do, and writes numbered lines to it.
 * The child and the test hand over through files in `dir`: `${HEAD}` runs first, then the child waits for the
 * file named in `wait` (when given) before `${TAIL}`; it prints the number of its last line when it ends.
 */
function startWriter(body: string): Promise<Ran> {
  const code = `
    const fs = require('node:fs')
    const fd = fs.openSync(process.argv[1], 'a')
    const dir = process.argv[2]
    let n = 0
    const one = () => fs.writeSync(fd, 'line ' + String(++n).padStart(6, '0') + ' ' + 'x'.repeat(40) + '\\n')
    const seen = (name) => fs.existsSync(dir + '/' + name)
    const mark = (name) => fs.writeFileSync(dir + '/' + name, '')
    const pause = () => new Promise((resolve) => setTimeout(resolve, 2))
    ;(async () => {
      ${body}
      process.stdout.write(String(n))
    })()
  `
  const running = nodeProcesses.run(process.execPath, ['-e', code, log, dir], {
    cwd: dir,
    env: { PATH: process.env['PATH'] },
    timeoutMs: 30_000,
    signal: ender.signal,
  })
  return running
}

describe('bounding the service log', () => {
  it('leaves a log under the limit as it is, with no .1', async () => {
    const text = Array.from({ length: 50 }, (_, i) => line(i + 1)).join('')
    await writeFile(log, text)
    assert.equal(await boundLog(log, { limit: text.length, keep: 500 }), 'within')
    assert.equal(await readFile(log, 'utf8'), text)
    assert.deepEqual(await readdir(dir), ['prowlet.log'])
  })

  it('leaves a log of exactly the limit as it is', async () => {
    const text = 'a'.repeat(999) + '\n'
    await writeFile(log, text)
    assert.equal(await boundLog(log, { limit: 1000, keep: 500 }), 'within')
    assert.equal(await readFile(log, 'utf8'), text)
    assert.deepEqual(await readdir(dir), ['prowlet.log'])
  })

  it('writes the tail byte for byte, bytes that are not UTF-8 included', async () => {
    const lines = Array.from({ length: 100 }, (_, i) =>
      Buffer.concat([Buffer.from(`row ${i} `), Buffer.from([0xff, 0xfe, 0x80]), Buffer.from('\n')]),
    )
    const whole = Buffer.concat(lines)
    await writeFile(log, whole)
    await boundLog(log, { limit: 500, keep: 300 })
    const tail = whole.subarray(whole.length - 300)
    const expected = tail.subarray(tail.indexOf(0x0a) + 1)
    assert.deepEqual(await readFile(`${log}.1`), expected)
    assert.ok(expected.includes(0xff))
  })

  it('starts a tail with no newline on a whole character', async () => {
    await writeFile(log, 'é'.repeat(300))
    await boundLog(log, { limit: 100, keep: 101 })
    const old = await readFile(`${log}.1`)
    assert.equal(old.length, 100, 'the odd byte of a split character is skipped')
    assert.equal(old[0], 0xc3)
    assert.equal(old.toString('utf8'), 'é'.repeat(50))
  })

  it('keeps multi-byte text whole around the cut', async () => {
    const text = Array.from({ length: 80 }, (_, i) => `ligne ${i} é€😀 café\n`).join('')
    await writeFile(log, text)
    await boundLog(log, { limit: 400, keep: 333 })
    const old = await readFile(`${log}.1`, 'utf8')
    assert.ok(!old.includes('\ufffd'))
    assert.ok(text.endsWith(old))
    assert.ok(old.startsWith('ligne '))
  })

  it('keeps the first line when the kept part starts exactly at a line start', async () => {
    const text = Array.from({ length: 100 }, (_, i) => `${String(i).padStart(8, '0')}\n`).join('')
    await writeFile(log, text)
    await boundLog(log, { limit: 500, keep: 45 })
    assert.equal(await readFile(`${log}.1`, 'utf8'), text.slice(-45))
  })

  it('keeps a single line longer than the kept part, from a whole character', async () => {
    await writeFile(log, `${'é'.repeat(300)}\n`)
    await boundLog(log, { limit: 100, keep: 101 })
    const old = await readFile(`${log}.1`)
    assert.ok(old.length > 0, '.1 is not empty')
    assert.equal(old[0], 0xc3)
    assert.equal(old.at(-1), 0x0a)
    assert.ok(!old.toString('utf8').includes('\ufffd'))
  })

  it('refuses a link put at the path after the first look, and touches nothing', async () => {
    const target = join(dir, 'elsewhere')
    await writeFile(target, 'x'.repeat(1000))
    await writeFile(log, 'y'.repeat(1000))
    await assert.rejects(
      boundLog(log, { limit: 10, keep: 5 }, async () => {
        await rm(log)
        await symlink(target, log)
      }),
    )
    assert.equal((await readFile(target, 'utf8')).length, 1000)
    assert.ok(!(await readdir(dir)).includes('prowlet.log.1'))
  })

  it('refuses another file put at the path after the first look, and touches nothing', async () => {
    await writeFile(log, 'y'.repeat(1000))
    await assert.rejects(
      boundLog(log, { limit: 10, keep: 5 }, async () => {
        // the old file stays alive, so the new one cannot be given its inode number
        const before = await stat(log)
        await rename(log, `${log}.old`)
        await writeFile(log, 'z'.repeat(2000))
        assert.notEqual((await stat(log)).ino, before.ino)
      }),
      /replaced/,
    )
    assert.equal((await readFile(log, 'utf8')).length, 2000)
    assert.ok(!(await readdir(dir)).includes('prowlet.log.1'))
  })

  it('does nothing when there is no log', async () => {
    assert.equal(await boundLog(log, { limit: 100, keep: 50 }), 'missing')
    assert.deepEqual(await readdir(dir), [])
  })

  it('keeps the newest whole lines in .1 and empties the log in place', async () => {
    const text = Array.from({ length: 200 }, (_, i) => line(i + 1)).join('')
    await writeFile(log, text, { mode: 0o640 })
    const before = await stat(log)
    assert.equal(await boundLog(log, { limit: 1000, keep: 1000 }), 'bounded')
    const old = await readFile(`${log}.1`, 'utf8')
    assert.ok(old.length <= 1000)
    assert.ok(text.endsWith(old), 'the tail is the end of the log')
    assert.ok(old.startsWith('line '), 'it starts at a whole line')
    assert.equal(numberOf(linesOf(old).at(-1)!), 200)
    assert.equal((await stat(log)).size, 0)
    assert.equal((await stat(log)).ino, before.ino, 'the same file, never replaced')
    assert.equal((await stat(`${log}.1`)).mode & 0o777, 0o640)
  })

  it('replaces an older .1 each time', async () => {
    await writeFile(`${log}.1`, 'old old old\n')
    await writeFile(log, Array.from({ length: 100 }, (_, i) => line(i + 1)).join(''))
    await boundLog(log, { limit: 500, keep: 300 })
    assert.ok(!(await readFile(`${log}.1`, 'utf8')).includes('old old'))
  })

  it('never leaves a temporary file behind', async () => {
    await writeFile(log, Array.from({ length: 100 }, (_, i) => line(i + 1)).join(''))
    await boundLog(log, { limit: 500, keep: 300 })
    assert.deepEqual((await readdir(dir)).sort(), ['prowlet.log', 'prowlet.log.1'])
  })

  it('a writer that appends goes on at the start of the emptied log, with no hole', async () => {
    const writing = startWriter(`
      for (let i = 0; i < 3000; i++) one()
      mark('full')
      while (!seen('go')) await pause()
      for (let i = 0; i < 10; i++) one()
    `)
    await until('the first lines', () => existsSync(join(dir, 'full')))
    assert.ok((await stat(log)).size > 100_000)
    assert.equal(await boundLog(log, { limit: 100_000, keep: 20_000 }), 'bounded')
    assert.equal((await stat(log)).size, 0)
    await writeFile(join(dir, 'go'), '')
    const ran = await writing
    assert.equal(ran.stdout, '3010')
    const now = await readFile(log, 'utf8')
    assert.ok(!now.includes('\0'), 'no hole where the old bytes were')
    assert.deepEqual(
      linesOf(now).map(numberOf),
      [3001, 3002, 3003, 3004, 3005, 3006, 3007, 3008, 3009, 3010],
    )
    const old = await readFile(`${log}.1`, 'utf8')
    assert.equal(
      numberOf(linesOf(old).at(-1)!),
      3000,
      '.1 ends with what was written before the cut',
    )
    assert.ok(old.length <= 20_000)
  })

  it('keeps the log within the limit while a writer keeps appending', async () => {
    const limit = 200_000
    const writing = startWriter(`
      while (!seen('stop')) { for (let i = 0; i < 20; i++) one(); await pause() }
    `)
    await until('the log', () => existsSync(log))
    let cuts = 0
    for (let i = 0; i < 400 && cuts < 3; i++) {
      if ((await boundLog(log, { limit, keep: 50_000 })) === 'bounded') cuts++
      await sleep(5)
    }
    assert.ok(cuts >= 1, 'the log went over the limit and was cut')
    // the last cut left the log empty: a slow writer told to stop now would never write its newest line there
    await until('a line after the last cut', () => statSync(log).size > 0)
    await writeFile(join(dir, 'stop'), '')
    const last = Number((await writing).stdout)
    const now = await readFile(log, 'utf8')
    assert.ok(now.length < limit * 2, 'the log stayed near the limit, not growing without end')
    assert.ok(!now.includes('\0'), 'no hole')
    const numbers = linesOf(now).map(numberOf)
    assert.ok(
      numbers.every((n, i) => i === 0 || n === numbers[i - 1]! + 1),
      'whole lines, in order',
    )
    assert.equal(numbers.at(-1), last, 'the newest line is there')
    const old = linesOf(await readFile(`${log}.1`, 'utf8')).map(numberOf)
    assert.ok(
      old.every((n, i) => i === 0 || n === old[i - 1]! + 1),
      '.1 holds whole lines, in order',
    )
    assert.ok(old.at(-1)! < numbers[0]!, '.1 is older than the log')
    assert.ok(
      (await stat(`${log}.1`)).size > 50_000 - 200,
      '.1 holds a whole window, so no older line was dropped',
    )
  })

  it('rejects when the log is not a plain file, and touches nothing', async () => {
    const target = join(dir, 'elsewhere')
    await writeFile(target, 'x'.repeat(1000))
    await symlink(target, log)
    await assert.rejects(boundLog(log, { limit: 10, keep: 5 }), /not a plain file/)
    assert.equal((await readFile(target, 'utf8')).length, 1000)
  })

  it('a failing .1 write leaves no temporary file', async () => {
    await writeFile(log, Array.from({ length: 100 }, (_, i) => line(i + 1)).join(''))
    await mkdir(`${log}.1`)
    await assert.rejects(boundLog(log, { limit: 500, keep: 300 }))
    assert.deepEqual((await readdir(dir)).sort(), ['prowlet.log', 'prowlet.log.1'])
  })

  it('rejects when .1 cannot be written, and leaves the log whole', async () => {
    const text = Array.from({ length: 100 }, (_, i) => line(i + 1)).join('')
    await writeFile(log, text)
    await mkdir(`${log}.1`)
    await assert.rejects(boundLog(log, { limit: 500, keep: 300 }))
    assert.equal(await readFile(log, 'utf8'), text)
  })
})
