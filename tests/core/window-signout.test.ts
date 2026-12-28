// `prowlet window sign-out`: it replaces the token file with a new private token, says so in one sentence, and a
// service that keeps a cookie signed with the old token refuses it within a second. Run over real files in a
// temporary folder, with the real handler and the real token reader.

import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { resolveConfig } from '../../src/core/config.js'
import { SIGNED_OUT_SENTENCE } from '../../src/core/command-window-signout.js'
import { SESSION_COOKIE, TOKEN_RECHECK_MS, createLocalApi } from '../../src/core/localApi.js'
import type { LocalApiRequest } from '../../src/core/localApi.js'
import type { Ports } from '../../src/core/ports.js'
import { nodeFiles } from '../../src/ports/files.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { WINDOW_TOKEN_NAME, nodeWindow } from '../../src/ports/window.js'
import { NO_NOTES, FAKE_PAGES, NO_ACTIONS, fakePorts, fakeSetup, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const PORT = 4321

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-signout-'))
  await chmod(dir, 0o700)
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function portsOver(): Ports {
  const base = fakePorts()
  const window = nodeWindow({ folder: dir, files: nodeFiles })
  return {
    ...base,
    window: { ...base.window, randomId: window.randomId },
    app: { ...base.app, paths: { ...base.app.paths, folder: dir } },
    setup: fakeSetup({ files: nodeFiles }),
  }
}

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(args, { out: (t) => out.push(t), err: (t) => err.push(t) }, portsOver(), {
    version: '0',
  })
  return { code, out: out.join(''), err: err.join('') }
}

describe('prowlet window sign-out', () => {
  it('replaces the token with a new private one, atomically, and says the fixed sentence', async () => {
    const before = await nodeWindow({ folder: dir, files: nodeFiles }).token()
    const answer = await run('window', 'sign-out')
    assert.equal(answer.code, 0)
    assert.equal(answer.out, `${SIGNED_OUT_SENTENCE}\n`)
    assert.equal(
      SIGNED_OUT_SENTENCE,
      'Signed every PRowlet window out; run prowlet open to open one again.',
    )
    const after = (await readFile(join(dir, WINDOW_TOKEN_NAME), 'utf8')).trim()
    assert.match(after, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(after, before)
    assert.equal((await stat(join(dir, WINDOW_TOKEN_NAME))).mode & 0o777, 0o600)
    assert.deepEqual(await readdir(dir), [WINDOW_TOKEN_NAME], 'no temporary file is left')
  })

  it('makes a token that is private even when the old file was open to others', async () => {
    await writeFile(join(dir, WINDOW_TOKEN_NAME), 'x'.repeat(43), { mode: 0o644 })
    await chmod(join(dir, WINDOW_TOKEN_NAME), 0o644)
    assert.equal((await run('window', 'sign-out')).code, 0)
    assert.equal((await stat(join(dir, WINDOW_TOKEN_NAME))).mode & 0o777, 0o600)
  })

  it('writes a new private token when there is none, and says the same sentence', async () => {
    const answer = await run('window', 'sign-out')
    assert.equal(answer.code, 0)
    assert.equal(answer.out, `${SIGNED_OUT_SENTENCE}\n`)
    assert.match(await readFile(join(dir, WINDOW_TOKEN_NAME), 'utf8'), /^[A-Za-z0-9_-]{43}$/)
    assert.equal((await stat(join(dir, WINDOW_TOKEN_NAME))).mode & 0o777, 0o600)
    assert.deepEqual(await readdir(dir), [WINDOW_TOKEN_NAME])
  })

  it('is a usage error with anything but exactly sign-out', async () => {
    for (const args of [['window'], ['window', 'sign-in'], ['window', 'sign-out', 'now']]) {
      const answer = await run(...args)
      assert.equal(answer.code, 2, args.join(' '))
    }
  })

  it('ends the cookie a running handler holds within a second, and `prowlet open` then works with the new token', async () => {
    const window = nodeWindow({ folder: dir, files: nodeFiles })
    const token = await window.token()
    const store = await openWatchStore(':memory:')
    try {
      const resolved = resolveConfig('[github]\naccount = "octo-owner"\n', 'UTC')
      assert.ok(resolved.ok)
      const clock = fixedClock(T0)
      const handle = createLocalApi({
        version: '1.0.0',
        notes: NO_NOTES,
        token,
        safeEqual: window.safeEqual,
        sessionMac: window.sessionMac,
        readToken: window.readToken,
        randomId: window.randomId,
        hmac: window.hmac,
        pages: FAKE_PAGES,
        read: () => ({ config: resolved.config, store }),
        lock: {
          inspect: () => Promise.resolve({ held: true as const, pid: 1 }),
          acquire: () => Promise.reject(new Error('no')),
        },
        clock,
        actions: NO_ACTIONS,
        refused: () => undefined,
      })
      const get = (over: Partial<LocalApiRequest>): Promise<{ status: number }> =>
        handle({
          method: 'GET',
          target: '/api/health',
          peer: '127.0.0.1',
          port: PORT,
          host: `127.0.0.1:${PORT}`,
          origin: undefined,
          cookie: undefined,
          secFetchSite: undefined,
          fetchMetadata: false,
          authorization: undefined,
          body: () => Promise.resolve(null),
          ...over,
        })
      const minted = await get({
        method: 'POST',
        target: '/api/code',
        authorization: `Bearer ${token}`,
      })
      assert.equal(minted.status, 200)
      const code = (JSON.parse((minted as unknown as { body: string }).body) as { code: string })
        .code
      const redeemed = (await handle({
        method: 'POST',
        target: '/open',
        peer: '127.0.0.1',
        port: PORT,
        host: `127.0.0.1:${PORT}`,
        origin: 'null',
        cookie: undefined,
        secFetchSite: 'cross-site',
        secFetchMode: 'navigate',
        secFetchDest: 'document',
        fetchMetadata: true,
        contentType: 'application/x-www-form-urlencoded',
        authorization: undefined,
        body: () => Promise.resolve(`code=${code}`),
      })) as { setCookie?: string }
      const cookie = (redeemed.setCookie ?? '').split(';')[0] as string
      assert.ok(cookie.startsWith(`${SESSION_COOKIE}=v1.`))
      assert.equal((await get({ cookie })).status, 200)

      assert.equal((await run('window', 'sign-out')).code, 0)
      const fresh = (await readFile(join(dir, WINDOW_TOKEN_NAME), 'utf8')).trim()
      clock.set(T0 + TOKEN_RECHECK_MS)
      assert.equal((await get({ cookie })).status, 403)
      const again = await get({
        method: 'POST',
        target: '/api/code',
        authorization: `Bearer ${fresh}`,
      })
      assert.equal(again.status, 200)
    } finally {
      store.close()
    }
  })
})
