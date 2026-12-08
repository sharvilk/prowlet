// The local API's HTTP side: an `node:http` server on 127.0.0.1 that gives each request to the pure handler
// (core/localApi.ts), the install's token file, and the limits that keep a request from holding the service.
//
//   <state folder>/window-token   43 characters (32 random bytes, base64url), mode 0600, made on first start
//
//   socket (127.0.0.1 only, at most 32 open) ─► requestListener ─► handle(request) ─► status, headers, JSON body
//                                                   │ 5 s from arrival to answer, else 503 and the socket is dropped
//                                                   └ POST body: read only when the handler asks, at most 1 KiB
//
// Every answer carries `Content-Type: application/json`, `Cache-Control: no-store` and `X-Content-Type-Options:
// nosniff`, and never a CORS header: a page on another origin cannot read a reply.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

import { MAX_CONNECTIONS, MAX_SESSION_BODY_BYTES, REQUEST_TIMEOUT_MS } from '../core/localApi.js'
import type { LocalApiHandle, LocalApiRequest, LocalApiResponse } from '../core/localApi.js'
import type { FilePort, WindowPort } from '../core/ports.js'

export const WINDOW_TOKEN_NAME = 'window-token'
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/
const TOKEN_MODE = 0o600
const TIMED_OUT = '{"error":"timed out"}'
const FAILED = '{"error":"the service could not answer"}'

/** A constant-time equality: both texts are hashed to the same length first, so neither length nor content shows in the timing. */
export function safeEqual(a: string, b: string): boolean {
  const digest = (text: string): Buffer => createHash('sha256').update(text).digest()
  return timingSafeEqual(digest(a), digest(b))
}

/**
 * The install's token from the state folder. A file that is missing, is not a plain file, holds anything but
 * 43 base64url characters or is readable by anyone but its owner is replaced by a new token (the old one
 * stops working), written whole, with mode 0600, in a folder made 0700 when it did not exist.
 */
export async function loadToken(folder: string, files: FilePort): Promise<string> {
  const path = join(folder, WINDOW_TOKEN_NAME)
  const info = await files.stat(path)
  if (info?.kind === 'file' && info.mode === TOKEN_MODE) {
    const text = (await files.read(path))?.trim()
    if (text !== undefined && TOKEN_FORMAT.test(text)) return text
  }
  const token = randomBytes(32).toString('base64url')
  await files.writeAtomic(path, token, TOKEN_MODE, true)
  return token
}

function send(response: ServerResponse, answer: LocalApiResponse): void {
  if (response.headersSent) return
  const length = Buffer.byteLength(answer.body)
  response.writeHead(answer.status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': length,
    ...(answer.setCookie === undefined ? {} : { 'Set-Cookie': answer.setCookie }),
    ...(answer.status === 413 ? { Connection: 'close' } : {}),
  })
  response.end(answer.body)
}

function readBody(request: IncomingMessage): Promise<string | null> {
  const declared = Number(request.headers['content-length'] ?? 0)
  if (declared > MAX_SESSION_BODY_BYTES) return Promise.resolve(null)
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_SESSION_BODY_BYTES) {
        chunks.length = 0
        resolve(null)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', () => resolve(null))
  })
}

/** The request as the handler sees it: only what the guards and the routes read. */
function describe(request: IncomingMessage): LocalApiRequest {
  const { headers, socket } = request
  return {
    method: request.method ?? '',
    target: request.url ?? '',
    peer: socket.remoteAddress,
    port: socket.localPort ?? 0,
    host: headers.host,
    origin: headers.origin,
    cookie: headers.cookie,
    body: () => readBody(request),
  }
}

/** The listener for one handler; exported so a test can hand it a connection from another address. */
export function requestListener(
  handle: LocalApiHandle,
  limitMs: number = REQUEST_TIMEOUT_MS,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    const timer = setTimeout(() => {
      send(response, { status: 503, body: TIMED_OUT })
      request.socket.destroy()
    }, limitMs)
    handle(describe(request))
      .catch((): LocalApiResponse => ({ status: 500, body: FAILED }))
      .then((answer) => send(response, answer))
      .finally(() => clearTimeout(timer))
  }
}

export function nodeWindow(deps: { folder: string; files: FilePort }): WindowPort {
  return {
    token: () => loadToken(deps.folder, deps.files),
    safeEqual,
    listen({ port, handle }) {
      const server = createServer(requestListener(handle))
      server.maxConnections = MAX_CONNECTIONS
      server.headersTimeout = REQUEST_TIMEOUT_MS
      server.requestTimeout = REQUEST_TIMEOUT_MS
      server.keepAliveTimeout = 5000
      return new Promise((resolve) => {
        server.once('error', (error: NodeJS.ErrnoException) => {
          resolve({ ok: false, reason: error.code === 'EADDRINUSE' ? 'in_use' : 'failed' })
        })
        server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
          server.on('error', () => undefined)
          const address = server.address()
          resolve({
            ok: true,
            server: {
              port: typeof address === 'object' && address !== null ? address.port : port,
              close: () =>
                new Promise<void>((done) => {
                  server.close(() => done())
                  server.closeAllConnections()
                }),
            },
          })
        })
      })
    },
  }
}
