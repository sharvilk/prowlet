// The client of `prowlet open` against a real server on an ephemeral port: what it sends (no Origin, no Sec-Fetch-*),
// what it makes of any answer, and its limits.

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterEach, describe, it } from 'node:test'

import { nodeWindowClient } from '../../src/ports/windowClient.js'

const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  }
})

async function listen(
  handler: Parameters<typeof createServer>[1],
): Promise<{ port: number; seen: { req: IncomingMessage; body: string }[] }> {
  const seen: { req: IncomingMessage; body: string }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seen.push({ req, body: Buffer.concat(chunks).toString() })
      ;(handler as (a: IncomingMessage, b: unknown) => void)(req, res)
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, resolve))
  return { port: (server.address() as { port: number }).port, seen }
}

describe('the window client', () => {
  it('posts the body and the named headers, to 127.0.0.1 with its own Host, and nothing a browser adds', async () => {
    const { port, seen } = await listen((_req, res) => (res as ServerResponse).end('{"ok":1}'))
    const reply = await nodeWindowClient().post({
      port,
      path: '/api/code',
      headers: { Authorization: 'Bearer t' },
      body: '{"a":1}',
    })
    assert.deepEqual(reply, { ok: true, status: 200, body: '{"ok":1}' })
    const { req, body } = seen[0] as { req: IncomingMessage; body: string }
    assert.equal(body, '{"a":1}')
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/api/code')
    assert.equal(req.headers.host, `127.0.0.1:${port}`)
    assert.equal(req.headers.authorization, 'Bearer t')
    assert.equal(req.headers['content-type'], 'application/json')
    const names = Object.keys(req.headers)
    assert.equal(
      names.some(
        (n) => n === 'origin' || n === 'referer' || n === 'cookie' || n.startsWith('sec-'),
      ),
      false,
    )
  })

  it('reports any status as an answer, not a failure', async () => {
    const { port } = await listen((_req, res) => {
      const r = res as ServerResponse
      r.statusCode = 403
      r.end('{"error":"forbidden"}')
    })
    assert.deepEqual(await nodeWindowClient().post({ port, path: '/x', body: '' }), {
      ok: true,
      status: 403,
      body: '{"error":"forbidden"}',
    })
  })

  it('says not ok when nothing listens, when the server is too slow, and when the reply is too large', async () => {
    const closed = await listen(() => undefined)
    const closedPort = closed.port
    await new Promise<void>((resolve) => {
      const s = servers.pop() as Server
      s.close(() => resolve())
      s.closeAllConnections()
    })
    assert.deepEqual(
      await nodeWindowClient({ timeoutMs: 500 }).post({ port: closedPort, path: '/x', body: '' }),
      { ok: false },
    )
    const silent = await listen(() => undefined)
    assert.deepEqual(
      await nodeWindowClient({ timeoutMs: 200 }).post({ port: silent.port, path: '/x', body: '' }),
      { ok: false },
    )
    const large = await listen((_req, res) => (res as ServerResponse).end('x'.repeat(20_000)))
    assert.deepEqual(
      await nodeWindowClient({ timeoutMs: 1000 }).post({ port: large.port, path: '/x', body: '' }),
      { ok: false },
    )
  })
})
