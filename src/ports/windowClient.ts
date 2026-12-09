// The client `prowlet open` uses to talk to the running service: a POST to 127.0.0.1 and nothing else. It is built on
// `node:http` rather than `fetch` so that the request carries only the headers named here: `fetch` adds Sec-Fetch-*
// headers of its own, and the service refuses those on the command-line paths (a page can never call them).
//
//   post({ port, path, headers, body }) ─► 127.0.0.1:<port>  Host: 127.0.0.1:<port>, Content-Type: application/json
//        │ 3 s for the whole exchange, at most 8 KiB read; anything else ─► { ok: false }
//        ▼
//   { ok: true, status, body } for any answer the server gave, 403 and 429 included

import { request } from 'node:http'

import type { WindowClient } from '../core/ports.js'

export const CLIENT_TIMEOUT_MS = 3000
export const CLIENT_MAX_REPLY_BYTES = 8 * 1024

export function nodeWindowClient(deps: { timeoutMs?: number } = {}): WindowClient {
  const limit = deps.timeoutMs ?? CLIENT_TIMEOUT_MS
  return {
    post({ port, path, headers, body }) {
      return new Promise((resolve) => {
        let settled = false
        const done = (reply: Awaited<ReturnType<WindowClient['post']>>): void => {
          if (settled) return
          settled = true
          resolve(reply)
        }
        const req = request(
          {
            host: '127.0.0.1',
            port,
            path,
            method: 'POST',
            agent: false,
            setHost: false,
            timeout: limit,
            headers: {
              Host: `127.0.0.1:${port}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(body),
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = []
            let size = 0
            res.on('data', (chunk: Buffer) => {
              size += chunk.length
              if (size > CLIENT_MAX_REPLY_BYTES) {
                req.destroy()
                done({ ok: false })
                return
              }
              chunks.push(chunk)
            })
            res.on('end', () =>
              done({
                ok: true,
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
              }),
            )
            res.on('error', () => done({ ok: false }))
          },
        )
        req.on('timeout', () => {
          req.destroy()
          done({ ok: false })
        })
        req.on('error', () => done({ ok: false }))
        req.end(body)
      })
    },
  }
}
