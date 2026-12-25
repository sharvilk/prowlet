// The window's actions against a real in-memory state database: each runs the same command handler the terminal
// runs and answers with that command's own last line; dismiss is the local-only command (no GitHub, no token); and
// through the handler the sentences, the store and the log are what the terminal would have left.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { windowActions } from '../../src/core/command-window.js'
import { resolveConfig } from '../../src/core/config.js'
import { createLocalApi } from '../../src/core/localApi.js'
import type { LocalApiRequest } from '../../src/core/localApi.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { Ports } from '../../src/core/ports.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { hmacBase64Url, safeEqual } from '../../src/ports/window.js'
import { NO_NOTES, FAKE_PAGES, fakePorts, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const HOUR = 60 * 60_000
const PORT = 4321
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'

let store: WatchStore
let tokenReads: number[]
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  tokenReads = []
})
afterEach(() => store.close())

function ports(): Ports {
  const base = fakePorts({ clock: fixedClock(T0) })
  return {
    ...base,
    app: {
      ...base.app,
      readConfig: () =>
        Promise.resolve({
          kind: 'text' as const,
          text: '[github]\naccount = "octo-owner"\n[watch]\nallow = "all"\n',
        }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      tokens: () => ({
        get: () => {
          tokenReads.push(1)
          return Promise.resolve(FAKE_TOKEN)
        },
        invalidate: () => undefined,
      }),
    },
  }
}

async function terminal(...argv: string[]): Promise<string> {
  const lines: string[] = []
  const keep = (t: string): void => void lines.push(...t.split('\n').filter((l) => l.trim() !== ''))
  await main(argv, { out: keep, err: keep }, ports(), { version: '0' })
  return (lines[lines.length - 1] ?? '').replace(/^prowlet: /, '')
}
const actions = () =>
  windowActions({ args: [], io: { out: () => undefined, err: () => undefined }, ports: ports() })

const waiting = (): number => {
  const row: NewNotification = {
    kind: 'draft_ready',
    jobId: null,
    repo: 'acme/api',
    number: 412,
    headSha: 'a'.repeat(40),
    title: 'Add retry to the uploader',
    summary: null,
    counts: { major: 1 },
    reviewId: '77',
    condition: null,
    episode: null,
    dry: false,
    createdAt: T0 - 2 * HOUR,
  }
  const id = store.raiseNotification(row)
  assert.notEqual(id, null)
  store.markSent(id as number, T0 - 2 * HOUR)
  return id as number
}
const job = (): NewJob => ({
  repo: 'acme/api',
  number: 412,
  headSha: 'b'.repeat(40),
  baseSha: 'c'.repeat(40),
  baseRef: 'main',
  title: 'Add retry to the uploader',
  author: 'sam',
  via: 'user',
  state: 'backlog',
  source: 'notification',
})
const seen = (): unknown =>
  store.saveCheck(
    {
      repo: 'acme/api',
      number: 412,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 5 * 60_000,
      fingerprint: null,
      detail: null,
    },
    job(),
  )

describe('the window actions run the terminal commands', () => {
  it('pause and resume answer with the sentences of `prowlet pause` and `prowlet resume`, including when nothing changes', async () => {
    const a = actions()
    const paused = await a.pause()
    assert.equal(paused.exit, 0)
    assert.equal(store.getState().paused, true)
    assert.match(paused.message, /^paused: no review starts until/)
    const again = await a.pause()
    assert.match(again.message, /^already paused/)
    assert.equal(again.message, await terminal('pause'))
    const resumed = await a.resume()
    assert.match(resumed.message, /^resumed: reviews start again/)
    assert.equal(store.getState().paused, false)
    const idle = await a.resume()
    assert.equal(idle.message, 'not paused')
    assert.equal(idle.message, await terminal('resume'))
  })

  it('dismiss marks the item touched on this Mac, logs it, and never reads the GitHub token', async () => {
    const id = waiting()
    const result = await actions().dismiss('acme/api', 412)
    assert.equal(result.exit, 0)
    assert.equal(
      result.message,
      'dismissed acme/api#412 from your inbox on this Mac only; nothing changed on GitHub',
    )
    assert.equal(
      store.listInboxCandidates(1000).some((n) => n.id === id),
      false,
    )
    assert.ok(store.listEvents(10).some((e) => e.kind === 'dismissed' && e.number === 412))
    assert.deepEqual(tokenReads, [])
    // the terminal says the same of an item that is no longer waiting
    assert.equal(
      (await actions().dismiss('acme/api', 412)).message,
      await terminal('dismiss', 'acme/api#412'),
    )
  })

  it('review again queues the job as `prowlet review` does, and says so when nothing is new', async () => {
    seen()
    const queued = await actions().reviewAgain('acme/api', 412)
    assert.equal(queued.exit, 0)
    assert.match(queued.message, /^queued acme\/api#412 \(head bbbbbbb\)/)
    assert.equal(
      (await actions().reviewAgain('acme/api', 412)).message,
      await terminal('review', 'acme/api#412'),
    )
    assert.deepEqual(tokenReads, [])
  })

  it('review again, which the Backlog list offers as Review now, moves a backlog job to the queue and adds no write path of its own', async () => {
    seen()
    assert.deepEqual(
      store.listJobs(['backlog']).map((j) => j.number),
      [412],
    )
    assert.equal((await actions().reviewAgain('acme/api', 412)).exit, 0)
    assert.deepEqual(store.listJobs(['backlog']), [])
    assert.deepEqual(
      store.listJobs(['queued']).map((j) => [j.number, j.promoted]),
      [[412, true]],
    )
  })

  it("never moves the service's pinned account, even when config.toml names another one", async () => {
    waiting()
    seen()
    const pins: string[] = []
    const base = ports()
    const other: Ports = {
      ...base,
      app: {
        ...base.app,
        readConfig: () =>
          Promise.resolve({
            kind: 'text' as const,
            text: '[github]\naccount = "someone-else"\n[watch]\nallow = "all"\n',
          }),
        pinAccount: (login) => void pins.push(login),
      },
    }
    const context = { args: [], io: { out: () => undefined, err: () => undefined }, ports: other }
    const a = windowActions(context)
    assert.equal((await a.pause()).exit, 0)
    assert.equal((await a.resume()).exit, 0)
    assert.equal((await a.reviewAgain('acme/api', 412)).exit, 0)
    assert.equal((await a.dismiss('acme/api', 412)).exit, 0)
    assert.equal((await a.postDraft('acme/api', 412)).exit, 1)
    assert.deepEqual(pins, [])
    // control: the terminal's own command, given the same ports, does pin its process to the file's account
    await main(['pause'], { out: () => undefined, err: () => undefined }, other, { version: '0' })
    assert.deepEqual(pins, ['someone-else'])
  })

  it('review again for a pull request that never asked for a review is a refusal with the terminal sentence', async () => {
    const result = await actions().reviewAgain('acme/api', 999)
    assert.equal(result.exit, 1)
    assert.match(result.message, /has not been seen asking for your review/)
    assert.doesNotMatch(result.message, /^prowlet:/)
  })

  it('answers through the handler: a dismiss from a session leaves the inbox without the item', async () => {
    waiting()
    const resolved = resolveConfig('[github]\naccount = "octo-owner"\n', 'UTC')
    assert.ok(resolved.ok)
    const handle = createLocalApi({
      version: '1.0.0',
      notes: NO_NOTES,
      token: 'T'.repeat(43),
      safeEqual,
      sessionMac: hmacBase64Url,
      randomId: () => 'code-abcdefghijklmnop',
      hmac: (k, t) => `h(${k}|${t})`,
      pages: FAKE_PAGES,
      read: () => ({ config: resolved.config, store }),
      lock: {
        inspect: () => Promise.resolve({ held: true as const, pid: 4123 }),
        acquire: () => Promise.reject(new Error('no')),
      },
      actions: actions(),
      clock: fixedClock(T0),
      refused: () => undefined,
    })
    const base: LocalApiRequest = {
      method: 'GET',
      target: '/api/inbox',
      peer: '127.0.0.1',
      port: PORT,
      host: `127.0.0.1:${PORT}`,
      origin: undefined,
      cookie: undefined,
      secFetchSite: undefined,
      fetchMetadata: false,
      authorization: undefined,
      body: () => Promise.resolve(null),
    }
    const minted = await handle({
      ...base,
      method: 'POST',
      target: '/api/code',
      authorization: `Bearer ${'T'.repeat(43)}`,
    })
    const { code } = JSON.parse(minted.body) as { code: string }
    const redeemed = await handle({
      ...base,
      method: 'POST',
      target: '/open',
      origin: 'null',
      secFetchSite: 'cross-site',
      secFetchMode: 'navigate',
      secFetchDest: 'document',
      fetchMetadata: true,
      contentType: 'application/x-www-form-urlencoded',
      body: () => Promise.resolve(`code=${code}`),
    })
    const cookie = (redeemed.setCookie ?? '').split(';')[0] as string
    const before = JSON.parse((await handle({ ...base, cookie })).body) as { needsYou: unknown[] }
    assert.equal(before.needsYou.length, 1)
    const answer = await handle({
      ...base,
      cookie,
      method: 'POST',
      target: '/api/dismiss/acme/api/412',
      origin: `http://127.0.0.1:${PORT}`,
      secFetchSite: 'same-origin',
      fetchMetadata: true,
      contentType: 'application/json',
      body: () => Promise.resolve('{}'),
    })
    assert.equal(answer.status, 200)
    const after = JSON.parse((await handle({ ...base, cookie })).body) as { needsYou: unknown[] }
    assert.equal(after.needsYou.length, 0)
  })
})
