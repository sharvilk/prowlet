// The local API over a real server on an ephemeral port of 127.0.0.1: the guards on the wire, the headers, no CORS,
// the token file and its mode, the port in use, stop closing the server, and the size, time and connection limits.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { createServer, connect } from 'node:net'
import type { Socket } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createServer as createHttpServer } from 'node:http'

import { resolveConfig } from '../../src/core/config.js'
import {
  MAX_CONNECTIONS,
  MAX_SESSION_BODY_BYTES,
  SESSION_COOKIE,
  createLocalApi,
} from '../../src/core/localApi.js'
import type { LocalApiHandle, LocalApiRequest } from '../../src/core/localApi.js'
import type { WindowServer } from '../../src/core/ports.js'
import { nodeFiles } from '../../src/ports/files.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import {
  WINDOW_TOKEN_NAME,
  loadToken,
  nodeWindow,
  requestListener,
  safeEqual,
} from '../../src/ports/window.js'

let dir: string
let servers: WindowServer[]
let sockets: Socket[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'prowlet-window-'))
  servers = []
  sockets = []
})
afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  for (const server of servers) await server.close()
  await rm(dir, { recursive: true, force: true })
})

type Answer = { status: number; headers: IncomingHttpHeaders; body: string }

function call(
  port: number,
  options: {
    method?: string
    path: string
    headers?: Record<string, string>
    body?: string
    host?: string | null
  },
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...options.headers }
    if (options.host !== null) headers['Host'] = options.host ?? `127.0.0.1:${port}`
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers,
        setHost: false,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString(),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

async function serve(): Promise<{ port: number; token: string }> {
  const files = nodeFiles
  const window = nodeWindow({ folder: dir, files })
  const token = await window.token()
  const store = await openWatchStore(':memory:')
  const resolved = resolveConfig('[github]\naccount = "octo-owner"\n', 'UTC')
  assert.ok(resolved.ok)
  const handle = createLocalApi({
    token,
    safeEqual: window.safeEqual,
    read: () => ({ config: resolved.config, store }),
    lock: {
      inspect: () => Promise.resolve({ held: true, pid: 1 }),
      acquire: () => Promise.reject(new Error('no')),
    },
    clock: { now: () => Date.parse('2026-11-25T21:00:00Z') },
    refused: () => undefined,
  })
  const listened = await window.listen({ port: 0, handle })
  assert.ok(listened.ok)
  servers.push({
    port: listened.server.port,
    close: async () => {
      await listened.server.close()
      store.close()
    },
  })
  return { port: listened.server.port, token }
}

const sessionBody = (token: string): string => JSON.stringify({ token })

describe('the server on the wire', () => {
  it('swaps the token for a cookie, then serves every endpoint with fixed headers and no CORS', async () => {
    const { port, token } = await serve()
    const origin = `http://127.0.0.1:${port}`
    const posted = await call(port, {
      method: 'POST',
      path: '/api/session',
      headers: { Origin: origin },
      body: sessionBody(token),
    })
    assert.equal(posted.status, 200)
    assert.equal(posted.body, '{"ok":true}')
    const setCookie = posted.headers['set-cookie']?.[0] ?? ''
    assert.equal(setCookie, `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`)
    const cookie = setCookie.split(';')[0] as string

    const answers: Answer[] = [posted]
    for (const path of [
      '/api/health',
      '/api/inbox',
      '/api/usage',
      '/api/activity',
      '/api/pull/acme/api/1',
      '/api/nothing',
    ]) {
      answers.push(await call(port, { path, headers: { Cookie: cookie } }))
    }
    assert.deepEqual(
      answers.map((a) => a.status),
      [200, 200, 200, 200, 200, 200, 404],
    )
    answers.push(await call(port, { path: '/api/health' }))
    answers.push(await call(port, { path: '/api/health', host: 'evil.example' }))
    answers.push(
      await call(port, {
        method: 'OPTIONS',
        path: '/api/health',
        headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'GET' },
      }),
    )
    answers.push(
      await call(port, {
        path: '/api/health',
        headers: { Cookie: cookie, Origin: 'http://evil.example' },
      }),
    )
    for (const answer of answers) {
      assert.equal(answer.headers['content-type'], 'application/json')
      assert.equal(answer.headers['cache-control'], 'no-store')
      assert.equal(answer.headers['x-content-type-options'], 'nosniff')
      assert.deepEqual(
        Object.keys(answer.headers).filter((name) => name.startsWith('access-control-')),
        [],
      )
      assert.equal(Number(answer.headers['content-length']), Buffer.byteLength(answer.body))
      JSON.parse(answer.body)
    }
  })

  it('refuses a missing cookie, a wrong token, a bad Host and a bad Origin with the fixed 403', async () => {
    const { port, token } = await serve()
    const origin = `http://127.0.0.1:${port}`
    const refused = [
      await call(port, { path: '/api/inbox' }),
      await call(port, {
        path: '/api/inbox',
        headers: { Cookie: `${SESSION_COOKIE}=${'x'.repeat(43)}` },
      }),
      await call(port, {
        method: 'POST',
        path: '/api/session',
        headers: { Origin: origin },
        body: sessionBody('wrong'),
      }),
      await call(port, {
        path: '/api/inbox',
        headers: { Cookie: `${SESSION_COOKIE}=${token}` },
        host: 'evil.example',
      }),
      await call(port, {
        path: '/api/inbox',
        headers: { Cookie: `${SESSION_COOKIE}=${token}` },
        host: `127.0.0.1.evil:${port}`,
      }),
      await call(port, { method: 'POST', path: '/api/session', body: sessionBody(token) }),
      await call(port, {
        method: 'POST',
        path: '/api/session',
        headers: { Origin: 'http://evil.example' },
        body: sessionBody(token),
      }),
    ]
    for (const answer of refused) {
      assert.equal(answer.status, 403)
      assert.equal(answer.body, '{"error":"forbidden"}')
      assert.equal(answer.headers['set-cookie'], undefined)
    }
  })

  it('does not answer a request with no Host header', async () => {
    const { port, token } = await serve()
    const answer = await call(port, {
      path: '/api/health',
      headers: { Cookie: `${SESSION_COOKIE}=${token}` },
      host: null,
    })
    assert.notEqual(answer.status, 200)
    assert.equal(answer.body.includes('service'), false)
  })

  it('listens on 127.0.0.1 only: no other address of this machine connects', async () => {
    const { port } = await serve()
    const others = Object.values(networkInterfaces())
      .flat()
      .filter((i) => i !== undefined && i.family === 'IPv4' && !i.internal)
    if (others.length === 0) return // no network interface to try; the loopback-only bind is also in `listen`
    for (const other of others) {
      const refused = await new Promise<boolean>((resolve) => {
        const socket = connect({ host: other?.address as string, port })
        sockets.push(socket)
        socket.on('connect', () => resolve(false))
        socket.on('error', () => resolve(true))
      })
      assert.equal(refused, true)
    }
  })
})

describe('the peer address', () => {
  it('is read from the socket: a connection from another address gets the 403 and nothing else', async () => {
    const seen: LocalApiRequest[] = []
    const handle: LocalApiHandle = (request) => {
      seen.push(request)
      return Promise.resolve({ status: 200, body: '{}' })
    }
    const head: { status?: number; body?: string } = {}
    const answerTo = (): ServerResponse => {
      const sent = { done: false }
      return {
        get headersSent() {
          return sent.done
        },
        writeHead(status: number) {
          head.status = status
          sent.done = true
        },
        end(body: string) {
          head.body = body
        },
      } as unknown as ServerResponse
    }
    const request = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: '/api/health',
      headers: { host: '127.0.0.1:4000', cookie: `${SESSION_COOKIE}=${'T'.repeat(43)}` },
      socket: { remoteAddress: '203.0.113.9', localPort: 4000 },
    }) as unknown as IncomingMessage
    const real = createLocalApi({
      token: 'T'.repeat(43),
      safeEqual,
      read: () => {
        throw new Error('a refused request reads nothing')
      },
      lock: {
        inspect: () => Promise.reject(new Error('no')),
        acquire: () => Promise.reject(new Error('no')),
      },
      clock: { now: () => 0 },
      refused: () => undefined,
    })
    requestListener(real)(request, answerTo())
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(head.status, 403)
    assert.equal(head.body, '{"error":"forbidden"}')
    requestListener(handle)(request, answerTo())
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(seen[0]?.peer, '203.0.113.9')
    assert.equal(seen[0]?.port, 4000)
  })
})

describe('the token file', () => {
  const path = (): string => join(dir, 'state', WINDOW_TOKEN_NAME)

  it('is made on first use: 43 base64url characters, mode 0600, in a 0700 folder', async () => {
    const folder = join(dir, 'state')
    const token = await loadToken(folder, nodeFiles)
    assert.match(token, /^[A-Za-z0-9_-]{43}$/)
    assert.equal((await stat(path())).mode & 0o777, 0o600)
    assert.equal((await stat(folder)).mode & 0o777, 0o700)
    assert.equal((await readFile(path(), 'utf8')).trim(), token)
  })

  it('is kept: the same token on the next start', async () => {
    const folder = join(dir, 'state')
    assert.equal(await loadToken(folder, nodeFiles), await loadToken(folder, nodeFiles))
  })

  it('is replaced, not trusted, when it is readable by others or holds something else', async () => {
    const folder = join(dir, 'state')
    const first = await loadToken(folder, nodeFiles)
    await chmod(path(), 0o644)
    const second = await loadToken(folder, nodeFiles)
    assert.notEqual(second, first)
    assert.equal((await stat(path())).mode & 0o777, 0o600)
    await writeFile(path(), 'short', { mode: 0o600 })
    const third = await loadToken(folder, nodeFiles)
    assert.match(third, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(third, second)
  })

  it('is different on every install', async () => {
    const a = await loadToken(join(dir, 'a'), nodeFiles)
    const b = await loadToken(join(dir, 'b'), nodeFiles)
    assert.notEqual(a, b)
  })
})

describe('safeEqual', () => {
  it('is equal for the same text only, whatever the lengths', () => {
    assert.equal(safeEqual('abc', 'abc'), true)
    assert.equal(safeEqual('abc', 'abd'), false)
    assert.equal(safeEqual('abc', 'abcd'), false)
    assert.equal(safeEqual('', 'a'), false)
    assert.equal(safeEqual('', ''), true)
  })
})

describe('the port', () => {
  it('in use: the second server says so and the first keeps serving', async () => {
    const first = await serve()
    const window = nodeWindow({ folder: dir, files: nodeFiles })
    const second = await window.listen({
      port: first.port,
      handle: () => Promise.resolve({ status: 200, body: '{}' }),
    })
    assert.deepEqual(second, { ok: false, reason: 'in_use' })
    const answer = await call(first.port, { path: '/api/health' })
    assert.equal(answer.status, 403)
  })

  it('held by a program that is not PRowlet: in use too', async () => {
    const holder = createServer()
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))
    const port = (holder.address() as { port: number }).port
    try {
      const window = nodeWindow({ folder: dir, files: nodeFiles })
      const result = await window.listen({
        port,
        handle: () => Promise.resolve({ status: 200, body: '{}' }),
      })
      assert.deepEqual(result, { ok: false, reason: 'in_use' })
    } finally {
      await new Promise((resolve) => holder.close(resolve))
    }
  })

  it('cannot be bound: failed, not in use', async () => {
    const window = nodeWindow({ folder: dir, files: nodeFiles })
    const result = await window.listen({
      port: 1,
      handle: () => Promise.resolve({ status: 200, body: '{}' }),
    })
    // A port below 1024 is refused to an ordinary user; as root it would bind, so only the shape is fixed.
    if (!result.ok) assert.equal(result.reason, 'failed')
    else await result.server.close()
  })
})

describe('stop', () => {
  it('closes the server: the port no longer answers, and an idle connection does not hold it open', async () => {
    const window = nodeWindow({ folder: dir, files: nodeFiles })
    const listened = await window.listen({
      port: 0,
      handle: () => Promise.resolve({ status: 200, body: '{}' }),
    })
    assert.ok(listened.ok)
    const { port } = listened.server
    const idle = connect({ host: '127.0.0.1', port })
    idle.on('error', () => undefined)
    sockets.push(idle)
    await new Promise((resolve) => idle.on('connect', resolve))
    await listened.server.close()
    const refused = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port })
      sockets.push(socket)
      socket.on('connect', () => resolve(false))
      socket.on('error', () => resolve(true))
    })
    assert.equal(refused, true)
    await new Promise((resolve) =>
      idle.destroyed ? resolve(undefined) : idle.on('close', resolve),
    )
  })
})

describe('the limits', () => {
  it('reads at most 1 KiB of a session body: a larger one is 413 and never reaches the token check', async () => {
    const { port, token } = await serve()
    const headers = { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' }
    const big = await call(port, {
      method: 'POST',
      path: '/api/session',
      headers,
      body: JSON.stringify({ token, pad: 'x'.repeat(MAX_SESSION_BODY_BYTES) }),
    })
    assert.equal(big.status, 413)
    assert.equal(big.body, '{"error":"request too large"}')
    assert.equal(big.headers['set-cookie'], undefined)
    const fits = await call(port, {
      method: 'POST',
      path: '/api/session',
      headers,
      body: sessionBody(token),
    })
    assert.equal(fits.status, 200)
  })

  it('answers 503 and drops the connection when a request outlives its time', async () => {
    const stuck: LocalApiHandle = () => new Promise(() => undefined)
    const server = createHttpServer(requestListener(stuck, 40))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const started = Date.now()
      const answer = await call(port, { path: '/api/health' })
      assert.equal(answer.status, 503)
      assert.equal(answer.body, '{"error":"timed out"}')
      assert.ok(Date.now() - started < 2000)
    } finally {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('drops a connection past the cap without answering it', async () => {
    const { port } = await serve()
    for (let i = 0; i < MAX_CONNECTIONS; i++) {
      const socket = connect({ host: '127.0.0.1', port })
      sockets.push(socket)
      await new Promise((resolve) => socket.on('connect', resolve))
    }
    const extra = connect({ host: '127.0.0.1', port })
    sockets.push(extra)
    const dropped = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000)
      extra.on('close', () => {
        clearTimeout(timer)
        resolve(true)
      })
      extra.on('error', () => undefined)
    })
    assert.equal(dropped, true)
  })
})
