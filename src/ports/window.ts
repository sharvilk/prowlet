// The local API's HTTP side: an `node:http` server on 127.0.0.1 that gives each request to the pure handler
// (core/localApi.ts), the install's token file, and the limits that keep a request from holding the service.
//
//   <state folder>/window-token   43 characters (32 random bytes, base64url), mode 0600, a new one at every start
//
//   socket (127.0.0.1 only, at most 32 open) ─► requestListener ─► handle(request) ─► status, headers, JSON body
//     │ idle 5 s (nothing, or half a header), else destroyed      │ 5 s from arrival to answer, else 503 and the socket is dropped
//                                                                 └ POST body: read only when the handler asks, at most 1 KiB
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
const TOKEN_MODE = 0o600
const TIMED_OUT = '{"error":"timed out"}'
const FAILED = '{"error":"the service could not answer"}'

/** A constant-time equality: both texts are hashed to the same length first, so neither length nor content shows in the timing. */
export function safeEqual(a: string, b: string): boolean {
  const digest = (text: string): Buffer => createHash('sha256').update(text).digest()
  return timingSafeEqual(digest(a), digest(b))
}

/**
 * A new token for this start, written to the state folder: whole, with mode 0600, through a temporary file renamed
 * into place, in a folder made 0700 when it did not exist. Whatever was there (an older token, a link, a file with
 * other content) is replaced, and the old token stops working.
 */
export async function issueToken(folder: string, files: FilePort): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  await files.writeAtomic(join(folder, WINDOW_TOKEN_NAME), token, TOKEN_MODE, true)
  return token
}

/** A new random session id. */
export const newSessionId = (): string => randomBytes(32).toString('base64url')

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

/** How many Host headers the request carries; Node's parsed `headers` keeps only the first. */
function hostHeaders(request: IncomingMessage): number {
  let count = 0
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    if (request.rawHeaders[i]?.toLowerCase() === 'host') count++
  }
  return count
}

/** The request as the handler sees it: only what the guards and the routes read. A second Host header leaves no host at all. */
function describe(request: IncomingMessage): LocalApiRequest {
  const { headers, socket } = request
  return {
    method: request.method ?? '',
    target: request.url ?? '',
    peer: socket.remoteAddress,
    port: socket.localPort ?? 0,
    host: hostHeaders(request) > 1 ? undefined : headers.host,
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

export function nodeWindow(deps: {
  folder: string
  files: FilePort
  /** The serving process's id. */
  pid?: number
  /** How long a connection may sit idle, and a request may take; tests shorten it. */
  limitMs?: number
}): WindowPort {
  const limit = deps.limitMs ?? REQUEST_TIMEOUT_MS
  return {
    pid: deps.pid ?? process.pid,
    token: () => issueToken(deps.folder, deps.files),
    newSessionId,
    safeEqual,
    listen({ port, handle }) {
      // Node checks the header and request timeouts only every connectionsCheckingInterval (30 s by default), which
      // would let a header sent a byte at a time live for about 30 s past the limit.
      const server = createServer(
        { connectionsCheckingInterval: 1000, headersTimeout: limit, requestTimeout: limit },
        requestListener(handle, limit),
      )
      server.maxConnections = MAX_CONNECTIONS
      server.keepAliveTimeout = 5000
      // A socket that sends nothing, or stops in the middle of a header, never reaches the request timers.
      server.on('connection', (socket) => {
        socket.setTimeout(limit, () => socket.destroy())
      })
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
