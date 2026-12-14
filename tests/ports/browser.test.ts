// The browser port: the minimal environment a browser is started with, that a file's presence and runnable bit are answered without
// starting anything, and that a program is started detached, by argument vector, with no shell. The program started is
// `node` itself running a tiny script, so no browser or other application is opened.

import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { BROWSER_ENV_NAMES, browserEnv, nodeBrowser } from '../../src/ports/browser.js'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('the browser environment', () => {
  it('keeps only the display and home variables, and leaves PRowlet and secret ones behind', () => {
    const env = browserEnv({
      HOME: '/home/me',
      DISPLAY: ':0',
      PATH: '/usr/bin',
      PROWLET_HOME: '/secret/place',
      GH_TOKEN: 'ghp_x',
      AWS_SECRET_ACCESS_KEY: 'x',
      WAYLAND_DISPLAY: '',
      SystemRoot: 'C:\\Windows',
    })
    assert.deepEqual(env, {
      HOME: '/home/me',
      DISPLAY: ':0',
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
    })
    assert.equal(
      BROWSER_ENV_NAMES.some((n) => /TOKEN|SECRET|PROWLET/i.test(n)),
      false,
    )
  })
})

describe('the browser port', () => {
  it('answers whether a file is there and can be run, without starting anything', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prowlet-browser-'))
    try {
      await writeFile(join(dir, 'plain'), 'x', { mode: 0o644 })
      await writeFile(join(dir, 'runnable'), 'x', { mode: 0o755 })
      await chmod(join(dir, 'plain'), 0o644)
      const browser = nodeBrowser({ env: {} })
      assert.equal(await browser.executable(join(dir, 'runnable')), true)
      assert.equal(await browser.executable(join(dir, 'plain')), false, 'present but not runnable')
      assert.equal(await browser.executable(join(dir, 'gone')), false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('starts a program by argument vector with only the minimal environment, and does not wait for it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prowlet-browser-'))
    try {
      const out = join(dir, 'seen.json')
      const script = join(dir, 'show.mjs')
      // The program writes beside the file and renames it into place, so the poll below never reads a file that exists
      // but is still empty.
      await writeFile(
        script,
        `import { renameSync, writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(`${out}.part`)}, JSON.stringify({ args: process.argv.slice(2), secret: process.env.SECRET_TOKEN ?? null, display: process.env.DISPLAY ?? null }))\nrenameSync(${JSON.stringify(`${out}.part`)}, ${JSON.stringify(out)})\n`,
      )
      const browser = nodeBrowser({
        env: { DISPLAY: ':7', PATH: process.env.PATH, SECRET_TOKEN: 'leak' },
      })
      const argument = '--app=http://127.0.0.1:1/#c=a b;$(touch x)&c'
      assert.equal(await browser.launch(process.execPath, [script, argument]), true)
      let text: string | undefined
      for (let i = 0; i < 100 && text === undefined; i++) {
        text = await readFile(out, 'utf8').catch(() => undefined)
        if (text === undefined) await wait(50)
      }
      assert.ok(text, 'the program ran')
      assert.deepEqual(JSON.parse(text), { args: [argument], secret: null, display: ':7' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('says false for a program that cannot be started', async () => {
    const browser = nodeBrowser({ env: {} })
    assert.equal(await browser.launch('/nonexistent/prowlet-browser', ['x']), false)
  })
})
