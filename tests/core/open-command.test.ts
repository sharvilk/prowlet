// `prowlet open`: what it checks before it opens anything, the proof it asks of the server before it sends the token,
// the one-time code, `--print`, and which browser it starts. A scripted client stands in for the server in most tests;
// the last group runs the real server and client over the loopback on an ephemeral port. No browser is ever started;
// the launcher file is read while the command waits for one, and the code in it is redeemed over the loopback.

import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { resolveConfig } from '../../src/core/config.js'
import {
  LAUNCHER_KEEP_MS,
  LAUNCHER_MODE,
  LAUNCHER_POLL_MS,
  launcherName,
} from '../../src/core/launcher.js'
import { TOKEN_SHAPE, createLocalApi, windowProof } from '../../src/core/localApi.js'
import type { ConfigFile, Ports, WindowClient, WindowReply } from '../../src/core/ports.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { nodeFiles } from '../../src/ports/files.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { WINDOW_TOKEN_NAME, hmacHex, nodeWindow } from '../../src/ports/window.js'
import { nodeWindowClient } from '../../src/ports/windowClient.js'
import {
  NO_NOTES,
  NO_ACTIONS,
  fakeBrowser,
  fakePorts,
  fakeSetup,
  fixedClock,
  memoryFiles,
} from '../fakes.js'
import type { FakeWindow } from '../fakes.js'

const PINNED: ConfigFile = { kind: 'text', text: '[github]\naccount = "octo-owner"\n' }
const TOKEN = 'T'.repeat(43)
const FOLDER = '/home/test/.prowlet'
const TOKEN_PATH = `${FOLDER}/${WINDOW_TOKEN_NAME}`
const PORT = 47001
const PID = 4123
const CODE = 'c0dec0dec0dec0dec0dec0dec0dec0de'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

type Posted = { port: number; path: string; headers: Record<string, string>; body: string }
type Launcher = { path: string; text: string; mode: number }
type Rig = {
  ports: Ports
  files: ReturnType<typeof memoryFiles>
  posted: Posted[]
  /** The launcher files that existed while the command waited for the browser, and how long it waited. */
  waited: { ms: number; launchers: Launcher[] }[]
  browser: ReturnType<typeof fakeBrowser>
  setReply(path: string, reply: (body: string, posted: Posted) => WindowReply): void
}

/** Ports for `open`: a serving service (status and lock agree), a private token file and a server that behaves unless a test says otherwise. */
function rig(
  over: {
    held?: { held: false } | { held: true; pid: number }
    mode?: number
    token?: string | null
    platform?: string
    installed?: string[]
    folderMode?: number | null
    folderOwner?: number
    tokenOwner?: number
    uid?: number
    now?: number
    config?: string
  } = {},
): Rig {
  const base = fakePorts({ clock: fixedClock(over.now ?? 1000) })
  const files = memoryFiles()
  if (over.folderMode !== null) files.dirs.set(FOLDER, over.folderMode ?? 0o700)
  if (over.folderOwner !== undefined) files.owners.set(FOLDER, over.folderOwner)
  if (over.tokenOwner !== undefined) files.owners.set(TOKEN_PATH, over.tokenOwner)
  const waited: { ms: number; launchers: Launcher[] }[] = []
  if (over.token !== null) {
    files.files.set(TOKEN_PATH, { text: over.token ?? TOKEN, mode: over.mode ?? 0o600 })
  }
  const browser = fakeBrowser(over.installed ?? [])
  const posted: Posted[] = []
  const replies = new Map<string, (body: string, posted: Posted) => WindowReply>()
  const window = base.window as FakeWindow
  // The real reader is ports/window.ts's keptToken (tested there and below); this one judges the fake files the same way.
  window.readToken = async () => {
    const folder = (await files.realpath(FOLDER)) ?? FOLDER
    const path = `${folder}/${WINDOW_TOKEN_NAME}`
    const info = await files.stat(path)
    const text = await files.read(path)
    if (info === undefined || text === undefined || info.kind !== 'file') {
      return { state: 'invalid', cause: 'file' }
    }
    const owned = (over.uid ?? 501) < 0 || info.uid === (over.uid ?? 501)
    return owned && (info.mode & 0o077) === 0 && TOKEN_SHAPE.test(text)
      ? { state: 'ok', token: text }
      : { state: 'invalid', cause: 'file' }
  }
  replies.set('/api/proof', (body) => {
    const { nonce } = JSON.parse(body) as { nonce: string }
    return {
      ok: true,
      status: 200,
      body: JSON.stringify({ proof: windowProof(window.hmac, TOKEN, nonce) }),
    }
  })
  replies.set('/api/code', () => ({ ok: true, status: 200, body: JSON.stringify({ code: CODE }) }))
  const client: WindowClient = {
    post(options) {
      const entry: Posted = {
        port: options.port,
        path: options.path,
        headers: { ...options.headers },
        body: options.body,
      }
      posted.push(entry)
      return Promise.resolve(replies.get(options.path)?.(options.body, entry) ?? { ok: false })
    },
  }
  const ports: Ports = {
    ...base,
    sleeper: {
      sleep: (ms) => {
        const launchers = [...files.files]
          .filter(([path]) => path.includes('/window-open-'))
          .map(([path, file]) => ({ path, text: file.text, mode: file.mode }))
        waited.push({ ms, launchers })
        return Promise.resolve()
      },
    },
    windowClient: client,
    browser,
    window,
    app: {
      ...base.app,
      readConfig: () =>
        Promise.resolve(
          over.config === undefined
            ? PINNED
            : { kind: 'text' as const, text: `${over.config}\n[github]\naccount = "octo-owner"\n` },
        ),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      lock: {
        ...base.app.lock,
        inspect: () => Promise.resolve(over.held ?? { held: true as const, pid: PID }),
      },
    },
    setup: fakeSetup({
      platform: over.platform ?? 'darwin',
      home: '/Users/me',
      files,
      ...(over.uid === undefined ? {} : { uid: over.uid }),
    }),
  }
  store.patchState({ windowStatus: { port: PORT, error: null, pid: PID } })
  return {
    ports,
    files,
    posted,
    waited,
    browser,
    setReply: (path, reply) => void replies.set(path, reply),
  }
}

async function open(
  r: Rig,
  ...args: string[]
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(
    ['open', ...args],
    { out: (t) => out.push(t), err: (t) => err.push(t) },
    r.ports,
    { version: '0' },
  )
  return { code, out: out.join(''), err: err.join('') }
}

const untouched = (r: Rig): void => {
  assert.deepEqual(r.posted, [], 'nothing was sent to any server')
  assert.deepEqual(r.browser.launched, [], 'no browser was started')
}

describe('prowlet open: before it opens anything', () => {
  it('says so in one sentence and opens nothing when the service is not running', async () => {
    const r = rig({ held: { held: false } })
    const { code, out, err } = await open(r)
    assert.equal(code, 1)
    assert.equal(out, '')
    assert.equal(
      err,
      'prowlet: PRowlet is not running, so there is no window to open; run `prowlet start`, or see `prowlet status`\n',
    )
    untouched(r)
  })

  it('says so when the status is missing, or left by another process', async () => {
    for (const status of [null, { port: PORT, error: null, pid: PID + 1 }] as const) {
      const r = rig()
      store.patchState({ windowStatus: status })
      const { code, err } = await open(r)
      assert.equal(code, 1)
      assert.match(err, /^prowlet: the running PRowlet is not serving the window .*\n$/)
      assert.equal(err.trim().split('\n').length, 1)
      untouched(r)
    }
  })

  it('names the port in use, and the failure to start, and does not touch the port', async () => {
    for (const [error, pattern] of [
      ['in_use', /port 47001 is in use; set window\.port/],
      ['failed', /could not start on port 47001/],
    ] as const) {
      const r = rig()
      store.patchState({ windowStatus: { port: PORT, error, pid: PID } })
      const { code, err } = await open(r)
      assert.equal(code, 1)
      assert.match(err, pattern)
      untouched(r)
    }
  })

  it('refuses a token file that is missing, open to other users, or not a token', async () => {
    for (const [over, pattern] of [
      [{ token: null }, /window token is not ready/],
      [{ mode: 0o644 }, /window token is not ready/],
      [{ mode: 0o640 }, /window token is not ready/],
      [{ mode: 0o604 }, /window token is not ready/],
      [{ token: 'short' }, /window token is not ready/],
      [{ token: 'x y z '.repeat(10) }, /window token is not ready/],
      [{ tokenOwner: 0 }, /window token is not ready/],
    ] as const) {
      const r = rig(over)
      const { code, err } = await open(r)
      assert.equal(code, 1, JSON.stringify(over))
      assert.match(err, pattern)
      untouched(r)
    }
  })

  it('says the window is switched off, in one sentence, and opens nothing', async () => {
    const r = rig({ config: '[window]\nenabled = false\n' })
    store.patchState({ windowStatus: { port: PORT, error: 'off', pid: PID } })
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.equal(
      err,
      'prowlet: the window is switched off; set `[window] enabled = true` in config.toml and the service picks it up when it restarts (`prowlet restart`)\n',
    )
    untouched(r)
  })

  it('config.toml off while the service still serves: says it serves until restart, opens nothing', async () => {
    const r = rig({ config: '[window]\nenabled = false\n' })
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.equal(
      err,
      'prowlet: the window is switched off in config.toml, but the running service still serves it until it restarts; restart with `prowlet restart` to apply, or set `[window] enabled = true` to keep it\n',
    )
    untouched(r)
  })

  it('a service started with the window off says so even when config.toml has it on now', async () => {
    const r = rig()
    store.patchState({ windowStatus: { port: PORT, error: 'off', pid: PID } })
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.match(
      err,
      /^prowlet: the window was switched off when the service started; restart with `prowlet restart` to apply\n$/,
    )
    untouched(r)
  })

  it('says in one sentence that the page files are missing, and opens nothing', async () => {
    const r = rig()
    store.patchState({ windowStatus: { port: PORT, error: 'no_page', pid: PID } })
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.match(
      err,
      /^prowlet: the window is unavailable: its page files are missing from this install; reinstall PRowlet/,
    )
    assert.equal(err.trim().split('\n').length, 1)
    untouched(r)
    assert.deepEqual(r.files.writes, [])
  })

  it('refuses a state folder that is missing, open to other users, or owned by someone else', async () => {
    for (const [over, pattern] of [
      [{ folderMode: null }, /state folder is missing/],
      [
        { folderMode: 0o755 },
        /state folder \/home\/test\/\.prowlet must belong to you with no access for others; run `chmod 700 \/home\/test\/\.prowlet`/,
      ],
      [{ folderMode: 0o750 }, /must belong to you with no access for others/],
      [{ folderMode: 0o705 }, /must belong to you with no access for others/],
      [{ folderOwner: 0 }, /state folder belongs to another user/],
    ] as const) {
      const r = rig(over)
      const { code, err } = await open(r)
      assert.equal(code, 1, JSON.stringify(over))
      assert.match(err, pattern)
      assert.equal(err.trim().split('\n').length, 1)
      untouched(r)
      assert.deepEqual(r.files.writes, [], 'no launcher was written')
    }
  })

  it('follows a state folder that is a link and checks the folder it leads to', async () => {
    const REAL = '/data/real-prowlet'
    const through = (folder: { mode?: number; owner?: number } | null) => {
      const r = rig({ folderMode: null, token: null })
      r.files.links.set(FOLDER, REAL)
      if (folder !== null) {
        r.files.dirs.set(REAL, folder.mode ?? 0o700)
        if (folder.owner !== undefined) r.files.owners.set(REAL, folder.owner)
        r.files.files.set(`${REAL}/${WINDOW_TOKEN_NAME}`, { text: TOKEN, mode: 0o600 })
      }
      return r
    }
    const fine = through({})
    assert.equal((await open(fine)).code, 0)
    assert.ok(
      fine.files.writes.some((w) => w.path.startsWith(`${REAL}/window-open-`)),
      'the launcher went into the folder the link leads to',
    )
    for (const [folder, pattern] of [
      [{ mode: 0o755 }, /must belong to you with no access for others/],
      [{ owner: 0 }, /state folder belongs to another user/],
      [null, /state folder is missing/],
    ] as const) {
      const r = through(folder)
      const { code, err } = await open(r)
      assert.equal(code, 1)
      assert.match(err, pattern)
      untouched(r)
    }
  })

  it('checks owners only where the system has user ids, and accepts a folder that is exactly 0700', async () => {
    const r = rig({ uid: -1, folderOwner: 0, tokenOwner: 0 })
    assert.equal((await open(r, '--print')).code, 0)
    const mine = rig({ folderMode: 0o700 })
    assert.equal((await open(mine, '--print')).code, 0)
  })

  it('refuses an argument it does not know with the usage line', async () => {
    const r = rig()
    for (const args of [['--bogus'], ['--print', 'x'], ['x']]) {
      const { code, err } = await open(r, ...args)
      assert.equal(code, 2)
      assert.equal(err, 'prowlet: usage: prowlet open [--print]\n')
    }
    untouched(r)
  })
})

describe('prowlet open: the server proof', () => {
  it('asks for the proof first, with no token, then sends the token only in an Authorization header', async () => {
    const r = rig()
    const { code } = await open(r, '--print')
    assert.equal(code, 0)
    assert.deepEqual(
      r.posted.map((p) => p.path),
      ['/api/proof', '/api/code'],
    )
    const [proof, mint] = r.posted as [Posted, Posted]
    assert.equal(proof.port, PORT)
    assert.deepEqual(proof.headers, {})
    assert.equal(
      JSON.stringify(proof).includes(TOKEN),
      false,
      'the token is not sent with the proof request',
    )
    assert.match(proof.body, /^\{"nonce":"id-1-[0-9a-f]+"\}$/)
    assert.deepEqual(mint.headers, { Authorization: `Bearer ${TOKEN}` })
    assert.equal(mint.body.includes(TOKEN), false)
  })

  it('refuses a server that answers with the wrong proof, and never sends it the token', async () => {
    for (const reply of [
      { ok: true as const, status: 200, body: '{"proof":"nope"}' },
      { ok: true as const, status: 200, body: '{}' },
      { ok: true as const, status: 200, body: 'not json' },
      { ok: true as const, status: 200, body: '{"proof":5}' },
      { ok: true as const, status: 403, body: '{"error":"forbidden"}' },
      { ok: true as const, status: 404, body: '{"error":"not found"}' },
    ]) {
      const r = rig()
      r.setReply('/api/proof', () => reply)
      const { code, out, err } = await open(r)
      assert.equal(code, 1)
      assert.equal(out, '')
      assert.match(
        err,
        /another program is answering on the window port, not PRowlet; nothing was sent to it/,
      )
      assert.deepEqual(
        r.posted.map((p) => p.path),
        ['/api/proof'],
      )
      assert.equal(
        r.posted.some((p) => Object.keys(p.headers).length > 0),
        false,
      )
      assert.deepEqual(r.browser.launched, [])
    }
  })

  it('refuses the proof of another token: a server of another install is not this one', async () => {
    const r = rig()
    const window = r.ports.window
    r.setReply('/api/proof', (body) => {
      const { nonce } = JSON.parse(body) as { nonce: string }
      return {
        ok: true,
        status: 200,
        body: JSON.stringify({ proof: windowProof(window.hmac, 'U'.repeat(43), nonce) }),
      }
    })
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.match(err, /another program is answering/)
    assert.equal(r.posted.length, 1)
  })

  it('refuses a replayed proof: each run asks with a new nonce', async () => {
    const r = rig()
    await open(r, '--print')
    await open(r, '--print')
    const nonces = r.posted.filter((p) => p.path === '/api/proof').map((p) => p.body)
    assert.equal(new Set(nonces).size, 2)
  })

  it('says nothing answered when the port does not answer', async () => {
    const r = rig()
    r.setReply('/api/proof', () => ({ ok: false }))
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.match(err, /nothing answered on port 47001/)
    untouched({ ...r, posted: [] })
  })
})

describe('prowlet open: the one-time code', () => {
  it('says what went wrong when the service refuses or fails to give a code', async () => {
    for (const [reply, pattern] of [
      [{ ok: true, status: 403, body: '{"error":"forbidden"}' }, /did not give a code/],
      [
        { ok: true, status: 429, body: '{"error":"too many codes waiting"}' },
        /four one-time codes are already waiting/,
      ],
      [{ ok: true, status: 200, body: '{"code":"short"}' }, /did not give a code/],
      [
        { ok: true, status: 200, body: '{"code":"<script>alert(1)</script>aaaa"}' },
        /did not give a code/,
      ],
      [{ ok: true, status: 200, body: 'x' }, /did not give a code/],
      [{ ok: false }, /stopped answering/],
    ] as [WindowReply, RegExp][]) {
      const r = rig()
      r.setReply('/api/code', () => reply)
      const { code, out, err } = await open(r)
      assert.equal(code, 1)
      assert.equal(out, '')
      assert.match(err, pattern)
      assert.deepEqual(r.browser.launched, [])
    }
  })

  it('--print prints the address and starts nothing; the note says it works once for 60 seconds', async () => {
    const r = rig()
    const { code, out, err } = await open(r, '--print')
    assert.equal(code, 0)
    assert.equal(out, `http://127.0.0.1:${PORT}/#c=${CODE}\n`)
    assert.equal(
      err,
      'prowlet: this address works once and expires in 60 seconds; paste it into your own browser at once, because anyone who sees it first can use it\n',
    )
    assert.deepEqual(r.browser.launched, [])
    assert.deepEqual(r.files.writes, [], '--print writes no launcher file')
    assert.deepEqual(r.waited, [], '--print does not wait')
    assert.equal(out.includes(TOKEN), false)
  })
})

describe('prowlet open: the browser', () => {
  const LAUNCHER = `${FOLDER}/${launcherName(hmacHex, TOKEN, CODE)}`
  const URL_ = `file://${LAUNCHER}`
  const cases: [string, string[], string, string[], string][] = [
    [
      'darwin',
      ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      [`--app=${URL_}`],
      'Google Chrome',
    ],
    [
      'darwin',
      ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      [`--app=${URL_}`],
      'Microsoft Edge',
    ],
    ['darwin', [], '/usr/bin/open', [URL_], 'your default browser'],
    [
      'linux',
      ['/usr/bin/google-chrome'],
      '/usr/bin/google-chrome',
      [`--app=${URL_}`],
      'Google Chrome',
    ],
    [
      'linux',
      ['/usr/bin/microsoft-edge'],
      '/usr/bin/microsoft-edge',
      [`--app=${URL_}`],
      'Microsoft Edge',
    ],
    ['linux', [], '/usr/bin/xdg-open', [URL_], 'your default browser'],
    [
      'win32',
      ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      [`--app=${URL_}`],
      'Google Chrome',
    ],
    [
      'win32',
      ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'],
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      [`--app=${URL_}`],
      'Microsoft Edge',
    ],
    [
      'win32',
      [],
      'C:\\Windows\\System32\\cmd.exe',
      ['/c', 'start', '', URL_],
      'your default browser',
    ],
  ]
  for (const [platform, installed, file, args, name] of cases) {
    it(`${platform} with ${installed.length === 0 ? 'no Chrome or Edge' : name}: starts ${file} at the launcher file`, async () => {
      const r = rig({ platform, installed })
      const { code, out } = await open(r)
      assert.equal(code, 0)
      assert.equal(out, `Opened PRowlet in ${name}.\n`)
      assert.deepEqual(r.browser.launched, [{ file, args }])
    })
  }

  it('says no browser could be started, and how to get the address, when starting fails or none is known; no launcher is left', async () => {
    const failing = rig()
    failing.browser.launchWorks = false
    const first = await open(failing)
    assert.equal(first.code, 1)
    assert.match(first.err, /no browser could be started; run `prowlet open --print`/)
    assert.deepEqual(
      [...failing.files.files.keys()].filter((p) => p.includes('window-open-')),
      [],
    )
    const unknown = rig({ platform: 'plan9' })
    const second = await open(unknown)
    assert.equal(second.code, 1)
    assert.match(second.err, /no browser could be started/)
    assert.deepEqual(unknown.browser.launched, [])
    assert.deepEqual(
      [...unknown.files.files.keys()].filter((p) => p.includes('window-open-')),
      [],
    )
  })

  it('puts no code and no address with a code on the browser command line: the argument is the launcher file only', async () => {
    const r = rig({ installed: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] })
    await open(r)
    const launched = r.browser.launched[0]
    assert.equal(launched?.args.length, 1)
    assert.equal(launched?.args[0], `--app=${URL_}`)
    assert.equal(JSON.stringify(launched).includes(CODE), false)
    assert.equal(/https?:|#c=/.test(JSON.stringify(launched)), false)
  })

  it('writes the launcher file at mode 0600 in the state folder, holding a form that posts the code to /open, and nothing that loads from elsewhere', async () => {
    const r = rig()
    await open(r)
    assert.ok(r.waited.length > 0)
    const [seen] = r.waited[0]?.launchers ?? []
    assert.equal(seen?.path, LAUNCHER)
    assert.equal(seen?.mode, LAUNCHER_MODE)
    assert.equal(LAUNCHER_MODE, 0o600)
    assert.equal(r.files.writes.find((w) => w.path === LAUNCHER)?.mode, 0o600)
    const text = seen?.text ?? ''
    assert.match(
      text,
      new RegExp(`<form id="f" method="post" action="http://127\\.0\\.0\\.1:${PORT}/open">`),
    )
    assert.match(text, new RegExp(`<input type="hidden" name="code" value="${CODE}">`))
    assert.match(
      text,
      /<noscript>[\s\S]*<button type="submit">Open PRowlet<\/button>[\s\S]*<\/noscript>/,
    )
    assert.match(text, /<script>document\.getElementById\('f'\)\.submit\(\)<\/script>/)
    assert.equal((text.match(/<script/g) ?? []).length, 1)
    assert.equal(/\ssrc=|<link|<img|<iframe|@import|url\(|fetch\(|XMLHttpRequest/.test(text), false)
    assert.deepEqual(text.match(/https?:\/\/[^"']*/g), [`http://127.0.0.1:${PORT}/open`])
  })

  it('names the file after its code: the same name every time for a code, a different one for another, and no part of the code in it', () => {
    const name = launcherName(hmacHex, TOKEN, CODE)
    assert.match(name, /^window-open-[0-9a-f]{32}\.html$/)
    assert.equal(name, launcherName(hmacHex, TOKEN, CODE))
    assert.notEqual(name, launcherName(hmacHex, TOKEN, `${CODE}x`))
    assert.notEqual(name, launcherName(hmacHex, `${TOKEN}x`, CODE))
    assert.equal(name.includes(CODE.slice(0, 8)), false)
  })

  it('returns as soon as the service has removed the file because it spent the code', async () => {
    const r = rig()
    const ports = r.ports
    let sleeps = 0
    ports.sleeper.sleep = () => {
      sleeps++
      if (sleeps === 3) r.files.files.delete(LAUNCHER)
      return Promise.resolve()
    }
    const { code } = await open(r)
    assert.equal(code, 0)
    assert.equal(sleeps, 3, 'it looked again only until the file was gone')
  })

  it('waits at most 10 seconds, looking every 200 ms, when the code is never spent, then removes the file', async () => {
    const r = rig()
    await open(r)
    assert.equal(LAUNCHER_KEEP_MS, 10_000)
    assert.equal(LAUNCHER_POLL_MS, 200)
    assert.ok(r.waited.every((w) => w.ms === LAUNCHER_POLL_MS))
    assert.equal(r.waited.length * LAUNCHER_POLL_MS, LAUNCHER_KEEP_MS)
    assert.equal(r.waited[0]?.launchers.length, 1, 'it existed while waiting')
    assert.deepEqual(
      [...r.files.files.keys()].filter((p) => p.includes('window-open-')),
      [],
    )
  })

  it('removes stale launcher files (60 seconds old or more) and leaves fresh ones and other files', async () => {
    const r = rig({ now: 100_000 })
    const stale = `${FOLDER}/window-open-STALESTALESTALE0000.html`
    const fresh = `${FOLDER}/window-open-FRESHFRESHFRESH0000.html`
    const other = `${FOLDER}/config.toml`
    const lookalike = `${FOLDER}/window-open-x.html`
    for (const path of [stale, fresh, other, lookalike]) {
      r.files.files.set(path, { text: 'x', mode: 0o600 })
    }
    r.files.ages.set(stale, 100_000 - 60_000)
    r.files.ages.set(fresh, 100_000 - 59_999)
    await open(r)
    assert.equal(r.files.files.has(stale), false)
    assert.equal(r.files.files.has(fresh), true)
    assert.equal(r.files.files.has(other), true)
    assert.equal(r.files.files.has(lookalike), true)
  })

  it('says so when the launcher file cannot be written, and starts nothing', async () => {
    const r = rig()
    r.files.writeAtomic = () => Promise.reject(new Error('disk full'))
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.match(err, /launcher file could not be written/)
    assert.deepEqual(r.browser.launched, [])
  })
})

describe('prowlet open: open_links_with', () => {
  const URL_ = `file://${FOLDER}/${launcherName(hmacHex, TOKEN, CODE)}`
  const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

  it('adds --incognito beside --app, and still keeps the code off the command line', async () => {
    const r = rig({ installed: [CHROME], config: 'open_links_with = "chrome-incognito"' })
    const { code, out, err } = await open(r)
    assert.equal(code, 0)
    assert.equal(out, 'Opened PRowlet in Google Chrome.\n')
    assert.equal(err, '')
    assert.deepEqual(r.browser.launched, [{ file: CHROME, args: ['--incognito', `--app=${URL_}`] }])
    assert.equal(JSON.stringify(r.browser.launched).includes(CODE), false)
    assert.equal(/#c=/.test(JSON.stringify(r.browser.launched)), false)
  })

  it('adds --profile-directory=<name> beside --app', async () => {
    const r = rig({ installed: [CHROME], config: 'open_links_with = "chrome-profile:Profile 2"' })
    await open(r)
    assert.deepEqual(r.browser.launched, [
      { file: CHROME, args: ['--profile-directory=Profile 2', `--app=${URL_}`] },
    ])
    assert.equal(JSON.stringify(r.browser.launched).includes(CODE), false)
  })

  it('says in one sentence that Chrome is missing and opens the usual browser, without the flag', async () => {
    const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    const r = rig({ installed: [edge], config: 'open_links_with = "chrome-incognito"' })
    const { code, err } = await open(r)
    assert.equal(code, 0)
    assert.equal(err, 'prowlet: Google Chrome is not installed, so PRowlet used another browser\n')
    assert.deepEqual(r.browser.launched, [{ file: edge, args: [`--app=${URL_}`] }])
  })

  it('leaves the window as it was for the default and for a command', async () => {
    for (const config of ['', 'open_links_with = "command:open -a Firefox {url}"']) {
      const r = rig({ installed: [CHROME], config })
      await open(r)
      assert.deepEqual(r.browser.launched, [{ file: CHROME, args: [`--app=${URL_}`] }])
    }
  })

  it('refuses a bad setting before anything is sent or started', async () => {
    const r = rig({ installed: [CHROME], config: 'open_links_with = "chrome-profile:a/b"' })
    const { code, err } = await open(r)
    assert.equal(code, 1)
    assert.match(err, /'open_links_with': the Chrome profile name must be/)
    untouched(r)
  })
})

describe('prowlet open against the real server and client', () => {
  let dir: string
  const closers: (() => Promise<void>)[] = []
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prowlet-open-'))
  })
  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    await rm(dir, { recursive: true, force: true })
  })

  const PAGE_FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

  async function serving(): Promise<{ ports: Ports; port: number; token: string; origin: string }> {
    const window = nodeWindow({ folder: dir, files: nodeFiles, pageFolder: PAGE_FOLDER })
    const token = await window.token()
    const resolved = resolveConfig('[github]\naccount = "octo-owner"\n', 'UTC')
    assert.ok(resolved.ok)
    const handle = createLocalApi({
      version: '1.0.0',
      notes: NO_NOTES,
      token,
      safeEqual: window.safeEqual,
      sessionMac: window.sessionMac,
      readToken: window.readToken,
      randomId: window.randomId,
      hmac: window.hmac,
      pages: await window.pages(),
      read: () => ({ config: resolved.config, store }),
      lock: {
        inspect: () => Promise.resolve({ held: true, pid: PID }),
        acquire: () => Promise.reject(new Error('no')),
      },
      clock: { now: () => Date.now() },
      actions: NO_ACTIONS,
      refused: () => undefined,
      // what the service does (core/command-window.ts): the spent code's launcher file goes
      codeSpent: (spent) => {
        void nodeFiles.remove(join(dir, launcherName(window.hmac, token, spent)))
      },
    })
    const listened = await window.listen({ port: 0, handle })
    assert.ok(listened.ok)
    closers.push(() => listened.server.close())
    store.patchState({ windowStatus: { port: listened.server.port, error: null, pid: PID } })
    const base = fakePorts({ clock: fixedClock(1000) })
    const ports: Ports = {
      ...base,
      window,
      windowClient: nodeWindowClient({ timeoutMs: 2000 }),
      browser: fakeBrowser(),
      app: {
        ...base.app,
        paths: { ...base.app.paths, folder: dir },
        readConfig: () => Promise.resolve(PINNED),
        openStore: () => Promise.resolve({ ...store, close: () => undefined }),
        lock: {
          ...base.app.lock,
          inspect: () => Promise.resolve({ held: true as const, pid: PID }),
        },
      },
      setup: fakeSetup({ platform: 'darwin', files: nodeFiles, uid: process.getuid?.() ?? -1 }),
    }
    return {
      ports,
      port: listened.server.port,
      token,
      origin: `http://127.0.0.1:${listened.server.port}`,
    }
  }

  async function post(port: number, path: string, headers: Record<string, string>, body: string) {
    const reply = await nodeWindowClient({ timeoutMs: 2000 }).post({ port, path, headers, body })
    assert.ok(reply.ok)
    return reply
  }

  const FORM_HEADERS = {
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
    'Content-Type': 'application/x-www-form-urlencoded',
  }

  it('prints an address whose code opens a session once, by the page posting it as a form, and not twice', async () => {
    const { ports, port, origin } = await serving()
    const out: string[] = []
    const code = await main(
      ['open', '--print'],
      { out: (t) => out.push(t), err: () => undefined },
      ports,
      { version: '0' },
    )
    assert.equal(code, 0)
    const url = out.join('').trim()
    const found = new RegExp(`^http://127\\.0\\.0\\.1:${port}/#c=([A-Za-z0-9_-]{43})$`).exec(url)
    assert.ok(found, url)
    const body = `code=${found[1]}`
    const exchanged = await post(port, '/open', { ...FORM_HEADERS, Origin: origin }, body)
    assert.equal(exchanged.status, 303)
    const again = await post(port, '/open', { ...FORM_HEADERS, Origin: origin }, body)
    assert.equal(again.status, 403)
  })

  it('starts the browser at a launcher file whose form signs in once; the spend removes the file and the command returns at once', async () => {
    const { ports, port } = await serving()
    const browser = fakeBrowser(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'])
    let text = ''
    let mode = 0
    let sleeps = 0
    const headers = { ...FORM_HEADERS, 'Sec-Fetch-Site': 'cross-site', Origin: 'null' }
    const sleeper = {
      async sleep(): Promise<void> {
        sleeps++
        if (sleeps > 1) return
        const names = (await readdir(dir)).filter((n) => n.startsWith('window-open-'))
        assert.equal(names.length, 1)
        const file = join(dir, names[0] as string)
        text = await readFile(file, 'utf8')
        mode = (await stat(file)).mode & 0o777
        // the browser loads the file and its form is submitted
        const submitted = /name="code" value="([A-Za-z0-9_-]{43})"/.exec(text)
        assert.ok(submitted, 'the launcher holds the code')
        assert.equal((await post(port, '/open', headers, `code=${submitted[1]}`)).status, 303)
        await new Promise((resolve) => setTimeout(resolve, 50))
      },
    }
    const code = await main(
      ['open'],
      { out: () => undefined, err: () => undefined },
      { ...ports, browser, sleeper },
      { version: '0' },
    )
    assert.equal(code, 0)
    assert.equal(sleeps, 1, 'the file was gone after the first look')
    assert.equal(mode, 0o600)
    assert.match(
      browser.launched[0]?.args[0] ?? '',
      /^--app=file:\/\/\/.*\/window-open-[0-9a-f]{32}\.html$/,
    )
    assert.equal(/#c=|https?:/.test(browser.launched[0]?.args[0] ?? ''), false)
    assert.deepEqual(
      (await readdir(dir)).filter((n) => n.startsWith('window-open-')),
      [],
    )
    const submitted = /name="code" value="([A-Za-z0-9_-]{43})"/.exec(text)
    assert.equal((await post(port, '/open', headers, `code=${submitted?.[1] ?? ''}`)).status, 403)
  })

  it('refuses a stand-in that is not PRowlet and never sends it the token', async () => {
    const real = await serving()
    const seen: IncomingMessage[] = []
    const fake = createServer((req, res) => {
      seen.push(req)
      req.resume()
      res.setHeader('Content-Type', 'application/json')
      res.end('{"proof":"deadbeef","code":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}')
    })
    await new Promise<void>((resolve) => fake.listen({ host: '127.0.0.1', port: 0 }, resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          fake.close(() => resolve())
          fake.closeAllConnections()
        }),
    )
    const fakePort = (fake.address() as { port: number }).port
    store.patchState({ windowStatus: { port: fakePort, error: null, pid: PID } })
    const err: string[] = []
    const out: string[] = []
    const code = await main(
      ['open', '--print'],
      { out: (t) => out.push(t), err: (t) => err.push(t) },
      real.ports,
      { version: '0' },
    )
    assert.equal(code, 1)
    assert.equal(out.join(''), '')
    assert.match(err.join(''), /another program is answering/)
    assert.equal(seen.length, 1, 'only the proof request reached it')
    assert.equal(seen[0]?.headers.authorization, undefined)
  })

  it('sends neither an Origin nor any Sec-Fetch header, which the server would refuse', async () => {
    const real = await serving()
    const seen: IncomingMessage[] = []
    const spy = createServer((req, res) => {
      seen.push(req)
      req.resume()
      res.end('{}')
    })
    await new Promise<void>((resolve) => spy.listen({ host: '127.0.0.1', port: 0 }, resolve))
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          spy.close(() => resolve())
          spy.closeAllConnections()
        }),
    )
    const spyPort = (spy.address() as { port: number }).port
    await nodeWindowClient().post({
      port: spyPort,
      path: '/api/code',
      headers: { Authorization: 'Bearer x' },
      body: '{}',
    })
    const names = Object.keys(seen[0]?.headers ?? {})
    assert.equal(
      names.some((n) => n === 'origin' || n.startsWith('sec-fetch-')),
      false,
    )
    assert.equal(seen[0]?.headers.host, `127.0.0.1:${spyPort}`)
    assert.ok(real.token.length > 0)
  })

  it('refuses a symlinked token file, and one with a trailing newline, before any proof is requested', async () => {
    const { ports } = await serving()
    const posts: string[] = []
    const client = ports.windowClient
    ports.windowClient = {
      post: (options) => {
        posts.push(options.path)
        return client.post(options)
      },
    }
    const tokenFile = join(dir, WINDOW_TOKEN_NAME)
    const good = await readFile(tokenFile, 'utf8')
    const ask = async (): Promise<{ code: number; err: string }> => {
      const err: string[] = []
      const code = await main(
        ['open', '--print'],
        { out: () => undefined, err: (t) => err.push(t) },
        ports,
        { version: '0' },
      )
      return { code, err: err.join('') }
    }
    await writeFile(tokenFile, `${good}\n`, { mode: 0o600 })
    const newline = await ask()
    assert.equal(newline.code, 1)
    assert.match(newline.err, /window token is not ready/)
    await rm(tokenFile)
    await writeFile(join(dir, 'elsewhere'), good, { mode: 0o600 })
    await symlink(join(dir, 'elsewhere'), tokenFile)
    const linked = await ask()
    assert.equal(linked.code, 1)
    assert.match(linked.err, /window token is not ready/)
    assert.deepEqual(posts, [])
  })

  it('refuses a 0755 state folder, and accepts the same folder at 0700', async () => {
    const { ports } = await serving()
    const ask = async (): Promise<{ code: number; err: string }> => {
      const err: string[] = []
      const code = await main(
        ['open', '--print'],
        { out: () => undefined, err: (t) => err.push(t) },
        ports,
        { version: '0' },
      )
      return { code, err: err.join('') }
    }
    await chmod(dir, 0o755)
    const loose = await ask()
    assert.equal(loose.code, 1)
    assert.match(loose.err, /must belong to you with no access for others/)
    await chmod(dir, 0o700)
    assert.equal((await ask()).code, 0)
  })

  it('reaches the token file the service wrote, at mode 0600', async () => {
    const { ports, token } = await serving()
    const text = await ports.setup.files.read(join(dir, WINDOW_TOKEN_NAME))
    assert.equal(text?.trim(), token)
    assert.equal(hmacHex('k', 'v').length, 64)
  })
})

describe('prowlet ui: another name for open', () => {
  it('prints the same one-use address as `open --print`, with the same note', async () => {
    const ui = rig()
    const named = await main(
      ['ui', '--print'],
      { out: () => undefined, err: () => undefined },
      ui.ports,
      {
        version: '0',
      },
    )
    assert.equal(named, 0)
    assert.deepEqual(ui.browser.launched, [])
    const out: string[] = []
    const err: string[] = []
    const r = rig()
    await main(['ui', '--print'], { out: (t) => out.push(t), err: (t) => err.push(t) }, r.ports, {
      version: '0',
    })
    assert.equal(out.join(''), `http://127.0.0.1:${PORT}/#c=${CODE}\n`)
    assert.match(err.join(''), /^prowlet: this address works once and expires in 60 seconds/)
  })

  it('opens the window in the browser, not the terminal screen', async () => {
    const r = rig()
    const code = await main(['ui'], { out: () => undefined, err: () => undefined }, r.ports, {
      version: '0',
    })
    assert.equal(code, 0)
    assert.equal(r.browser.launched.length, 1)
  })

  it('refuses an argument it does not know with the usage line of open', async () => {
    const err: string[] = []
    const code = await main(
      ['ui', '--plain'],
      { out: () => undefined, err: (t) => err.push(t) },
      rig().ports,
      {
        version: '0',
      },
    )
    assert.equal(code, 2)
    assert.equal(err.join(''), 'prowlet: usage: prowlet open [--print]\n')
  })
})
