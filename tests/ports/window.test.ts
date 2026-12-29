// The local API over a real server on an ephemeral port of 127.0.0.1: the guards on the wire, the headers, no CORS,
// the token file and its mode, the port in use, stop closing the server, and the size, time and connection limits.

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { open as fsOpen } from 'node:fs/promises'
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { createServer, connect } from 'node:net'
import type { Socket } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { cp } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'

import { resolveConfig } from '../../src/core/config.js'
import {
  MAX_CONNECTIONS,
  MAX_FINDING_BODY_BYTES,
  MAX_SESSION_BODY_BYTES,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  FONT_FILES,
  FONT_LICENCES,
  PAGE_HEADERS,
  createLocalApi,
} from '../../src/core/localApi.js'
import type { LocalApiHandle, LocalApiRequest } from '../../src/core/localApi.js'
import type { WindowServer } from '../../src/core/ports.js'
import { nodeFiles } from '../../src/ports/files.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import {
  WINDOW_TOKEN_NAME,
  hmacHex,
  issueToken,
  hmacBase64Url,
  keptToken,
  randomId,
  nodeWindow,
  requestListener,
  safeEqual,
} from '../../src/ports/window.js'
import { NO_NOTES, NO_ACTIONS } from '../fakes.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const PAGE_FOLDER = join(ROOT, 'src', 'window')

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

type Answer = { status: number; headers: IncomingHttpHeaders; body: string; bytes: Buffer }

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
            bytes: Buffer.concat(chunks),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(options.body)
  })
}

async function serve(
  limitMs?: number,
  pageFolder: string = PAGE_FOLDER,
  now: () => number = () => Date.parse('2026-11-25T21:00:00Z'),
): Promise<{ port: number; token: string }> {
  const files = nodeFiles
  const window = nodeWindow({
    folder: dir,
    files,
    pageFolder,
    ...(limitMs === undefined ? {} : { limitMs }),
  })
  const token = await window.token()
  const store = await openWatchStore(':memory:')
  const resolved = resolveConfig('[github]\naccount = "octo-owner"\n', 'UTC')
  assert.ok(resolved.ok)
  const handle = createLocalApi({
    version: '1.0.0',
    notes: NO_NOTES,
    token,
    safeEqual: window.safeEqual,
    sessionMac: window.sessionMac,
    readToken: window.readToken,
    issueToken: window.issueToken,
    randomId: window.randomId,
    hmac: window.hmac,
    pages: await window.pages(),
    read: () => ({ config: resolved.config, store }),
    lock: {
      inspect: () => Promise.resolve({ held: true, pid: 1 }),
      acquire: () => Promise.reject(new Error('no')),
    },
    clock: { now },
    actions: NO_ACTIONS,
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

/** A one-time code, asked for the way `prowlet open` does: the token in a header, no Origin. */
async function codeFor(port: number, token: string): Promise<string> {
  const minted = await call(port, {
    method: 'POST',
    path: '/api/code',
    headers: { Authorization: `Bearer ${token}` },
    body: '{}',
  })
  assert.equal(minted.status, 200)
  return (JSON.parse(minted.body) as { code: string }).code
}

/**
 * What Chrome sent, measured against a scratch server for a form submitted by a file:// page (a launcher file) to
 * http://127.0.0.1:<port>/redeem, in headless Chrome 140-series on macOS:
 *   POST  Origin: null   Sec-Fetch-Site: cross-site   Sec-Fetch-Mode: navigate   Sec-Fetch-Dest: document
 *         Content-Type: application/x-www-form-urlencoded   no Referer
 *   the 303's Set-Cookie (HttpOnly; SameSite=Strict; Path=/) was stored, and the redirected GET / (also
 *   Sec-Fetch-Site: cross-site, mode navigate, dest document, no cookie) was followed by the page's own fetch with
 *   Sec-Fetch-Site: same-origin, mode cors, dest empty, which carried the cookie.
 */
const LAUNCHER_HEADERS = {
  Origin: 'null',
  'Sec-Fetch-Site': 'cross-site',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Dest': 'document',
  'Content-Type': 'application/x-www-form-urlencoded',
}

/** Redeems a fresh code the way the launcher file's form does. */
async function redeem(
  port: number,
  token: string,
  headers: Record<string, string> = {},
): Promise<Answer> {
  return call(port, {
    method: 'POST',
    path: '/open',
    headers: { ...LAUNCHER_HEADERS, ...headers },
    body: `code=${await codeFor(port, token)}`,
  })
}

describe('the server on the wire', () => {
  it('swaps a one-time code for a cookie, then serves every endpoint with fixed headers and no CORS', async () => {
    const { port, token } = await serve()
    const posted = await redeem(port, token)
    assert.equal(posted.status, 303)
    assert.equal(posted.headers['location'], '/')
    assert.equal(posted.body, '')
    assert.equal(posted.headers['cache-control'], 'no-store')
    const setCookie = posted.headers['set-cookie']?.[0] ?? ''
    assert.match(
      setCookie,
      new RegExp(
        `^${SESSION_COOKIE}=v1\\.[0-9]{13}\\.[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}$`,
      ),
    )
    assert.equal(setCookie.includes(token), false, 'the cookie is a signed session, not the token')
    const cookie = setCookie.split(';')[0] as string

    const answers: Answer[] = []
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
      [200, 200, 200, 200, 200, 404],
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
    const refused = [
      await call(port, { path: '/api/inbox' }),
      await call(port, {
        path: '/api/inbox',
        headers: { Cookie: `${SESSION_COOKIE}=${'x'.repeat(43)}` },
      }),
      await call(port, {
        method: 'POST',
        path: '/open',
        headers: LAUNCHER_HEADERS,
        body: 'code=wrong',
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
      await redeem(port, token, { Origin: 'http://evil.example' }),
      await redeem(port, token, { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }),
    ]
    for (const answer of refused.slice(0, 5)) {
      assert.equal(answer.status, 403)
      assert.equal(
        answer.body === '{"error":"forbidden"}' || /Open PRowlet again/.test(answer.body),
        true,
      )
      assert.equal(answer.headers['set-cookie'], undefined)
    }
    for (const answer of refused.slice(5)) {
      assert.equal(answer.status, 403)
      assert.equal(answer.body, '{"error":"forbidden"}')
      assert.equal(answer.headers['set-cookie'], undefined)
    }
  })

  it('accepts only 127.0.0.1:<port> as the Host: the localhost name gets the fixed 403', async () => {
    const { port, token } = await serve()
    const posted = await redeem(port, token)
    const cookie = (posted.headers['set-cookie']?.[0] ?? '').split(';')[0] as string
    const withHost = (host: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = connect({ host: '127.0.0.1', port })
        sockets.push(socket)
        let text = ''
        socket.on('data', (chunk) => (text += chunk.toString()))
        socket.on('close', () => resolve(text))
        socket.on('error', () => undefined)
        socket.write(
          `GET /api/health HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`,
        )
      })
    assert.match(await withHost(`127.0.0.1:${port}`), /^HTTP\/1\.1 200/)
    const text = await withHost(`localhost:${port}`)
    assert.match(text, /^HTTP\/1\.1 403/)
    assert.match(text, /\{"error":"forbidden"\}$/)
  })

  it('refuses a request with two Host headers, whatever order, with the fixed 403', async () => {
    const { port, token } = await serve()
    const posted = await redeem(port, token)
    const cookie = (posted.headers['set-cookie']?.[0] ?? '').split(';')[0] as string
    const raw = (hosts: string[]): Promise<string> =>
      new Promise((resolve) => {
        const socket = connect({ host: '127.0.0.1', port })
        sockets.push(socket)
        let text = ''
        socket.on('data', (chunk) => (text += chunk.toString()))
        socket.on('close', () => resolve(text))
        socket.on('error', () => undefined)
        socket.write(
          `GET /api/health HTTP/1.1\r\n${hosts.map((h) => `Host: ${h}\r\n`).join('')}Cookie: ${cookie}\r\nConnection: close\r\n\r\n`,
        )
      })
    const good = `127.0.0.1:${port}`
    assert.match(await raw([good]), /^HTTP\/1\.1 200/)
    for (const hosts of [
      [good, good],
      [good, 'evil.example'],
      ['evil.example', good],
    ]) {
      const text = await raw(hosts)
      assert.match(text, /^HTTP\/1\.1 403/)
      assert.match(text, /\{"error":"forbidden"\}$/)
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

describe('the launcher redeem on the wire', () => {
  it('redeems a code from a file page, follows the redirect to the page, and then reads the API with the cookie', async () => {
    const { port, token } = await serve()
    const redeemed = await redeem(port, token)
    assert.equal(redeemed.status, 303)
    const cookie = (redeemed.headers['set-cookie']?.[0] ?? '').split(';')[0] as string
    // The browser follows the 303 with a GET that is still cross-site and carries no cookie.
    const page = await call(port, {
      path: '/',
      headers: {
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Dest': 'document',
      },
    })
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'] ?? '', /^text\/html/)
    const data = await call(port, {
      path: '/api/health',
      headers: {
        Cookie: cookie,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      },
    })
    assert.equal(data.status, 200)
  })

  it('spends the code on the first redeem: the second is the signed-out page, 403, with no cookie', async () => {
    const { port, token } = await serve()
    const code = await codeFor(port, token)
    const body = `code=${code}`
    const first = await call(port, {
      method: 'POST',
      path: '/open',
      headers: LAUNCHER_HEADERS,
      body,
    })
    const second = await call(port, {
      method: 'POST',
      path: '/open',
      headers: LAUNCHER_HEADERS,
      body,
    })
    assert.equal(first.status, 303)
    assert.equal(second.status, 403)
    assert.match(second.body, /Open PRowlet again/)
    assert.match(second.headers['content-type'] ?? '', /^text\/html/)
    assert.equal(second.headers['set-cookie'], undefined)
    assert.equal(second.body.includes(code), false)
  })

  it('refuses a script request to /open: a cross-origin fetch carries an Origin that is not null', async () => {
    const { port, token } = await serve()
    const answer = await redeem(port, token, {
      Origin: 'http://evil.example',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
    })
    assert.equal(answer.status, 403)
    assert.equal(answer.headers['set-cookie'], undefined)
  })
})

describe('the page on the wire', () => {
  const PAGE_FILES_LIST: [string, string][] = [
    ['/', 'text/html; charset=utf-8'],
    ['/window.css', 'text/css; charset=utf-8'],
    ['/owl.css', 'text/css; charset=utf-8'],
    ['/home.css', 'text/css; charset=utf-8'],
    ['/lists.css', 'text/css; charset=utf-8'],
    ['/pull.css', 'text/css; charset=utf-8'],
    ['/screens.css', 'text/css; charset=utf-8'],
    ['/parts.js', 'text/javascript; charset=utf-8'],
    ['/icons.js', 'text/javascript; charset=utf-8'],
    ['/owl.js', 'text/javascript; charset=utf-8'],
    ['/app.js', 'text/javascript; charset=utf-8'],
    ['/render.js', 'text/javascript; charset=utf-8'],
    ['/home.js', 'text/javascript; charset=utf-8'],
    ['/lists.js', 'text/javascript; charset=utf-8'],
    ['/pull.js', 'text/javascript; charset=utf-8'],
    ['/ask.js', 'text/javascript; charset=utf-8'],
    ['/favicon.svg', 'image/svg+xml'],
    ...FONT_FILES.map((file): [string, string] => [`/${file}`, 'font/woff2']),
    ...FONT_LICENCES.map((file): [string, string] => [`/${file}`, 'text/plain; charset=utf-8']),
  ]

  it('serves every file without a session with the exact types and headers', async () => {
    const { port } = await serve()
    for (const [path, type] of PAGE_FILES_LIST) {
      const answer = await call(port, { path })
      assert.equal(answer.status, 200, path)
      assert.equal(answer.headers['content-type'], type, path)
      assert.equal(
        answer.headers['content-security-policy'],
        "default-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        path,
      )
      assert.equal(answer.headers['referrer-policy'], 'no-referrer', path)
      assert.equal(answer.headers['x-content-type-options'], 'nosniff', path)
      assert.equal(answer.headers['cache-control'], 'no-store', path)
      assert.equal(Number(answer.headers['content-length']), answer.bytes.length)
      assert.equal(answer.headers['set-cookie'], undefined)
      assert.deepEqual(
        Object.keys(answer.headers).filter((name) => name.startsWith('access-control-')),
        [],
      )
    }
    assert.deepEqual(Object.keys(PAGE_HEADERS), ['Content-Security-Policy', 'Referrer-Policy'])
  })

  it('serves each font as the exact bytes of the file, and each licence as its text', async () => {
    const { port } = await serve()
    for (const file of [...FONT_FILES, ...FONT_LICENCES]) {
      const answer = await call(port, { path: `/${file}` })
      const onDisk = await readFile(join(PAGE_FOLDER, file))
      assert.equal(answer.status, 200, file)
      assert.ok(onDisk.length > 500, `${file} is a real file`)
      assert.ok(answer.bytes.equals(onDisk), `${file}: every byte arrives unchanged`)
    }
    const woff2 = await call(port, { path: `/${FONT_FILES[0]}` })
    assert.equal(woff2.bytes.subarray(0, 4).toString('latin1'), 'wOF2')
  })

  it('serves the files as they are in the package folder', async () => {
    const { port } = await serve()
    const html = await call(port, { path: '/' })
    assert.equal(html.body, await readFile(join(PAGE_FOLDER, 'index.html'), 'utf8'))
    assert.match(html.body, /<script type="module" src="\/app\.js"><\/script>/)
    assert.equal(/<script(?![^>]*\bsrc=)/.test(html.body), false, 'no inline script')
    assert.equal(/\sstyle=|<style/.test(html.body), false, 'no inline style')
  })

  it('answers 404 for any path that is not on the list, never looking at the file system', async () => {
    const folder = join(dir, 'pages')
    await cp(PAGE_FOLDER, folder, { recursive: true })
    await writeFile(join(folder, 'secret.txt'), 'the secret')
    await writeFile(join(dir, 'outside.txt'), 'the outside')
    const { port } = await serve(undefined, folder)
    // The files are in memory now: removing the folder changes nothing, so no request reads a file.
    await rm(folder, { recursive: true, force: true })
    const paths = [
      '/secret.txt',
      '/../outside.txt',
      '/%2e%2e/outside.txt',
      '/..%2foutside.txt',
      '/pages/secret.txt',
      '/index.html',
      '/app.js/',
      '/window.css%00.txt',
      '//secret.txt',
    ]
    for (const path of paths) {
      const answer = await call(port, { path })
      assert.equal(answer.status, 404, path)
      assert.equal(answer.body, '{"error":"not found"}')
      assert.equal(answer.body.includes('secret'), false)
    }
    for (const [path] of PAGE_FILES_LIST)
      assert.equal((await call(port, { path })).status, 200, path)
  })

  it('refuses a cross-site or same-site browser request with the fixed 403, the page included', async () => {
    const { port } = await serve()
    for (const site of ['cross-site', 'same-site']) {
      for (const path of ['/', '/app.js', '/api/health']) {
        const answer = await call(port, { path, headers: { 'Sec-Fetch-Site': site } })
        assert.equal(answer.status, 403, `${site} ${path}`)
        assert.equal(answer.body, '{"error":"forbidden"}')
      }
    }
    for (const site of ['same-origin', 'none']) {
      assert.equal(
        (await call(port, { path: '/', headers: { 'Sec-Fetch-Site': site } })).status,
        200,
      )
    }
  })

  it('does not take the data endpoints without a session, the page being open or not', async () => {
    const { port } = await serve()
    await call(port, { path: '/' })
    for (const path of ['/api/inbox', '/api/settings', '/api/usage']) {
      assert.equal((await call(port, { path })).status, 403, path)
    }
  })

  it('refuses the code path with an Origin or a Sec-Fetch header on the wire, whatever the token', async () => {
    const { port, token } = await serve()
    const headers = { Authorization: `Bearer ${token}` }
    for (const extra of [
      { Origin: `http://127.0.0.1:${port}` },
      { Origin: 'http://evil.example' },
      { 'Sec-Fetch-Mode': 'cors' },
      { 'Sec-Fetch-Site': 'same-origin' },
    ]) {
      const answer = await call(port, {
        method: 'POST',
        path: '/api/code',
        headers: { ...headers, ...extra },
        body: '{}',
      })
      assert.equal(answer.status, 403, JSON.stringify(extra))
    }
    assert.equal(
      (await call(port, { method: 'POST', path: '/api/code', headers, body: '{}' })).status,
      200,
    )
  })

  it('reading the pages fails for a folder that lacks one of them', async () => {
    const folder = join(dir, 'half')
    await cp(PAGE_FOLDER, folder, { recursive: true })
    await rm(join(folder, 'render.js'))
    await assert.rejects(nodeWindow({ folder: dir, files: nodeFiles, pageFolder: folder }).pages())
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
      rawHeaders: ['Host', '127.0.0.1:4000'],
      socket: { remoteAddress: '203.0.113.9', localPort: 4000 },
    }) as unknown as IncomingMessage
    const real = createLocalApi({
      version: '1.0.0',
      notes: NO_NOTES,
      token: 'T'.repeat(43),
      safeEqual,
      sessionMac: hmacBase64Url,
      randomId,
      hmac: hmacHex,
      pages: null,
      read: () => {
        throw new Error('a refused request reads nothing')
      },
      lock: {
        inspect: () => Promise.reject(new Error('no')),
        acquire: () => Promise.reject(new Error('no')),
      },
      clock: { now: () => 0 },
      actions: NO_ACTIONS,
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

describe('an answer that cannot be sent', () => {
  it('is answered 500 and leaves the service up', async () => {
    const window = nodeWindow({ folder: dir, files: nodeFiles })
    const listened = await window.listen({
      port: 0,
      handle: () => Promise.resolve({ status: 1, body: '' }),
    })
    assert.ok(listened.ok)
    servers.push(listened.server)
    for (let i = 0; i < 2; i += 1) {
      const reply = await call(listened.server.port, { path: '/api/health' })
      assert.deepEqual(
        [reply.status, reply.body],
        [500, '{"error":"the service could not answer"}'],
      )
    }
  })

  it('a body that looks like an answer, posted to /api/proof with no token, is read as a body', async () => {
    const { port } = await serve()
    const reply = await call(port, {
      method: 'POST',
      path: '/api/proof',
      body: '{"status":1,"body":""}',
    })
    assert.deepEqual([reply.status, reply.body], [400, '{"error":"bad request"}'])
  })
})

describe('the token file', () => {
  const path = (): string => join(dir, 'state', WINDOW_TOKEN_NAME)

  it('is made at a start: 43 base64url characters, mode 0600, in a 0700 folder', async () => {
    const folder = join(dir, 'state')
    const token = await issueToken(folder, nodeFiles)
    assert.match(token, /^[A-Za-z0-9_-]{43}$/)
    assert.equal((await stat(path())).mode & 0o777, 0o600)
    assert.equal((await stat(folder)).mode & 0o777, 0o700)
    assert.equal((await readFile(path(), 'utf8')).trim(), token)
  })

  it('is kept by a start when it is a private, token-shaped file, and made new when it is not', async () => {
    const folder = join(dir, 'state')
    const first = await nodeWindow({ folder, files: nodeFiles }).token()
    assert.equal(await nodeWindow({ folder, files: nodeFiles }).token(), first)
    assert.equal((await stat(path())).mode & 0o777, 0o600)
    // open to others: not kept, replaced with a private one
    await chmod(path(), 0o644)
    const second = await nodeWindow({ folder, files: nodeFiles }).token()
    assert.notEqual(second, first)
    assert.equal((await stat(path())).mode & 0o777, 0o600)
    assert.equal((await readFile(path(), 'utf8')).trim(), second)
    // not shaped like a token: replaced
    await writeFile(path(), 'short', { mode: 0o600 })
    const third = await nodeWindow({ folder, files: nodeFiles }).token()
    assert.match(third, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(third, second)
    assert.deepEqual(await keptToken(join(dir, 'nowhere'), nodeFiles), {
      state: 'invalid',
      cause: 'folder',
    })
  })

  it('is replaced by issueToken: the old token is gone from the file, mode still 0600', async () => {
    const folder = join(dir, 'state')
    const first = await issueToken(folder, nodeFiles)
    await chmod(path(), 0o644)
    const second = await issueToken(folder, nodeFiles)
    assert.notEqual(second, first)
    assert.equal((await stat(path())).mode & 0o777, 0o600)
    assert.equal((await readFile(path(), 'utf8')).trim(), second)
  })

  it('removes the launcher files an earlier run left when the service starts, and nothing else', async () => {
    const left = join(dir, 'window-open-AAAAAAAAAAAAAAAAAAAAAA.html')
    const other = join(dir, 'window-open-notes.txt')
    const config = join(dir, 'config.toml')
    for (const file of [left, other, config]) await writeFile(file, 'x', { mode: 0o600 })
    await nodeWindow({ folder: dir, files: nodeFiles }).token()
    await assert.rejects(stat(left))
    await stat(other)
    await stat(config)
  })

  it('is different on every install', async () => {
    const a = await issueToken(join(dir, 'a'), nodeFiles)
    const b = await issueToken(join(dir, 'b'), nodeFiles)
    assert.notEqual(a, b)
  })

  it('a second start keeps the token, so a cookie from before the restart is still accepted; a replaced file ends it', async () => {
    let now = Date.parse('2026-11-25T21:00:00Z')
    const clock = (): number => now
    const first = await serve(undefined, PAGE_FOLDER, clock)
    const posted = await redeem(first.port, first.token)
    const cookie = (posted.headers['set-cookie']?.[0] ?? '').split(';')[0] as string
    const second = await serve(undefined, PAGE_FOLDER, clock)
    assert.equal(second.token, first.token)
    const read = (port: number): Promise<Answer> =>
      call(port, { method: 'GET', path: '/api/health', headers: { Cookie: cookie } })
    assert.equal((await read(second.port)).status, 200)
    // `prowlet window sign-out` replaces the file; the running service picks it up within a second
    const replaced = randomId()
    await nodeFiles.writeAtomic(join(dir, WINDOW_TOKEN_NAME), replaced, 0o600)
    now += 1000
    assert.equal((await read(second.port)).status, 403)
    assert.equal((await codeFor(second.port, replaced)).length > 0, true)
  })
})

describe('reading the token file', () => {
  const file = (): string => join(dir, WINDOW_TOKEN_NAME)
  const good = 'G'.repeat(43)
  const invalidFile = { state: 'invalid', cause: 'file' }
  const invalidFolder = { state: 'invalid', cause: 'folder' }
  beforeEach(async () => {
    await chmod(dir, 0o700)
  })

  it('accepts a private regular file that holds exactly a token', async () => {
    await writeFile(file(), good, { mode: 0o600 })
    assert.deepEqual(await keptToken(dir, nodeFiles), { state: 'ok', token: good })
  })

  it('rejects a missing file', async () => {
    assert.deepEqual(await keptToken(dir, nodeFiles), invalidFile)
  })

  it('rejects a symlink, even to a good private token', async () => {
    const target = join(dir, 'elsewhere')
    await writeFile(target, good, { mode: 0o600 })
    await symlink(target, file())
    assert.deepEqual(await keptToken(dir, nodeFiles), invalidFile)
  })

  it('rejects a file owned by another user', async () => {
    await writeFile(file(), good, { mode: 0o600 })
    const mine = process.getuid?.() ?? 0
    assert.deepEqual(await keptToken(dir, nodeFiles, mine + 1), invalidFolder)
  })

  it("rejects a file whose handle says another owner, in a folder that is the owner's", async () => {
    await writeFile(file(), good, { mode: 0o600 })
    const mine = process.getuid?.() ?? 0
    // the folder check and the file check both read the owner; make only the file differ by judging it as another user
    const folderOnly = await keptToken(
      dir,
      {
        ...nodeFiles,
        stat: async (p) => {
          const info = await nodeFiles.stat(p)
          return info === undefined ? info : { ...info, uid: mine + 1 }
        },
      },
      mine + 1,
    )
    assert.deepEqual(folderOnly, invalidFile)
  })

  it('rejects a group- or world-readable file', async () => {
    for (const mode of [0o640, 0o604, 0o644, 0o660]) {
      await writeFile(file(), good, { mode: 0o600 })
      await chmod(file(), mode)
      assert.deepEqual(await keptToken(dir, nodeFiles), invalidFile, mode.toString(8))
    }
  })

  it('rejects a token of the wrong shape, however close', async () => {
    for (const text of ['G'.repeat(42), 'G'.repeat(44), `${good}\n`, `${'G'.repeat(42)}+`, '']) {
      await writeFile(file(), text, { mode: 0o600 })
      assert.deepEqual(await keptToken(dir, nodeFiles), invalidFile, JSON.stringify(text.length))
    }
  })

  it('answers unreadable when opening fails for a reason that says nothing about the file', async () => {
    await writeFile(file(), good, { mode: 0o600 })
    for (const code of ['EIO', 'EMFILE']) {
      const failing = (() =>
        Promise.reject(Object.assign(new Error('fails'), { code }))) as unknown as typeof fsOpen
      assert.deepEqual(
        await keptToken(dir, nodeFiles, process.getuid?.(), failing),
        { state: 'unreadable' },
        code,
      )
    }
  })

  it('refuses to start on a 0755 folder, and says how to fix that folder', async () => {
    await chmod(dir, 0o755)
    await assert.rejects(
      nodeWindow({ folder: dir, files: nodeFiles }).token(),
      new RegExp(`must belong to you with no access for others; run .chmod 700 ${dir}.`),
    )
    await chmod(dir, 0o700)
    await writeFile(file(), good, { mode: 0o600 })
    assert.equal(await nodeWindow({ folder: dir, files: nodeFiles }).token(), good)
  })

  it('does not wait on a pipe in place of the token file', { timeout: 5000 }, async (t) => {
    const made = await nodeProcesses
      .run('mkfifo', [file()], { cwd: dir, env: { PATH: process.env.PATH }, timeoutMs: 5000 })
      .catch(() => undefined)
    if (made === undefined || made.exit.code !== 0) {
      t.skip('mkfifo is not available')
      return
    }
    assert.deepEqual(await keptToken(dir, nodeFiles), invalidFile)
  })

  it("rejects a state folder that others can see into, can write, or that is not the owner's, and a missing one or that is not the owner's, and a missing one", async () => {
    await writeFile(file(), good, { mode: 0o600 })
    for (const mode of [0o770, 0o707, 0o777, 0o755, 0o750, 0o705]) {
      await chmod(dir, mode)
      assert.deepEqual(await keptToken(dir, nodeFiles), invalidFolder, mode.toString(8))
    }
    await chmod(dir, 0o700)
    assert.deepEqual(await keptToken(dir, nodeFiles, (process.getuid?.() ?? 0) + 1), invalidFolder)
    assert.deepEqual(await keptToken(join(dir, 'nope'), nodeFiles), invalidFolder)
  })

  it('a running service issues a new token and refuses the old cookie when the file is deleted or made readable to others', async () => {
    let now = Date.parse('2026-11-25T21:00:00Z')
    const running = await serve(undefined, PAGE_FOLDER, () => now)
    const posted = await redeem(running.port, running.token)
    const cookie = (posted.headers['set-cookie']?.[0] ?? '').split(';')[0] as string
    const read = (): Promise<Answer> =>
      call(running.port, { method: 'GET', path: '/api/health', headers: { Cookie: cookie } })
    assert.equal((await read()).status, 200)
    await rm(file())
    now += 1000
    assert.equal((await read()).status, 403)
    const second = (await readFile(file(), 'utf8')).trim()
    assert.notEqual(second, running.token)
    assert.equal((await stat(file())).mode & 0o777, 0o600)
    // a cookie signed with the new token works, then the file is opened to others
    const reopened = await redeem(running.port, second)
    const cookie2 = (reopened.headers['set-cookie']?.[0] ?? '').split(';')[0] as string
    const read2 = (): Promise<Answer> =>
      call(running.port, { method: 'GET', path: '/api/health', headers: { Cookie: cookie2 } })
    assert.equal((await read2()).status, 200)
    await chmod(file(), 0o644)
    now += 1000
    assert.equal((await read2()).status, 403)
    assert.equal((await stat(file())).mode & 0o777, 0o600)
    assert.notEqual((await readFile(file(), 'utf8')).trim(), second)
  })
})

describe('random ids', () => {
  it('are 43 base64url characters of 32 random bytes, a new one every time', () => {
    const ids = new Set(Array.from({ length: 50 }, () => randomId()))
    assert.equal(ids.size, 50)
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{43}$/)
  })
})

describe('the session MAC', () => {
  it('is HMAC-SHA256 as 43 base64url characters, different for another key or text', () => {
    const mac = hmacBase64Url('key', 'text')
    assert.match(mac, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(mac, hmacBase64Url('key', 'text'))
    assert.notEqual(mac, hmacBase64Url('key2', 'text'))
    assert.notEqual(mac, hmacBase64Url('key', 'text2'))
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
  it('reads at most 1 KiB of a redeem body: a larger one is 413 and never reaches the code check', async () => {
    const { port, token } = await serve()
    const big = await call(port, {
      method: 'POST',
      path: '/open',
      headers: LAUNCHER_HEADERS,
      body: `code=${token}&pad=${'x'.repeat(MAX_SESSION_BODY_BYTES)}`,
    })
    assert.equal(big.status, 413)
    assert.equal(big.body, '{"error":"request too large"}')
    assert.equal(big.headers['set-cookie'], undefined)
    const fits = await redeem(port, token)
    assert.equal(fits.status, 303)
  })

  it('reads the limit a route asks for: 1 KiB by default, the findings limit when asked, and one byte over either is 413', async () => {
    const handle: LocalApiHandle = async (request) => {
      const wide = request.target === '/wide'
      const text = await (wide ? request.body(MAX_FINDING_BODY_BYTES) : request.body())
      return text === null
        ? { status: 413, body: '{"error":"request too large"}' }
        : { status: 200, body: JSON.stringify({ bytes: Buffer.byteLength(text) }) }
    }
    const server = createHttpServer(requestListener(handle))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const post = (path: string, bytes: number): Promise<Answer> =>
        call(port, {
          method: 'POST',
          path,
          headers: { 'Content-Type': 'application/json' },
          body: 'x'.repeat(bytes),
        })
      const results = async (path: string, sizes: number[]): Promise<number[]> =>
        Promise.all(sizes.map(async (n) => (await post(path, n)).status))
      assert.deepEqual(
        await results('/narrow', [MAX_SESSION_BODY_BYTES, MAX_SESSION_BODY_BYTES + 1]),
        [200, 413],
      )
      assert.deepEqual(
        await results('/wide', [MAX_FINDING_BODY_BYTES, MAX_FINDING_BODY_BYTES + 1]),
        [200, 413],
      )
      assert.deepEqual(await results('/wide', [MAX_SESSION_BODY_BYTES + 1]), [200])
      assert.ok(
        MAX_FINDING_BODY_BYTES >= 2000 * 3 + 512,
        'a 2,000-character reason in UTF-8 and the other fields fit',
      )
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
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

  it('closes a connection that sends nothing, and one that stops in the middle of a header, within the limit', async () => {
    const { port } = await serve(150)
    const closedWithin = (write: string | null): Promise<number> =>
      new Promise((resolve) => {
        const started = Date.now()
        const socket = connect({ host: '127.0.0.1', port })
        sockets.push(socket)
        socket.on('error', () => undefined)
        socket.on('close', () => resolve(Date.now() - started))
        // A server that never closes it must fail this test, not hang the run.
        setTimeout(() => resolve(Number.POSITIVE_INFINITY), 3000).unref()
        if (write !== null) socket.on('connect', () => socket.write(write))
      })
    const silent = await closedWithin(null)
    const partial = await closedWithin(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}`)
    for (const took of [silent, partial]) {
      assert.ok(took >= 100, `closed after ${took} ms, not at once`)
      assert.ok(took < 2000, `closed after ${took} ms`)
    }
  })

  it('closes a header that is sent a byte at a time within about a second of the limit', async () => {
    const limit = 1000
    const { port } = await serve(limit)
    const took = await new Promise<number>((resolve) => {
      const started = Date.now()
      const socket = connect({ host: '127.0.0.1', port })
      sockets.push(socket)
      socket.on('error', () => undefined)
      socket.on('close', () => resolve(Date.now() - started))
      const gave = setTimeout(() => resolve(Number.POSITIVE_INFINITY), 6000)
      gave.unref()
      // Every byte lands well inside the idle limit, so only the header timeout can end this.
      const drip = setInterval(() => {
        if (socket.destroyed) clearInterval(drip)
        else socket.write('X')
      }, 200)
      drip.unref()
      socket.on('connect', () =>
        socket.write('GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:1\r\nX-Slow: '),
      )
    })
    assert.ok(took >= limit - 100, `closed after ${took} ms, before the limit`)
    assert.ok(took < limit + 1500, `closed after ${took} ms`)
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
