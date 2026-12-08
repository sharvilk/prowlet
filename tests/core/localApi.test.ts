// The local API's pure handler against a real in-memory state database: every guard (peer, Host, Origin,
// session cookie, token), every endpoint's shape against the views, that the GitHub token is in no body, and the
// once-a-minute refusal log.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { resolveConfig } from '../../src/core/config.js'
import type { ProwletConfig } from '../../src/core/config.js'
import {
  ACTIVITY_ROWS,
  INBOX_CACHE_MS,
  PULL_EVENT_ROWS,
  PULL_NOTIFICATION_ROWS,
  MAX_RESPONSE_CHARS,
  MAX_SESSIONS,
  MAX_SESSION_BODY_BYTES,
  REFUSAL_LINES,
  REFUSAL_LOG_EVERY_MS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  USAGE_ATTEMPTS_SHOWN,
  createLocalApi,
  createRefusalLog,
  windowSentence,
} from '../../src/core/localApi.js'
import type {
  LocalApiHandle,
  LocalApiRequest,
  LocalApiResponse,
  RefusalKind,
} from '../../src/core/localApi.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import {
  activityDocument,
  activityView,
  healthDocument,
  inboxDocument,
  pullDocument,
  pullView,
  readHealth,
  readInbox,
  usageView,
} from '../../src/core/views.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const TOKEN = 'T'.repeat(43)
const FAKE_GITHUB_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'
const PORT = 4321
const LOCK = { held: true as const, pid: 4123 }
/** The first session id the rig hands out: the one the default request carries. */
const SID = 'sid-1'
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

function config(): ProwletConfig {
  const resolved = resolveConfig('[github]\naccount = "octo-owner"\n', 'UTC')
  assert.ok(resolved.ok)
  return resolved.config
}

type Rig = {
  handle: LocalApiHandle
  refusals: RefusalKind[]
  clock: ReturnType<typeof fixedClock>
  /** The store reads the API made, by method name. */
  reads: string[]
  /** From the next read on, the API sees this time zone. */
  setZone(zone: string): void
  /** From the next read on, the API reads this store instead (its reads are counted too). */
  setStore(other: WatchStore): void
}

/** A handler over the test store; unless `login` is false, the first session (`SID`) is already open. */
function rig(options: { login?: boolean } = {}): Rig {
  const refusals: RefusalKind[] = []
  const reads: string[] = []
  let settings = config()
  const clock = fixedClock(T0)
  let minted = 0
  const count = (inner: WatchStore): WatchStore =>
    new Proxy(inner, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver) as unknown
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          reads.push(String(name))
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      },
    })
  let counted = count(store)
  const raw = createLocalApi({
    token: TOKEN,
    safeEqual: (a, b) => a === b,
    newSessionId: () => `sid-${++minted}`,
    read: () => ({ config: settings, store: counted }),
    lock: {
      inspect: () => Promise.resolve(LOCK),
      acquire: () => Promise.reject(new Error('the API never takes the lock')),
    },
    clock,
    refused: (kind) => refusals.push(kind),
  })
  let open = options.login === false
  const handle: LocalApiHandle = async (req) => {
    if (!open) {
      open = true
      await raw(session(`{"token":"${TOKEN}"}`))
    }
    return raw(req)
  }
  return {
    handle,
    refusals,
    clock,
    reads,
    setZone: (zone) => {
      settings = { ...settings, schedule: { ...settings.schedule, timeZone: zone } }
    },
    setStore: (other) => {
      counted = count(other)
    },
  }
}

/** A request that passes every guard; each test breaks one thing. */
function request(over: Partial<LocalApiRequest> = {}): LocalApiRequest {
  return {
    method: 'GET',
    target: '/api/health',
    peer: '127.0.0.1',
    port: PORT,
    host: `127.0.0.1:${PORT}`,
    origin: undefined,
    cookie: `${SESSION_COOKIE}=${SID}`,
    body: () => Promise.resolve(null),
    ...over,
  }
}
const session = (body: string, over: Partial<LocalApiRequest> = {}): LocalApiRequest =>
  request({
    method: 'POST',
    target: '/api/session',
    cookie: undefined,
    origin: `http://127.0.0.1:${PORT}`,
    body: () => Promise.resolve(body),
    ...over,
  })

const FORBIDDEN = '{"error":"forbidden"}'
const parse = (answer: LocalApiResponse): unknown => JSON.parse(answer.body)

const row = (over: Partial<NewNotification> = {}): NewNotification => ({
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
  ...over,
})
const sent = (over: Partial<NewNotification> = {}, at = T0 - 2 * HOUR): number => {
  const id = store.raiseNotification(row(over))
  assert.notEqual(id, null)
  store.markSent(id as number, at)
  return id as number
}
const job = (n: number): NewJob => ({
  repo: 'acme/api',
  number: n,
  headSha: 'b'.repeat(40),
  baseSha: 'c'.repeat(40),
  baseRef: 'main',
  title: 'Add retry to the uploader',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
})
const enqueue = (n: number): void => {
  store.saveCheck(
    {
      repo: 'acme/api',
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 5 * MIN,
      fingerprint: null,
      detail: null,
    },
    job(n),
  )
}

describe('the guards', () => {
  it('refuses a peer that is not the loopback address, and a missing peer', async () => {
    const r = rig()
    for (const peer of ['10.0.0.5', '192.168.1.9', '::1', '127.0.0.2', '', undefined]) {
      const answer = await r.handle(request({ peer }))
      assert.equal(answer.status, 403)
      assert.equal(answer.body, FORBIDDEN)
    }
    assert.equal((await r.handle(request({ peer: '::ffff:127.0.0.1' }))).status, 200)
    assert.deepEqual(new Set(r.refusals), new Set(['peer']))
  })

  it('refuses a request with a missing or wrong cookie', async () => {
    const r = rig()
    const wrong = [
      undefined,
      '',
      `${SESSION_COOKIE}=`,
      `${SESSION_COOKIE}=${'x'.repeat(43)}`,
      `other=${SID}`,
      `x${SESSION_COOKIE}=${SID}`,
      `${SESSION_COOKIE}=${TOKEN}`,
      `${SESSION_COOKIE}=${SID}x`,
    ]
    for (const cookie of wrong) {
      const answer = await r.handle(request({ cookie }))
      assert.equal(answer.status, 403, String(cookie))
      assert.equal(answer.body, FORBIDDEN)
    }
    assert.deepEqual(new Set(r.refusals), new Set(['cookie']))
    const ok = await r.handle(request({ cookie: `a=b; ${SESSION_COOKIE}=${SID}; c=d` }))
    assert.equal(ok.status, 200)
  })

  it('needs the cookie on every /api path, a path that does not exist included', async () => {
    const r = rig()
    for (const target of ['/api/inbox', '/api/nothing', '/api/', '/api/pull/a/b/1']) {
      const answer = await r.handle(request({ target, cookie: undefined }))
      assert.equal(answer.status, 403, target)
    }
  })

  it('refuses a wrong token at /api/session and sets no cookie', async () => {
    const r = rig()
    for (const body of ['{"token":"nope"}', `{"token":"${TOKEN}x"}`, `{"token":""}`]) {
      const answer = await r.handle(session(body))
      assert.equal(answer.status, 403)
      assert.equal(answer.body, FORBIDDEN)
      assert.equal(answer.setCookie, undefined)
    }
    assert.deepEqual(new Set(r.refusals), new Set(['token']))
  })

  it('swaps the token for a session id in an HttpOnly, SameSite=Strict, Path=/ cookie with a 12 hour life', async () => {
    const r = rig({ login: false })
    const answer = await r.handle(session(`{"token":"${TOKEN}"}`))
    assert.equal(answer.status, 200)
    assert.equal(answer.body, '{"ok":true}')
    assert.equal(
      answer.setCookie,
      `${SESSION_COOKIE}=${SID}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`,
    )
    assert.equal(SESSION_TTL_MS, 12 * HOUR)
    assert.equal(answer.setCookie?.includes(TOKEN), false, 'the cookie never carries the token')
    assert.equal((await r.handle(request())).status, 200)
  })

  it('refuses the token itself as a cookie: only a minted session id opens the API', async () => {
    const r = rig()
    const answer = await r.handle(request({ cookie: `${SESSION_COOKIE}=${TOKEN}` }))
    assert.equal(answer.status, 403)
    assert.deepEqual(r.refusals, ['cookie'])
  })

  it('ends a session after 12 hours, and not before', async () => {
    const r = rig()
    assert.equal((await r.handle(request())).status, 200)
    r.clock.set(T0 + SESSION_TTL_MS - 1)
    assert.equal((await r.handle(request())).status, 200)
    r.clock.set(T0 + SESSION_TTL_MS)
    assert.equal((await r.handle(request())).status, 403)
  })

  it('keeps at most 16 sessions: minting one more drops the oldest', async () => {
    const r = rig()
    for (let n = 2; n <= MAX_SESSIONS + 1; n++) {
      const answer = await r.handle(session(`{"token":"${TOKEN}"}`))
      assert.match(answer.setCookie ?? '', new RegExp(`^${SESSION_COOKIE}=sid-${n};`))
    }
    assert.equal(MAX_SESSIONS, 16)
    const cookie = (n: number): string => `${SESSION_COOKIE}=sid-${n}`
    assert.equal((await r.handle(request({ cookie: cookie(1) }))).status, 403, 'the oldest is gone')
    assert.equal((await r.handle(request({ cookie: cookie(2) }))).status, 200)
    assert.equal((await r.handle(request({ cookie: cookie(MAX_SESSIONS + 1) }))).status, 200)
  })

  it('answers a session body that is not a token with 400, and one that is too large with 413', async () => {
    const r = rig()
    for (const body of ['', 'not json', '{}', '{"token":5}', 'null', '[]']) {
      assert.equal((await r.handle(session(body))).status, 400, body)
    }
    const large = await r.handle(session('', { body: () => Promise.resolve(null) }))
    assert.equal(large.status, 413)
    assert.equal(MAX_SESSION_BODY_BYTES, 1024)
  })

  it('refuses a bad Host: another name, a look-alike, a wrong port and none', async () => {
    const r = rig()
    const hosts = [
      'evil.example',
      `evil.example:${PORT}`,
      `127.0.0.1.evil:${PORT}`,
      `127.0.0.1.evil.example:${PORT}`,
      `evil.com:${PORT}@127.0.0.1:${PORT}`,
      '127.0.0.1',
      `127.0.0.1:${PORT + 1}`,
      `127.0.0.1:${PORT} `,
      `LOCALHOST:${PORT}`,
      `localhost:${PORT}`,
      `[::1]:${PORT}`,
      '',
      undefined,
    ]
    for (const host of hosts) {
      const answer = await r.handle(request({ host }))
      assert.equal(answer.status, 403, String(host))
      assert.equal(answer.body, FORBIDDEN)
    }
    assert.deepEqual(new Set(r.refusals), new Set(['host']))
    assert.equal((await r.handle(request({ host: `127.0.0.1:${PORT}` }))).status, 200)
  })

  it('checks the Host before the cookie and the token, so a rebinding page learns nothing', async () => {
    const r = rig()
    const answer = await r.handle(
      session(`{"token":"${TOKEN}"}`, {
        host: `evil.example:${PORT}`,
        origin: 'http://evil.example',
      }),
    )
    assert.equal(answer.status, 403)
    assert.equal(answer.setCookie, undefined)
    assert.deepEqual(r.refusals, ['host'])
  })

  it('refuses a POST whose Origin is bad or missing, with the right token in the body', async () => {
    const r = rig()
    const origins = [
      undefined,
      '',
      'null',
      'http://evil.example',
      `http://evil.example:${PORT}`,
      `https://127.0.0.1:${PORT}`,
      `http://127.0.0.1:${PORT + 1}`,
      `http://127.0.0.1:${PORT}/`,
      `http://localhost:${PORT}`, // the page is at 127.0.0.1: a write from the other name is another origin
    ]
    for (const origin of origins) {
      const answer = await r.handle(session(`{"token":"${TOKEN}"}`, { origin }))
      assert.equal(answer.status, 403, String(origin))
      assert.equal(answer.body, FORBIDDEN)
      assert.equal(answer.setCookie, undefined)
    }
    assert.deepEqual(new Set(r.refusals), new Set(['origin']))
    const own = await r.handle(session(`{"token":"${TOKEN}"}`))
    assert.equal(own.status, 200)
  })

  it('refuses any POST with a bad Origin, whatever the path', async () => {
    const r = rig()
    for (const target of ['/api/inbox', '/api/pull/acme/api/1', '/', '/api/nothing']) {
      const answer = await r.handle(request({ method: 'POST', target, origin: undefined }))
      assert.equal(answer.status, 403, target)
    }
  })

  it('has no write: every method but GET (and POST at /api/session) is 405 or 404', async () => {
    const r = rig()
    const origin = `http://127.0.0.1:${PORT}`
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      for (const target of ['/api/inbox', '/api/health', '/api/pull/acme/api/1']) {
        const answer = await r.handle(request({ method, target, origin }))
        assert.equal(answer.status, 405, `${method} ${target}`)
      }
    }
    assert.equal((await r.handle(request({ target: '/api/session' }))).status, 405)
  })
})

describe('the endpoints', () => {
  it('/api/inbox is exactly the document `prowlet inbox --json` prints', async () => {
    sent({}, T0 - 2 * HOUR)
    sent(
      { kind: 'approved', repo: 'acme/auth', number: 31, title: 'Bump', counts: null },
      T0 - 12 * MIN,
    )
    const answer = await rig().handle(request({ target: '/api/inbox' }))
    assert.equal(answer.status, 200)
    const expected = JSON.stringify(inboxDocument(readInbox(store, LOCK, 'UTC', T0)))
    assert.equal(answer.body, expected)
    const body = parse(answer) as { version: number; needsYou: unknown[]; recent: unknown[] }
    assert.equal(body.version, 1)
    assert.equal(body.needsYou.length, 1)
    assert.equal(body.recent.length, 1)
  })

  it('/api/health is the health view', async () => {
    enqueue(1)
    store.patchState({
      lastPassAt: T0 - MIN,
      paused: true,
      pausedAt: T0 - HOUR,
      throttle: { streak: 1, until: T0 + HOUR },
    })
    const answer = await rig().handle(request({ target: '/api/health' }))
    assert.equal(answer.body, JSON.stringify(healthDocument(readHealth(store, LOCK, 'UTC', T0))))
    const body = parse(answer) as {
      service: { running: boolean; pid: number }
      queue: { queued: number }
      lastCheckAt: string
      paused: { since: string }
      throttle: { until: string }
    }
    assert.equal(body.lastCheckAt, new Date(T0 - MIN).toISOString())
    assert.equal(body.paused.since, new Date(T0 - HOUR).toISOString())
    assert.equal(body.throttle.until, new Date(T0 + HOUR).toISOString())
    assert.deepEqual(body.service, { running: true, pid: 4123 })
    assert.equal(body.queue.queued, 1)
  })

  it('/api/pull/:owner/:repo/:number is pullView of that pull request', async () => {
    enqueue(412)
    enqueue(7)
    sent({}, T0 - 2 * HOUR)
    store.addEvent(
      { kind: 'review_started', repo: 'acme/api', number: 412, headSha: null, detail: 'started' },
      T0 - HOUR,
    )
    const answer = await rig().handle(request({ target: '/api/pull/acme/api/412' }))
    assert.equal(answer.status, 200)
    const expected = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: store.listRecent(500),
      jobs: store.listPullJobs('acme/api', 412, 100),
      outcomes: store.listOutcomes('acme/api', 412),
      events: store.listEvents(500),
      state: store.getState(),
      now: T0,
    })
    assert.equal(answer.body, JSON.stringify({ ...pullDocument(expected), truncated: false }))
    const body = parse(answer) as {
      repo: string
      number: number
      url: string
      truncated: boolean
      jobs: { at: string }[]
      outcomes: { at: string }[]
      notifications: { at: string; ageMs: number }[]
      activity: { at: string }[]
    }
    for (const row of [...body.jobs, ...body.notifications, ...body.activity]) {
      assert.match(row.at, ISO)
    }
    assert.equal(typeof body.notifications[0]?.ageMs, 'number')
    assert.equal(body.truncated, false)
    assert.equal(body.url, 'https://github.com/acme/api/pull/412')
    assert.equal(body.jobs.length, 1)
    assert.equal(body.notifications.length, 1)
    assert.equal(body.activity.length, 1)
  })

  it('reads a pull request by its lower-case key, as `prowlet dismiss` does', async () => {
    enqueue(5)
    const answer = await rig().handle(request({ target: '/api/pull/ACME/Api/5' }))
    const body = parse(answer) as { repo: string; jobs: unknown[] }
    assert.equal(body.repo, 'acme/api')
    assert.equal(body.jobs.length, 1)
  })

  it('answers 404 for a pull path whose repository or number is not plain', async () => {
    const r = rig()
    const targets = [
      '/api/pull/acme/api/0',
      '/api/pull/acme/api/-1',
      '/api/pull/acme/api/1.5',
      '/api/pull/acme/api/abc',
      '/api/pull/acme/api/01',
      '/api/pull/acme/api/1234567890',
      '/api/pull/acme/api/99999999999999999999',
      '/api/pull/acme/../1',
      '/api/pull/../api/1',
      '/api/pull/./api/1',
      '/api/pull/ac%6De/api/1',
      '/api/pull/acme/api/1/',
      '/api/pull/acme/api',
      '/api/pull/acme/ap i/1',
      '/api/pull/acme/api%2F..%2Fx/1',
    ]
    for (const target of targets) {
      const answer = await r.handle(request({ target }))
      assert.equal(answer.status, 404, target)
      assert.equal(answer.body, '{"error":"not found"}')
    }
  })

  it('ignores a query string', async () => {
    const answer = await rig().handle(request({ target: '/api/health?x=1' }))
    assert.equal(answer.status, 200)
  })

  it('/api/usage is usageView over the last 30 days, the newest attempts only', async () => {
    const passes = [
      {
        pass: 'correctness' as const,
        usage: {
          inputTokens: 3,
          outputTokens: 1000,
          cacheReadTokens: 10,
          cacheWriteTokens: 10,
          costUsd: 1,
          turns: 5,
          durationMs: 1000,
          apiDurationMs: 900,
          models: [],
        },
      },
    ]
    for (let n = 1; n <= USAGE_ATTEMPTS_SHOWN + 5; n++) {
      store.recordUsage(
        { jobId: n, repo: 'acme/api', number: n, outcome: 'done' },
        passes,
        T0 - n * MIN,
      )
    }
    store.recordUsage(
      { jobId: 999, repo: 'acme/old', number: 1, outcome: 'done' },
      passes,
      T0 - 40 * 24 * HOUR,
    )
    const answer = await rig().handle(request({ target: '/api/usage' }))
    const body = parse(answer) as {
      windowDays: number
      attempts: { repo: string; number: number; at: string }[]
      totals: Record<string, { attempts: number }>
    }
    const view = usageView(store.listUsage(T0 - 30 * 24 * HOUR), 'UTC', T0)
    assert.equal(body.windowDays, 30)
    assert.equal(body.attempts.length, USAGE_ATTEMPTS_SHOWN)
    assert.deepEqual(
      body.attempts,
      view.attempts
        .slice(0, USAGE_ATTEMPTS_SHOWN)
        .map((a) => ({ ...JSON.parse(JSON.stringify(a)), at: new Date(a.at).toISOString() })),
    )
    assert.ok(body.attempts.every((a) => ISO.test(a.at)))
    assert.deepEqual(Object.keys(body.totals), ['today', 'last7Days', 'last30Days'])
    assert.deepEqual(body.totals, {
      today: JSON.parse(JSON.stringify(view.totals.today)),
      last7Days: JSON.parse(JSON.stringify(view.totals.last7Days)),
      last30Days: JSON.parse(JSON.stringify(view.totals.allTime)),
    })
    assert.equal(body.totals['last30Days']?.attempts, USAGE_ATTEMPTS_SHOWN + 5)
    assert.equal(
      body.attempts.some((a) => a.repo === 'acme/old'),
      false,
    )
  })

  it('/api/activity is the newest history rows, newest first, cut to a limit', async () => {
    for (let n = 1; n <= ACTIVITY_ROWS + 20; n++) {
      store.addEvent(
        { kind: 'pass', repo: null, number: null, headSha: null, detail: `row ${n}` },
        T0 + n,
      )
    }
    const answer = await rig().handle(request({ target: '/api/activity' }))
    const body = parse(answer) as { activity: { id: number; at: string; detail: string }[] }
    assert.equal(body.activity.length, ACTIVITY_ROWS)
    assert.equal(body.activity[0]?.detail, `row ${ACTIVITY_ROWS + 20}`)
    assert.deepEqual(
      body.activity,
      JSON.parse(
        JSON.stringify(
          activityDocument(activityView(store.listEvents(ACTIVITY_ROWS), ACTIVITY_ROWS)),
        ),
      ),
    )
    assert.ok(body.activity.every((a) => ISO.test(a.at)))
  })

  it('/api/pull says `truncated` when the notification or event read hit its cap, and not at the cap', async () => {
    const r = rig()
    const flag = async (): Promise<boolean> =>
      (parse(await r.handle(request({ target: '/api/pull/acme/api/1' }))) as { truncated: boolean })
        .truncated
    for (let n = 1; n <= PULL_EVENT_ROWS; n++) {
      store.addEvent({ kind: 'pass', repo: null, number: null, headSha: null, detail: 'x' }, T0 + n)
    }
    assert.equal(await flag(), false, 'exactly the cap is everything there is')
    store.addEvent({ kind: 'pass', repo: null, number: null, headSha: null, detail: 'x' }, T0)
    assert.equal(await flag(), true)
  })

  it('/api/pull says `truncated` for the notification read too', async () => {
    const r = rig()
    for (let n = 1; n <= PULL_NOTIFICATION_ROWS; n++) sent({ number: n + 1000 })
    const read = async (): Promise<boolean> =>
      (parse(await r.handle(request({ target: '/api/pull/acme/api/1' }))) as { truncated: boolean })
        .truncated
    assert.equal(await read(), false)
    sent({ number: 5000 })
    assert.equal(await read(), true)
  })

  it('answers 404 with a fixed body for a path that is not an endpoint', async () => {
    const r = rig()
    for (const target of [
      '/',
      '/index.html',
      '/api',
      '/api/',
      '/api/nothing',
      '/api/inbox/',
      '/other',
    ]) {
      const answer = await r.handle(request({ target }))
      assert.equal(answer.status, 404, target)
      assert.equal(answer.body, '{"error":"not found"}')
    }
  })

  it('answers 500 with a fixed body when a read fails, never the failure', async () => {
    store.getState = () => {
      throw new Error(`the disk said ${FAKE_GITHUB_TOKEN}`)
    }
    const answer = await rig().handle(request({ target: '/api/health' }))
    assert.equal(answer.status, 500)
    assert.equal(answer.body, '{"error":"the service could not answer"}')
  })

  it('keeps the fullest inbox under the cap: 1000 waiting items with full-length text', async () => {
    for (let n = 1; n <= 1000; n++) {
      sent({ number: n, title: 'x'.repeat(200), summary: 'y'.repeat(300) }, T0 - HOUR)
    }
    const answer = await rig().handle(request({ target: '/api/inbox' }))
    assert.equal(answer.status, 200)
    assert.ok(answer.body.length < MAX_RESPONSE_CHARS, `${answer.body.length} characters`)
    assert.equal((parse(answer) as { needsYou: unknown[] }).needsYou.length, 1000)
  })
})

describe('the inbox cache', () => {
  const inbox = (r: Rig): Promise<LocalApiResponse> => r.handle(request({ target: '/api/inbox' }))
  const scans = (r: Rig): number => r.reads.filter((name) => name === 'listInboxCandidates').length

  it('reads once for calls inside the window, and again after a change or when the window ends', async () => {
    const r = rig()
    const first = await inbox(r)
    assert.equal(scans(r), 1)
    r.clock.set(T0 + INBOX_CACHE_MS - 1)
    const second = await inbox(r)
    assert.equal(second.body, first.body)
    assert.equal(scans(r), 1, 'inside the window: served from the cache')

    sent({ title: 'Changed after the first read' })
    const third = await inbox(r)
    assert.equal(scans(r), 2, 'a change in the store: read again')
    assert.match(third.body, /Changed after the first read/)

    r.clock.set(T0 + INBOX_CACHE_MS - 1 + INBOX_CACHE_MS - 1)
    await inbox(r)
    assert.equal(scans(r), 2)
    r.clock.set(T0 + INBOX_CACHE_MS - 1 + INBOX_CACHE_MS)
    await inbox(r)
    assert.equal(scans(r), 3, 'the window ended: read again')
  })

  it('reads again when the time zone changes', async () => {
    const r = rig()
    await inbox(r)
    await inbox(r)
    assert.equal(scans(r), 1)
    r.setZone('America/Los_Angeles')
    await inbox(r)
    assert.equal(scans(r), 2, 'another zone is another answer')
  })

  it('reads again when it is given another store', async () => {
    const r = rig()
    await inbox(r)
    const other = await openWatchStore(':memory:')
    try {
      r.setStore(other)
      await inbox(r)
      assert.equal(scans(r), 2, 'another store is another answer')
    } finally {
      other.close()
    }
  })

  it('reads again when the clock steps backwards', async () => {
    const r = rig()
    await inbox(r)
    r.clock.set(T0 - 1000)
    await inbox(r)
    assert.equal(scans(r), 2, 'a clock behind the cached answer is not a fresh cache')
  })

  it('keeps no answer for a failed read', async () => {
    const r = rig()
    store.listInboxCandidates = () => {
      throw new Error('the disk said no')
    }
    assert.equal((await inbox(r)).status, 500)
    assert.equal((await inbox(r)).status, 500)
  })
})

describe('the GitHub token', () => {
  it('is in no endpoint body (the handler holds no token source at all)', async () => {
    // A recognisable token in the places a stranger or a log could put one.
    sent({ title: `Use ${FAKE_GITHUB_TOKEN} here`, summary: `see ${FAKE_GITHUB_TOKEN}` })
    enqueue(412)
    store.addEvent(
      {
        kind: 'pass',
        repo: 'acme/api',
        number: 412,
        headSha: null,
        detail: `leaked ${FAKE_GITHUB_TOKEN}`,
      },
      T0,
    )
    store.patchState({ lastFailure: { kind: 'auth', message: FAKE_GITHUB_TOKEN, at: T0 } })
    const r = rig()
    const paths = [
      '/api/inbox',
      '/api/health',
      '/api/pull/acme/api/412',
      '/api/usage',
      '/api/activity',
      '/api/pull/acme/api/9',
      '/api/nothing',
    ]
    const bodies: string[] = []
    for (const target of paths) {
      bodies.push((await r.handle(request({ target }))).body)
      bodies.push((await r.handle(request({ target, cookie: undefined }))).body)
      bodies.push((await r.handle(request({ target, host: 'evil.example' }))).body)
    }
    const posted = await r.handle(session(`{"token":"${FAKE_GITHUB_TOKEN}"}`))
    bodies.push(posted.body, posted.setCookie ?? '')
    for (const body of bodies) {
      assert.equal(body.includes(FAKE_GITHUB_TOKEN), false)
      assert.equal(body.includes('ghp_'), false)
    }
    assert.ok(bodies.some((body) => body.includes('Add retry') || body.includes('Use ')))
  })
})

describe('the refusal log', () => {
  it('says each kind once a minute, with its fixed line', () => {
    const clock = fixedClock(T0)
    const lines: string[] = []
    const log = createRefusalLog({ clock, say: (line) => lines.push(line) })
    log('host')
    log('host')
    log('cookie')
    assert.deepEqual(lines, [REFUSAL_LINES.host, REFUSAL_LINES.cookie])
    clock.set(T0 + REFUSAL_LOG_EVERY_MS - 1)
    log('host')
    assert.equal(lines.length, 2)
    clock.set(T0 + REFUSAL_LOG_EVERY_MS)
    log('host')
    assert.deepEqual(lines, [REFUSAL_LINES.host, REFUSAL_LINES.cookie, REFUSAL_LINES.host])
  })

  it('has a line for every kind and none that repeats a request', () => {
    for (const kind of ['peer', 'host', 'origin', 'cookie', 'token'] as const) {
      assert.match(REFUSAL_LINES[kind], /^window: refused [a-z ]+$/)
    }
  })
})

describe('windowSentence', () => {
  it('words each state', () => {
    assert.equal(windowSentence(null, 5), null)
    assert.equal(
      windowSentence({ port: 47615, error: null, pid: 5 }, 5),
      'local API on 127.0.0.1:47615',
    )
    assert.equal(
      windowSentence({ port: 47615, error: 'in_use', pid: 5 }, 5),
      'window unavailable: port 47615 in use; set window.port',
    )
    assert.match(
      windowSentence({ port: 47615, error: 'failed', pid: 5 }, 5) ?? '',
      /^window unavailable: could not start on port 47615/,
    )
  })

  it("says nothing for a status that is not the lock holder's, or when nobody holds the lock", () => {
    assert.equal(windowSentence({ port: 47615, error: null, pid: 5 }, 6), null)
    assert.equal(windowSentence({ port: 47615, error: null, pid: 5 }, null), null)
  })
})
