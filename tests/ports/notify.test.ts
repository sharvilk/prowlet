import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'

import type { NotifyEvent } from '../../src/core/notifyEvent.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { createNotifier } from '../../src/ports/notifier.js'
import { sendMacos } from '../../src/ports/notifyMacos.js'
import { attempt, sendWebhook } from '../../src/ports/notifyWebhook.js'
import { fakePorts } from '../fakes.js'

const event: NotifyEvent = {
  kind: 'needs_you',
  repo: 'acme/api',
  number: 7,
  title: 'Fix it',
  url: 'https://github.com/acme/api/pull/7',
}

const ran = (overrides: Partial<Ran> = {}): Ran => ({
  exit: { code: 0, signal: null },
  stdout: '',
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
  ...overrides,
})

type Call = { file: string; args: readonly string[]; shell?: unknown }

function recordingProcesses(result: () => Promise<Ran>): {
  calls: Call[]
  run: (f: string, a: readonly string[]) => Promise<Ran>
} {
  const calls: Call[] = []
  return {
    calls,
    run: (file, args) => {
      calls.push({ file, args })
      return result()
    },
  }
}

describe('macOS channel', () => {
  it('runs osascript with the hostile title as an argument and reports sent', async () => {
    const title = 'x" & do shell script "touch /tmp/x" & "\nline\\two'
    const fake = recordingProcesses(() => Promise.resolve(ran()))
    const result = await sendMacos(fake, { ...event, title }, 'darwin')
    assert.deepEqual(result, { channel: 'macos', status: 'sent' })
    assert.equal(fake.calls.length, 1)
    const call = fake.calls[0] as Call
    assert.equal(call.file, '/usr/bin/osascript')
    const after = call.args.slice(call.args.indexOf('--') + 1)
    assert.deepEqual(after, [
      '\u201cx" & do shell script "touch /tmp/x" & " line\\two\u201d',
      'PRowlet: Needs you',
      'acme/api#7',
    ])
    assert.ok(!call.args.slice(0, call.args.indexOf('--')).join(' ').includes('touch'))
  })

  it('reports unavailable, not an error, off macOS, and starts nothing', async () => {
    const fake = recordingProcesses(() => Promise.reject(new Error('must not run')))
    const result = await sendMacos(fake, event, 'linux')
    assert.equal(result.status, 'unavailable')
    assert.equal(fake.calls.length, 0)
  })

  it('turns a non-zero exit, a timeout and a missing program into typed failures', async () => {
    const exit = await sendMacos(
      recordingProcesses(() => Promise.resolve(ran({ exit: { code: 1, signal: null } }))),
      event,
      'darwin',
    )
    assert.deepEqual(exit, {
      channel: 'macos',
      status: 'failed',
      error: { kind: 'exit_code', code: 1 },
    })
    const slow = await sendMacos(
      recordingProcesses(() =>
        Promise.resolve(ran({ timedOut: true, exit: { code: null, signal: 'SIGTERM' } })),
      ),
      event,
      'darwin',
    )
    assert.deepEqual(slow, { channel: 'macos', status: 'failed', error: { kind: 'timeout' } })
    const missing = await sendMacos(
      recordingProcesses(() =>
        Promise.reject(Object.assign(new Error('spawn'), { code: 'ENOENT' })),
      ),
      event,
      'darwin',
    )
    assert.deepEqual(missing, {
      channel: 'macos',
      status: 'failed',
      error: { kind: 'spawn', message: 'ENOENT' },
    })
  })
})

type Hit = { method: string | undefined; headers: IncomingMessage['headers']; body: string }

async function withServer(
  handler: (hit: Hit, res: ServerResponse, count: number) => void,
  body: (url: string, hits: Hit[]) => Promise<void>,
): Promise<void> {
  const hits: Hit[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const hit = {
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      hits.push(hit)
      handler(hit, res, hits.length)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, hits)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

const noWait = { sleep: () => Promise.resolve(), backoffMs: 0 }

describe('webhook channel', () => {
  it('posts the versioned JSON payload', async () => {
    await withServer(
      (_hit, res) => res.writeHead(204).end(),
      async (url, hits) => {
        const result = await sendWebhook(url, event, noWait)
        assert.deepEqual(result, { channel: 'webhook', status: 'sent' })
        assert.equal(hits.length, 1)
        assert.equal(hits[0]?.method, 'POST')
        assert.equal(hits[0]?.headers['content-type'], 'application/json')
        const sent = JSON.parse(hits[0]?.body ?? '') as {
          version: number
          text: string
          event: { kind: string }
        }
        assert.equal(sent.version, 1)
        assert.equal(sent.event.kind, 'needs_you')
        assert.match(sent.text, /^PRowlet: Needs you: acme\/api#7/)
      },
    )
  })

  it('does not follow a redirect', async () => {
    await withServer(
      (_hit, res) => res.writeHead(302, { location: '/elsewhere' }).end(),
      async (url, hits) => {
        const result = await sendWebhook(url, event, noWait)
        assert.deepEqual(result, {
          channel: 'webhook',
          status: 'failed',
          error: { kind: 'redirect', status: 302 },
        })
        assert.equal(hits.length, 1)
      },
    )
  })

  it('retries once after a 500, then succeeds', async () => {
    const pauses: number[] = []
    await withServer(
      (_hit, res, count) => res.writeHead(count === 1 ? 500 : 200).end(),
      async (url, hits) => {
        const result = await sendWebhook(url, event, {
          backoffMs: 1234,
          sleep: (ms) => (pauses.push(ms), Promise.resolve()),
        })
        assert.equal(result.status, 'sent')
        assert.equal(hits.length, 2)
        assert.deepEqual(pauses, [1234])
      },
    )
  })

  it('retries only once, then gives a typed failure', async () => {
    await withServer(
      (_hit, res) => res.writeHead(503).end(),
      async (url, hits) => {
        const result = await sendWebhook(url, event, noWait)
        assert.deepEqual(result, {
          channel: 'webhook',
          status: 'failed',
          error: { kind: 'http_status', status: 503 },
        })
        assert.equal(hits.length, 2)
      },
    )
  })

  it('does not retry a 4xx', async () => {
    await withServer(
      (_hit, res) => res.writeHead(404).end(),
      async (url, hits) => {
        const result = await sendWebhook(url, event, noWait)
        assert.equal(result.status, 'failed')
        assert.equal(hits.length, 1)
      },
    )
  })

  it('times out a server that never answers, after one retry', async () => {
    await withServer(
      () => undefined,
      async (url, hits) => {
        const result = await sendWebhook(url, event, { ...noWait, timeoutMs: 150 })
        assert.deepEqual(result, {
          channel: 'webhook',
          status: 'failed',
          error: { kind: 'timeout' },
        })
        assert.equal(hits.length, 2)
      },
    )
  })

  it('reports a refused connection as a network failure without the address', async () => {
    const result = await sendWebhook('http://127.0.0.1:1/secret-path', event, noWait)
    assert.equal(result.status, 'failed')
    assert.ok(!JSON.stringify(result).includes('secret-path'))
  })

  it('refuses a remote http address and an invalid one as config errors, sending nothing', async () => {
    let calls = 0
    const fetchImpl = (() => (calls++, Promise.reject(new Error('no')))) as unknown as typeof fetch
    for (const bad of ['http://example.com/hook', 'nonsense', 'file:///etc/passwd']) {
      const result = await sendWebhook(bad, event, { ...noWait, fetchImpl })
      assert.equal(result.status, 'failed')
      assert.ok(result.status === 'failed' && result.error.kind === 'config')
    }
    assert.equal(calls, 0)
  })
})

describe('the webhook attempt itself', () => {
  it('sends nothing to a GitHub address, even called directly', async () => {
    let calls = 0
    const fetchImpl = (() => (
      calls++,
      Promise.resolve(new Response(null, { status: 200 }))
    )) as unknown as typeof fetch
    for (const url of [
      'https://api.github.com/graphql',
      'https://github.com./x',
      'https://GitHub.com/x',
    ]) {
      const result = await attempt(fetchImpl, url, '{}', 1000)
      assert.ok(!result.ok && result.error.kind === 'config' && !result.retry)
    }
    assert.equal(calls, 0)
  })
})

describe('macOS channel failures before the spawn', () => {
  it('a null event is an unexpected failure, not a spawn failure', async () => {
    const fake = recordingProcesses(() => Promise.resolve(ran()))
    const result = await sendMacos(fake, null as never, 'darwin')
    assert.ok(result.status === 'failed' && result.error.kind === 'unexpected')
    assert.equal(fake.calls.length, 0)
  })

  it('a throwing event is an unexpected failure', async () => {
    const fake = recordingProcesses(() => Promise.resolve(ran()))
    const hostile = {
      kind: 'needs_you',
      get repo(): string {
        throw new Error('boom')
      },
    }
    const result = await sendMacos(fake, hostile as never, 'darwin')
    assert.ok(result.status === 'failed' && result.error.kind === 'unexpected')
    assert.equal(fake.calls.length, 0)
  })

  it('still sends when counts is null, leaving the counts out', async () => {
    const fake = recordingProcesses(() => Promise.resolve(ran()))
    const result = await sendMacos(fake, { ...event, counts: null } as never, 'darwin')
    assert.deepEqual(result, { channel: 'macos', status: 'sent' })
    assert.equal(fake.calls.length, 1)
  })
})

describe('createNotifier', () => {
  it('a non-boolean macos setting is a macos config failure, not silently off', async () => {
    const deps = { processes: fakePorts().processes, platform: 'darwin' }
    for (const value of ['true', 'false', 1, {}]) {
      const results = await createNotifier({ macos: value, webhook: '' } as never, deps).send(event)
      assert.deepEqual(results, [
        {
          channel: 'macos',
          status: 'failed',
          error: { kind: 'config', message: 'notify settings are invalid' },
        },
      ])
    }
  })

  it('a throwing macos getter fails the macos channel and the webhook still runs', async () => {
    await withServer(
      (_hit, res) => res.writeHead(200).end(),
      async (url, hits) => {
        const config = {
          webhook: url,
          get macos(): boolean {
            throw new Error('boom')
          },
        }
        const results = await createNotifier(config as never, {
          processes: fakePorts().processes,
          platform: 'darwin',
          webhook: noWait,
        }).send(event)
        assert.deepEqual(
          results.map((r) => [r.channel, r.status]),
          [
            ['macos', 'failed'],
            ['webhook', 'sent'],
          ],
        )
        assert.equal(hits.length, 1)
      },
    )
  })

  it('sends on every channel that is on and returns one result each', async () => {
    await withServer(
      (_hit, res) => res.writeHead(200).end(),
      async (url) => {
        const fake = recordingProcesses(() => Promise.resolve(ran()))
        const notifier = createNotifier(
          { macos: true, webhook: url },
          {
            processes: { ...fakePorts().processes, run: fake.run },
            platform: 'darwin',
            webhook: noWait,
          },
        )
        const results = await notifier.send(event)
        assert.deepEqual(results, [
          { channel: 'macos', status: 'sent' },
          { channel: 'webhook', status: 'sent' },
        ])
      },
    )
  })

  it('sends nothing when no channel is on, and a failure on one does not stop the other', async () => {
    const none = await createNotifier(
      { macos: false, webhook: '' },
      { processes: fakePorts().processes },
    ).send(event)
    assert.deepEqual(none, [])
    const mixed = await createNotifier(
      { macos: true, webhook: 'http://example.com/h' },
      { processes: { run: () => Promise.reject(new Error('boom')) }, platform: 'darwin' },
    ).send(event)
    assert.deepEqual(
      mixed.map((r) => [r.channel, r.status]),
      [
        ['macos', 'failed'],
        ['webhook', 'failed'],
      ],
    )
  })

  it('never throws on a malformed config; it returns results', async () => {
    const deps = { processes: fakePorts().processes, platform: 'darwin' }
    const bad: [string, () => unknown][] = [
      ['a missing webhook', () => ({ macos: false })],
      ['a numeric webhook', () => ({ macos: false, webhook: 5 })],
      ['a null config', () => null],
      [
        'a config whose getter throws',
        () => ({
          macos: false,
          get webhook(): string {
            throw new Error('boom')
          },
        }),
      ],
    ]
    for (const [name, make] of bad) {
      const notifier = createNotifier(make() as never, deps)
      let results: unknown
      await assert.doesNotReject(async () => {
        results = await notifier.send(event)
      }, name)
      assert.ok(Array.isArray(results), name)
    }
    const numeric = await createNotifier({ macos: false, webhook: 5 } as never, deps).send(event)
    assert.deepEqual(numeric, [
      {
        channel: 'webhook',
        status: 'failed',
        error: { kind: 'config', message: 'notify settings are invalid' },
      },
    ])
    const nullConfig = await createNotifier(null as never, deps).send(event)
    assert.equal(nullConfig[0]?.status, 'failed')
  })

  it('reports a channel that throws as unexpected, not network', async () => {
    const results = await createNotifier(
      { macos: true, webhook: '' },
      {
        get processes(): ProcessPort {
          throw new Error('boom')
        },
        platform: 'darwin',
      },
    ).send(event)
    assert.deepEqual(results, [
      {
        channel: 'macos',
        status: 'failed',
        error: { kind: 'unexpected', message: 'unexpected error' },
      },
    ])
  })
})

describe('[notify] headline reaches both channels', () => {
  it('writes the chosen words on the desktop and on the webhook', async () => {
    for (const [headline, words] of [
      ['needs_you', 'Needs you'],
      ['reason_first', 'Draft ready, your own review needed'],
    ] as const) {
      const fake = recordingProcesses(() => Promise.resolve(ran()))
      await withServer(
        (_hit, res) => res.writeHead(204).end(),
        async (url, hits) => {
          await createNotifier(
            { macos: true, webhook: url, headline },
            { processes: fake, platform: 'darwin' },
          ).send({ ...event, draft: true })
          assert.ok((fake.calls[0] as Call).args.includes(`PRowlet: ${words}`))
          const sent = JSON.parse(hits[0]?.body ?? '') as { text: string }
          assert.ok(sent.text.startsWith(`PRowlet: ${words}: `), sent.text)
        },
      )
    }
  })
})
