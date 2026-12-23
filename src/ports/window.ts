// The local API's HTTP side: an `node:http` server on 127.0.0.1 that gives each request to the pure handler
// (core/localApi.ts), the install's token file, and the limits that keep a request from holding the service.
//
//   <state folder>/window-token   43 characters (32 random bytes, base64url), mode 0600; made when there is none, kept
//                                 across restarts (it signs the session cookie), replaced by `prowlet window sign-out`, and by the service itself
//                                 when the file goes missing or stops being private
//
//   socket (127.0.0.1 only, at most 32 open) ─► requestListener ─► handle(request) ─► status, headers, JSON body
//     │ idle 5 s (nothing, or half a header), else destroyed      │ 5 s from arrival to answer, else 503 and the socket is dropped
//                                                                 └ POST body: read only when the handler asks, at most 1 KiB (8 KiB for a finding's dismissal or undo and for adding a note, 16 KiB for a question)
//
// Every answer carries `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, and never a CORS header: a
// page on another origin cannot read a reply. Its content type is JSON unless the handler names another (the page's
// files). The page's files are read once, by name, from the package's own folder; no request ever reaches the file system.
// At start the service also removes any launcher file `prowlet open` left in the state folder (core/launcher.ts).

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  MAX_CONNECTIONS,
  MAX_SESSION_BODY_BYTES,
  PAGE_FILES,
  isBinaryPageFile,
  REQUEST_TIMEOUT_MS,
  TOKEN_SHAPE,
  WINDOW_TOKEN_NAME,
  privateFolderSentence,
} from '../core/localApi.js'
import type {
  LocalApiHandle,
  LocalApiRequest,
  LocalApiResponse,
  PageFile,
  PageFiles,
} from '../core/localApi.js'
import { sweepLaunchers } from '../core/launcher.js'
import type { FilePort, TokenRead, WindowPort } from '../core/ports.js'

export { WINDOW_TOKEN_NAME }

/** Where the built package keeps the page: `dist/window`, beside `dist/ports` (the build copies `src/window` there). */
export const DEFAULT_PAGE_FOLDER = fileURLToPath(new URL('../window/', import.meta.url))

/** The page's files, each read by its fixed name from `folder`; rejects when one is missing or unreadable. */
export async function readPageFiles(folder: string): Promise<PageFiles> {
  const entries = await Promise.all(
    PAGE_FILES.map(
      async (name) =>
        [
          name,
          await readFile(join(folder, name), isBinaryPageFile(name) ? 'latin1' : 'utf8'),
        ] as const,
    ),
  )
  return Object.fromEntries(entries) as Record<PageFile, string>
}
const TOKEN_MODE = 0o600
const TOKEN_LENGTH = 43
/** What opening the token file says when the file is missing, a link, or not something the owner can read as theirs. */
const INVALID_WHEN_OPENING: ReadonlySet<string> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'EMLINK',
  'EACCES',
  'EPERM',
  'EISDIR',
])
const TIMED_OUT = '{"error":"timed out"}'
const FAILED = '{"error":"the service could not answer"}'

/** A constant-time equality: both texts are hashed to the same length first, so neither length nor content shows in the timing. */
export function safeEqual(a: string, b: string): boolean {
  const digest = (text: string): Buffer => createHash('sha256').update(text).digest()
  return timingSafeEqual(digest(a), digest(b))
}

/**
 * A new token, written to the state folder: whole, with mode 0600, through a temporary file renamed into place, in a
 * folder made 0700 when it did not exist. Whatever was there (an older token, a link, a file with other content) is
 * replaced, and the old token stops working. A start uses it only when `keptToken` finds none.
 */
export async function issueToken(folder: string, files: FilePort): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  await files.writeAtomic(join(folder, WINDOW_TOKEN_NAME), token, TOKEN_MODE, true)
  return token
}

/** A new random id: 32 random bytes as base64url (one-time codes and nonces). */
export const randomId = (): string => randomBytes(32).toString('base64url')

/**
 * The token file as it is now. The state folder must be the owner's with no group or other permission bit; the file is
 * opened once without following a link (and without waiting on a pipe) and judged from that handle (a regular file, the owner's, no group or other
 * permission bit, shaped like a token) and read from the same handle, so nothing can change between the check and the
 * read. Anything else about the file or folder is `invalid`; an I/O error that says nothing about them is `unreadable`.
 * `uid` is the owner's id (the process's own unless a test says otherwise; undefined where there are no user ids);
 * `opener` is `fs.open` unless a test stands in for it.
 */
export async function keptToken(
  folder: string,
  files: FilePort,
  uid: number | undefined = process.getuid?.(),
  opener: typeof open = open,
): Promise<TokenRead> {
  const real = await files.realpath(folder).catch(() => undefined)
  const info = real === undefined ? undefined : await files.stat(real).catch(() => undefined)
  if (
    real === undefined ||
    info === undefined ||
    info.kind !== 'dir' ||
    (uid !== undefined && info.uid !== uid) ||
    (info.mode & 0o077) !== 0
  ) {
    return { state: 'invalid', cause: 'folder' }
  }
  let handle: FileHandle
  try {
    handle = await opener(
      join(real, WINDOW_TOKEN_NAME),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
  } catch (error) {
    return INVALID_WHEN_OPENING.has((error as NodeJS.ErrnoException).code ?? '')
      ? { state: 'invalid', cause: 'file' }
      : { state: 'unreadable' }
  }
  try {
    const seen = await handle.stat()
    if (!seen.isFile() || (uid !== undefined && seen.uid !== uid) || (seen.mode & 0o077) !== 0) {
      return { state: 'invalid', cause: 'file' }
    }
    // One byte more than a token is enough to tell that the file holds something else.
    const buffer = Buffer.alloc(TOKEN_LENGTH + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    return TOKEN_SHAPE.test(text)
      ? { state: 'ok', token: text }
      : { state: 'invalid', cause: 'file' }
  } catch {
    return { state: 'unreadable' }
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** HMAC-SHA256 as hex. */
export const hmacHex = (key: string, text: string): string =>
  createHmac('sha256', key).update(text).digest('hex')

/** HMAC-SHA256 as base64url: the session cookie's MAC. */
export const hmacBase64Url = (key: string, text: string): string =>
  createHmac('sha256', key).update(text).digest('base64url')

function send(response: ServerResponse, answer: LocalApiResponse): void {
  if (response.headersSent) return
  const bytes = answer.binary === true ? Buffer.from(answer.body, 'latin1') : null
  const length = bytes === null ? Buffer.byteLength(answer.body) : bytes.length
  response.writeHead(answer.status, {
    ...answer.headers,
    'Content-Type': answer.contentType ?? 'application/json',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': length,
    ...(answer.setCookie === undefined ? {} : { 'Set-Cookie': answer.setCookie }),
    ...(answer.status === 413 ? { Connection: 'close' } : {}),
  })
  response.end(bytes ?? answer.body)
}

function readBody(
  request: IncomingMessage,
  limit: number = MAX_SESSION_BODY_BYTES,
): Promise<string | null> {
  const declared = Number(request.headers['content-length'] ?? 0)
  if (declared > limit) return Promise.resolve(null)
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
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
  const site = headers['sec-fetch-site']
  const one = (value: string | string[] | undefined): string | undefined =>
    Array.isArray(value) ? value.join(', ') : value
  return {
    method: request.method ?? '',
    target: request.url ?? '',
    peer: socket.remoteAddress,
    port: socket.localPort ?? 0,
    host: hostHeaders(request) > 1 ? undefined : headers.host,
    origin: headers.origin,
    cookie: headers.cookie,
    secFetchSite: one(site),
    secFetchMode: one(headers['sec-fetch-mode']),
    secFetchDest: one(headers['sec-fetch-dest']),
    contentType: headers['content-type'],
    accept: headers.accept,
    fetchMetadata: Object.keys(headers).some((name) => name.startsWith('sec-fetch-')),
    authorization: headers.authorization,
    body: (limit) => readBody(request, limit),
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
      // An answer that cannot be written (a status that is no status) must not end the process.
      .catch(() => {
        try {
          send(response, { status: 500, body: FAILED })
        } catch {
          request.socket.destroy()
        }
      })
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
  /** The folder holding the page's files; the package's own `window` folder when omitted. */
  pageFolder?: string
}): WindowPort {
  const limit = deps.limitMs ?? REQUEST_TIMEOUT_MS
  return {
    pid: deps.pid ?? process.pid,
    token: async () => {
      const kept = await keptToken(deps.folder, deps.files)
      if (kept.state === 'unreadable') throw new Error('the token file could not be read')
      // A folder that does not exist yet is made (0700) by the write below; one that exists must already be private.
      if (
        kept.state === 'invalid' &&
        kept.cause === 'folder' &&
        (await deps.files.exists(deps.folder))
      ) {
        throw new Error(privateFolderSentence(deps.folder))
      }
      const token = kept.state === 'ok' ? kept.token : await issueToken(deps.folder, deps.files)
      // A new start has no live codes, so any launcher file left by an earlier run is spent.
      await sweepLaunchers(deps.folder, deps.files, 0, Date.now()).catch(() => undefined)
      return token
    },
    issueToken: () => issueToken(deps.folder, deps.files),
    randomId,
    hmac: hmacHex,
    sessionMac: hmacBase64Url,
    readToken: () => keptToken(deps.folder, deps.files),
    pages: () => readPageFiles(deps.pageFolder ?? DEFAULT_PAGE_FOLDER),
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
