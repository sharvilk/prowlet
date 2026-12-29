// The local API's pure handler against a real in-memory state database: every guard (peer, Host, Origin,
// session cookie, token), every endpoint's shape against the views, that the GitHub token is in no body, and the
// once-a-minute refusal log.

import { findingsViewOf } from '../../src/core/findingDismissals.js'
import { WITHDRAWN_LINES } from '../../src/core/history.js'
import { REVIEW_STARTED, figuresFrom } from '../../src/core/rowFigures.js'
import assert from 'node:assert/strict'
import { pullStory } from '../../src/core/pullStory.js'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { resolveConfig } from '../../src/core/config.js'
import type { ProwletConfig } from '../../src/core/config.js'
import {
  ACTIVITY_ROWS,
  INBOX_CACHE_MS,
  PULSE_CACHE_MS,
  PULL_JOBS,
  MAX_RESPONSE_CHARS,
  MAX_FINDING_BODY_BYTES,
  MAX_SESSION_BODY_BYTES,
  CODE_TTL_MS,
  MAX_CODES,
  PAGE_HEADERS,
  FONT_FILES,
  FONT_LICENCES,
  PAGE_ROUTES,
  PROOF_LABEL,
  REFUSAL_LINES,
  REFUSAL_LOG_EVERY_MS,
  SESSION_COOKIE,
  SESSION_LABEL,
  SESSION_SKEW_MS,
  SESSION_SLIDE_MS,
  SESSION_TTL_MS,
  TOKEN_RECHECK_MS,
  USAGE_ATTEMPTS_SHOWN,
  createLocalApi,
  createRefusalLog,
  windowProof,
  windowSentence,
} from '../../src/core/localApi.js'
import type {
  LocalApiDeps,
  LocalApiHandle,
  LocalApiRequest,
  LocalApiResponse,
  PageFiles,
  RefusalKind,
} from '../../src/core/localApi.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { NewJob, NewReviewRecord, WatchStore } from '../../src/core/watch-ports.js'
import {
  activityDocument,
  activityView,
  healthDocument,
  inboxDocument,
  standingApprovals,
  pullDocument,
  pullView,
  readHealth,
  PULL_EVENT_ROWS,
  PULL_NOTIFICATION_ROWS,
  readInbox,
  settingsDocument,
  usageView,
} from '../../src/core/views.js'
import { botsDocument } from '../../src/core/listsView.js'
import { formatLock } from '../../src/core/lockfile.js'
import type { LockPort } from '../../src/core/lockfile.js'
import type { ProcessPort, Ran, TokenRead } from '../../src/core/ports.js'
import { fileLock } from '../../src/ports/lockfile.js'
import { hmacBase64Url, safeEqual } from '../../src/ports/window.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { NO_NOTES, FAKE_PAGES, fixedClock, recordingActions } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const TOKEN = 'T'.repeat(43)
const FAKE_GITHUB_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'
const PORT = 4321
const LOCK = { held: true as const, pid: 4123 }
/** The session cookie value for `token`, issued at `at` milliseconds. */
const signedOver = (token: string, times: string): string =>
  `v1.${times}.${hmacBase64Url(token, `${SESSION_LABEL}${times}`)}`
const signed = (token: string, at: number): string => signedOver(token, `${at}`)
/** The version every handler of this file says it is. */
const APP_VERSION = '9.8.7'
/** The session the default request carries: signed with the rig's token at the start of the test clock. */
const SID = signed(TOKEN, T0)
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

function config(extra = ''): ProwletConfig {
  const resolved = resolveConfig(`[github]\naccount = "octo-owner"\n${extra}`, 'UTC')
  assert.ok(resolved.ok)
  return resolved.config
}

type Rig = {
  handle: LocalApiHandle
  refusals: RefusalKind[]
  /** The codes the API said it spent, in order. */
  spentCodes: string[]
  clock: ReturnType<typeof fixedClock>
  /** The store reads the API made, by method name. */
  reads: string[]
  /** From the next read on, the API sees this time zone. */
  setZone(zone: string): void
  /** From the next read on, the API reads this store instead (its reads are counted too). */
  setStore(other: WatchStore): void
  /** Asks the command-line path for a one-time code; the answer as the handler gave it. */
  mintAnswer(over?: Partial<LocalApiRequest>): Promise<LocalApiResponse>
  /** A fresh one-time code. */
  mint(): Promise<string>
  /** Each action the handler ran, as the fake recorded it ("pause", "dismiss acme/api#412"). */
  actionCalls: string[]
  /** From the next action on, the commands answer with this. */
  setActionResult(result: { exit: number; message: string }): void
}

/** A handler over the test store; unless `login` is false, the first session (`SID`) is already open. */
function rig(
  options: { login?: boolean; pages?: PageFiles | null; lock?: LockPort; toml?: string } = {},
): Rig {
  const pagesFor = options.pages
  let codesMade = 0
  const refusals: RefusalKind[] = []
  const spentCodes: string[] = []
  const reads: string[] = []
  let settings = config(options.toml)
  const clock = fixedClock(T0)
  let actionResult = { exit: 0, message: 'done' }
  const recorded = recordingActions()
  const actions = {
    pause: () => recorded.actions.pause().then(() => actionResult),
    resume: () => recorded.actions.resume().then(() => actionResult),
    reviewAgain: (repo: string, number: number) =>
      recorded.actions.reviewAgain(repo, number).then(() => actionResult),
    dismiss: (repo: string, number: number) =>
      recorded.actions.dismiss(repo, number).then(() => actionResult),
    dismissFinding: (
      repo: string,
      number: number,
      id: string,
      reason: string,
      seen: { head: string; ref: string },
      includeSameTitle: boolean,
      remember?: boolean,
    ) =>
      recorded.actions
        .dismissFinding(repo, number, id, reason, seen, includeSameTitle, remember)
        .then(() => actionResult),
    undismissFinding: (
      repo: string,
      number: number,
      id: string,
      seen: { head: string; ref: string },
    ) => recorded.actions.undismissFinding(repo, number, id, seen).then(() => actionResult),
    postDraft: (repo: string, number: number) =>
      recorded.actions.postDraft(repo, number).then(() => actionResult),
    rememberNote: (repo: string, text: string) =>
      recorded.actions.rememberNote(repo, text).then(() => actionResult),
    removeNote: (id: string) => recorded.actions.removeNote(id).then(() => actionResult),
    ask: (repo: string, number: number, question: string) =>
      recorded.actions.ask(repo, number, question),
    cancelAsk: (repo: string, number: number) => recorded.actions.cancelAsk(repo, number),
  }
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
    version: APP_VERSION,
    notes: NO_NOTES,
    token: TOKEN,
    safeEqual,
    sessionMac: hmacBase64Url,
    randomId: () => `code-${++codesMade}-abcdefghijklmnop`,
    hmac: hmacOf,
    pages: pagesFor === undefined ? FAKE_PAGES : pagesFor,
    read: () => ({ config: settings, store: counted }),
    lock: options.lock ?? {
      inspect: () => Promise.resolve(LOCK),
      acquire: () => Promise.reject(new Error('the API never takes the lock')),
    },
    actions,
    clock,
    refused: (kind) => refusals.push(kind),
    codeSpent: (code) => spentCodes.push(code),
  })
  const mintAnswer = (over: Partial<LocalApiRequest> = {}): Promise<LocalApiResponse> =>
    raw(
      request({
        method: 'POST',
        target: '/api/code',
        cookie: undefined,
        authorization: `Bearer ${TOKEN}`,
        ...over,
      }),
    )
  const mint = async (): Promise<string> =>
    (JSON.parse((await mintAnswer()).body) as { code: string }).code
  let open = options.login === false
  const handle: LocalApiHandle = async (req) => {
    if (!open) {
      open = true
      await raw(session(await mint()))
    }
    return raw(req)
  }
  return {
    mintAnswer,
    mint,
    handle,
    refusals,
    spentCodes,
    clock,
    reads,
    setZone: (zone) => {
      settings = { ...settings, schedule: { ...settings.schedule, timeZone: zone } }
    },
    setStore: (other) => {
      counted = count(other)
    },
    actionCalls: recorded.calls,
    setActionResult: (result) => {
      actionResult = result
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
    secFetchSite: undefined,
    fetchMetadata: false,
    authorization: undefined,
    body: () => Promise.resolve(null),
    ...over,
  }
}

const hmacOf = (key: string, text: string): string => `h(${key}|${text})`
/** The request Chrome sends when the launcher file's form is submitted (measured; see the redeem tests). */
const session = (code: string, over: Partial<LocalApiRequest> = {}): LocalApiRequest =>
  request({
    method: 'POST',
    target: '/open',
    cookie: undefined,
    origin: 'null',
    secFetchSite: 'cross-site',
    secFetchMode: 'navigate',
    secFetchDest: 'document',
    fetchMetadata: true,
    contentType: 'application/x-www-form-urlencoded',
    body: () => Promise.resolve(`code=${encodeURIComponent(code)}`),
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

/** A job for the head given, so one pull request can hold many jobs (a new head replaces the older job). */
const enqueueHead = (n: number, headSha: string): void => {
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
    { ...job(n), headSha },
  )
}

/** A finished review of a claimed job with one major finding and a draft, unless the test says otherwise. */
const saveReview = (
  claimed: { id: number; headSha: string; baseSha: string },
  over: Partial<NewReviewRecord> = {},
): void => {
  store.saveReviewRecord({
    jobId: claimed.id,
    repo: 'acme/api',
    number: 412,
    headSha: claimed.headSha,
    baseSha: claimed.baseSha,
    gate: 'REVISE',
    reasons: ['surviving_finding'],
    findingsText: '',
    findings: [
      {
        id: 'f1',
        severity: 'major',
        category: 'correctness',
        file: 'src/uploader.ts',
        line: 12,
        endLine: null,
        text: 'The retry runs late\nIt retries after the file is gone.',
        kept: true,
        lens: 'correctness',
        verdict: 'confirmed',
      },
    ],
    draftText: 'body',
    coverage: { readInFull: ['src/uploader.ts'], diffOnly: [], deleted: [], binary: [] },
    lenses: [{ lens: 'correctness', ran: true, findings: 1, why: null }],
    postedKind: 'draft',
    reviewId: 5150,
    model: null,
    costUsd: 0.5,
    costPartial: false,
    inputTokens: null,
    outputTokens: 900,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: T0 - 2 * HOUR,
    ...over,
  })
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

  it('refuses a wrong, unknown, empty or reused code at /open with the signed-out page and sets no cookie', async () => {
    const r = rig()
    const code = await r.mint()
    for (const bad of ['nope', `${code}x`, '', TOKEN]) {
      const answer = await r.handle(session(bad))
      assert.equal(answer.status, 403, bad)
      assert.match(answer.body, /Open PRowlet again/)
      assert.match(answer.body, /Choose "Open PRowlet" in the owl's menu, or run "prowlet open"/)
      assert.equal(answer.contentType, 'text/html; charset=utf-8')
      assert.equal(answer.headers, PAGE_HEADERS)
      assert.equal(answer.setCookie, undefined)
      assert.equal(answer.body.includes(bad === '' ? 'NOPE' : bad), false, 'the code is not echoed')
    }
    assert.deepEqual(new Set(r.refusals), new Set(['code']))
    assert.equal((await r.handle(session(code))).status, 303)
  })

  it('does not swap the long-lived token for a session: a form without a code is 400, the token as a code is refused', async () => {
    const r = rig()
    const answer = await r.handle(session('', { body: () => Promise.resolve(`token=${TOKEN}`) }))
    assert.equal(answer.status, 400)
    assert.equal(answer.setCookie, undefined)
    const asCode = await r.handle(session(TOKEN))
    assert.equal(asCode.status, 403)
    assert.deepEqual(r.refusals, ['code'])
  })

  it('answers a redeem with 303 to / and a signed session in an HttpOnly, SameSite=Strict, Path=/ cookie with a 400 day life', async () => {
    const r = rig({ login: false })
    const answer = await r.handle(session(await r.mint()))
    assert.equal(answer.status, 303)
    assert.equal(answer.body, '')
    assert.deepEqual(answer.headers, { Location: '/' })
    assert.equal(
      answer.setCookie,
      `${SESSION_COOKIE}=${signed(TOKEN, T0)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=34560000`,
    )
    assert.match(signed(TOKEN, T0), /^v1\.\d{13}\.[A-Za-z0-9_-]{43}$/)
    assert.equal(SESSION_TTL_MS, 400 * 24 * HOUR)
    assert.equal(answer.setCookie?.includes(TOKEN), false, 'the cookie never carries the token')
    assert.equal((await r.handle(request())).status, 200)
  })

  it('refuses the token itself as a cookie: only a minted session id opens the API', async () => {
    const r = rig()
    const answer = await r.handle(request({ cookie: `${SESSION_COOKIE}=${TOKEN}` }))
    assert.equal(answer.status, 403)
    assert.deepEqual(r.refusals, ['cookie'])
  })

  it('ends a session after 400 days, and not before', async () => {
    const r = rig()
    assert.equal((await r.handle(request())).status, 200)
    r.clock.set(T0 + SESSION_TTL_MS - 1)
    assert.equal((await r.handle(request())).status, 200)
    r.clock.set(T0 + SESSION_TTL_MS)
    assert.equal((await r.handle(request())).status, 403)
  })

  it('keeps no session in memory: a cookie one handler signed is accepted by a new handler with the same token (a restart)', async () => {
    const before = bare()
    const code = (await before.mint()) as string
    const redeemed = await before.handle(session(code))
    const cookie = (redeemed.setCookie ?? '').split(';')[0] as string
    assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=v1\\.`))
    const after = bare()
    assert.equal((await after.handle(request({ cookie }))).status, 200)
    const other = bare({ token: 'O'.repeat(43) })
    assert.equal((await other.handle(request({ cookie }))).status, 403)
  })

  it('compares the MAC in constant time, and only a cookie of the right shape reaches the comparison', async () => {
    const compared: string[][] = []
    const spy = bare({
      safeEqual: (a, b) => {
        compared.push([a, b])
        return safeEqual(a, b)
      },
    })
    const good = signed(TOKEN, T0)
    assert.equal((await spy.handle(request({ cookie: `${SESSION_COOKIE}=${good}` }))).status, 200)
    assert.equal(compared.length, 1)
    const [given, expected] = compared[0] as string[]
    assert.equal(given, expected)
    assert.equal(given?.length, 43)
    compared.length = 0
    for (const junk of ['v1.1.x', `${good}.x`, `${good}AA`, '', 'v1..abc']) {
      assert.equal(
        (await spy.handle(request({ cookie: `${SESSION_COOKIE}=${junk}` }))).status,
        403,
        junk,
      )
    }
    assert.deepEqual(compared, [], 'a malformed value is refused before any comparison')
  })

  it('refuses a renewed cookie whose sign-in time was changed, dropped, added or moved', async () => {
    const r = bare()
    const at = T0 - 5
    const status = async (value: string): Promise<number> =>
      (await r.handle(request({ cookie: `${SESSION_COOKIE}=${value}` }))).status
    const renewed = signedOver(TOKEN, `${T0}.${at}`)
    assert.equal(await status(renewed), 200)
    const mac = renewed.split('.')[3] as string
    const plain = signed(TOKEN, T0).split('.')[2] as string
    for (const value of [
      `v1.${T0}.${at + 1}.${mac}`,
      `v1.${T0}.${mac}`,
      `v1.${at}.${T0}.${mac}`,
      `v1.${T0}.${at}.${plain}`,
      `v1.${T0}.0${at}.${mac}`,
      `v1.${T0}.${at}.${at}.${mac}`,
    ]) {
      assert.equal(await status(value), 403, value)
    }
  })

  it('refuses a cookie that was tampered with: another time, another MAC, another version, extra parts, a long MAC', async () => {
    const r = bare()
    const [version, time, mac] = signed(TOKEN, T0).split('.') as [string, string, string]
    const flipped = `${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`
    const tampered = [
      `${version}.${Number(time) + 1}.${mac}`,
      `${version}.${Number(time) - 1}.${mac}`,
      `${version}.${time}.${flipped}`,
      `v2.${time}.${mac}`,
      `V1.${time}.${mac}`,
      `${version}.${time}.${mac}.extra`,
      `${version}.${time}.${mac}.`,
      `${version}.${time}.${mac}A`,
      `${version}.${time}.${mac.slice(1)}`,
      `${version}.${time}.${'A'.repeat(300)}`,
      `${version}.${'9'.repeat(30)}.${mac}`,
      `${version}.-5.${mac}`,
      `${version}.1e3.${mac}`,
      `${version}.${time}`,
      `${version}.${time}.${mac}.${mac}`,
      mac,
    ]
    for (const cookie of tampered) {
      assert.equal(
        (await r.handle(request({ cookie: `${SESSION_COOKIE}=${cookie}` }))).status,
        403,
        cookie,
      )
    }
    assert.equal(
      (await r.handle(request({ cookie: `${SESSION_COOKIE}=${signed(TOKEN, T0)}` }))).status,
      200,
    )
    assert.deepEqual(new Set(r.refusals), new Set(['cookie']))
  })

  it('refuses a session 400 days after its last use, and not before', async () => {
    const r = bare()
    const cookie = `${SESSION_COOKIE}=${signed(TOKEN, T0)}`
    r.clock.set(T0 + SESSION_TTL_MS - 1)
    assert.equal((await r.handle(request({ cookie }))).status, 200)
    r.clock.set(T0 + SESSION_TTL_MS)
    assert.equal((await r.handle(request({ cookie }))).status, 403)
    r.clock.set(T0 + SESSION_TTL_MS + 5 * HOUR)
    assert.equal((await r.handle(request({ cookie }))).status, 403)
  })

  it('does not end a session that was left unused: a cookie signed days ago is still in force and is renewed', async () => {
    const r = bare()
    const cookie = `${SESSION_COOKIE}=${signed(TOKEN, T0)}`
    for (const unused of [13 * HOUR, 3 * 24 * HOUR, 90 * 24 * HOUR]) {
      r.clock.set(T0 + unused)
      const answer = await r.handle(request({ cookie }))
      assert.equal(answer.status, 200, `${unused}`)
      assert.ok(answer.setCookie?.startsWith(`${SESSION_COOKIE}=v1.${T0 + unused}.${T0}.`))
    }
  })

  it('slides forward: an answer to a cookie older than 10 minutes carries a fresh one, a younger one does not', async () => {
    const r = bare()
    const old = `${SESSION_COOKIE}=${signed(TOKEN, T0)}`
    assert.equal(SESSION_SLIDE_MS, 10 * MIN)
    r.clock.set(T0 + SESSION_SLIDE_MS)
    assert.equal((await r.handle(request({ cookie: old }))).setCookie, undefined)
    r.clock.set(T0 + SESSION_SLIDE_MS + 1)
    const slid = await r.handle(request({ cookie: old }))
    assert.equal(slid.status, 200)
    assert.equal(
      slid.setCookie,
      `${SESSION_COOKIE}=${signedOver(TOKEN, `${T0 + SESSION_SLIDE_MS + 1}.${T0}`)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=34560000`,
    )
    // the fresh cookie outlives the old one by the time between them
    const fresh = (slid.setCookie ?? '').split(';')[0] as string
    r.clock.set(T0 + SESSION_TTL_MS + 5 * MIN)
    assert.equal((await r.handle(request({ cookie: old }))).status, 403)
    assert.equal((await r.handle(request({ cookie: fresh }))).status, 200)
    // an answer that is not a 200 renews it too; a refusal never does
    r.clock.set(T0 + SESSION_TTL_MS + 8 * MIN)
    const missing = await r.handle(request({ cookie: fresh, target: '/api/nothing' }))
    assert.equal(missing.status, 404)
    assert.ok(missing.setCookie?.startsWith(`${SESSION_COOKIE}=v1.`))
    const refused = await r.handle(request({ cookie: old }))
    assert.equal(refused.status, 403)
    assert.equal(refused.setCookie, undefined)
  })

  it('refuses a cookie issued more than a minute in the future, and accepts one within the skew', async () => {
    const r = bare()
    assert.equal(SESSION_SKEW_MS, 60_000)
    const at = (ms: number): string => `${SESSION_COOKIE}=${signed(TOKEN, T0 + ms)}`
    assert.equal((await r.handle(request({ cookie: at(SESSION_SKEW_MS) }))).status, 200)
    assert.equal((await r.handle(request({ cookie: at(SESSION_SKEW_MS + 1) }))).status, 403)
    assert.equal((await r.handle(request({ cookie: at(HOUR) }))).status, 403)
  })

  it('ends every session when the token is replaced in the file, within a second, and keeps the old token when the file cannot be read', async () => {
    let file: string | null = TOKEN
    const r = bare({
      readToken: () =>
        Promise.resolve(
          file === null ? { state: 'unreadable' as const } : { state: 'ok' as const, token: file },
        ),
    })
    const old = `${SESSION_COOKIE}=${signed(TOKEN, T0)}`
    assert.equal((await r.handle(request({ cookie: old }))).status, 200)
    file = 'N'.repeat(43)
    r.clock.set(T0 + TOKEN_RECHECK_MS - 1)
    assert.equal(
      (await r.handle(request({ cookie: old }))).status,
      200,
      'looked at once a second at most',
    )
    r.clock.set(T0 + TOKEN_RECHECK_MS)
    assert.equal((await r.handle(request({ cookie: old }))).status, 403)
    assert.equal(
      (await r.handle(request({ cookie: `${SESSION_COOKIE}=${signed(file, T0)}` }))).status,
      200,
    )
    // the new token also opens the code path, and the old one no longer does
    assert.equal((await r.mintAnswer(file)).status, 200)
    assert.equal((await r.mintAnswer(TOKEN)).status, 403)
    // a file that cannot be read leaves the token in force
    file = null
    r.clock.set(T0 + 10 * TOKEN_RECHECK_MS)
    assert.equal(
      (await r.handle(request({ cookie: `${SESSION_COOKIE}=${signed('N'.repeat(43), T0)}` })))
        .status,
      200,
    )
  })

  it('refuses a code made before the token was replaced, on the first request that redeems it', async () => {
    let file = TOKEN
    const r = bare({
      readToken: () => Promise.resolve({ state: 'ok' as const, token: file }),
    })
    const code = (await r.mint()) as string
    file = 'N'.repeat(43)
    r.clock.set(T0 + TOKEN_RECHECK_MS)
    assert.equal((await r.handle(session(code))).status, 403)
  })

  it('refuses such a code also within the second a token read is otherwise reused', async () => {
    let file = TOKEN
    const r = bare({
      readToken: () => Promise.resolve({ state: 'ok' as const, token: file }),
    })
    const code = (await r.mint()) as string
    file = 'N'.repeat(43)
    assert.equal((await r.handle(session(code))).status, 403)
  })

  describe('the token file failing closed', () => {
    const NEW = 'N'.repeat(43)
    const cookieFor = (token: string, at = T0): string => `${SESSION_COOKIE}=${signed(token, at)}`
    const rigOver = (
      state: () => TokenRead,
      issue: () => Promise<string> = () => Promise.resolve(NEW),
    ): { r: ReturnType<typeof bare>; said: string[]; issued: number[] } => {
      const said: string[] = []
      const issued: number[] = []
      const r = bare({
        readToken: () => Promise.resolve(state()),
        issueToken: () => {
          issued.push(1)
          return issue()
        },
        notice: (line) => said.push(line),
      })
      return { r, said, issued }
    }

    it('issues a new token when the file is missing or not private, and refuses every earlier cookie, code and proof', async () => {
      let state: TokenRead = { state: 'ok', token: TOKEN }
      const { r, said, issued } = rigOver(() => state)
      const code = await r.mint()
      assert.equal((await r.handle(request({ cookie: cookieFor(TOKEN) }))).status, 200)
      state = { state: 'invalid', cause: 'file' }
      r.clock.set(T0 + TOKEN_RECHECK_MS)
      assert.equal((await r.handle(request({ cookie: cookieFor(TOKEN) }))).status, 403)
      assert.equal(issued.length, 1)
      assert.equal((await r.mintAnswer(TOKEN)).status, 403)
      const redeem = await r.handle(session(code))
      assert.equal(redeem.status, 403, 'a code made before is not redeemed after')
      assert.equal((await r.mintAnswer(NEW)).status, 200)
      assert.equal(
        (await r.handle(request({ cookie: cookieFor(NEW, T0 + TOKEN_RECHECK_MS) }))).status,
        200,
      )
      assert.deepEqual(said, [
        'window: the token file was missing or not private; issued a new one, so every window must be opened again',
      ])
    })

    it('says it at most once a minute', async () => {
      const { r, said } = rigOver(() => ({ state: 'invalid', cause: 'file' }))
      for (let i = 1; i <= 5; i++) {
        r.clock.set(T0 + i * TOKEN_RECHECK_MS)
        await r.handle(request({ cookie: cookieFor(TOKEN) }))
      }
      assert.equal(said.length, 1)
      r.clock.set(T0 + MIN + TOKEN_RECHECK_MS)
      await r.handle(request({ cookie: cookieFor(TOKEN) }))
      assert.equal(said.length, 2)
    })

    it('honours nothing from before when the new token cannot be written', async () => {
      const { r } = rigOver(
        () => ({ state: 'invalid', cause: 'file' }),
        () => Promise.reject(new Error('disk full')),
      )
      r.clock.set(T0 + TOKEN_RECHECK_MS)
      assert.equal((await r.handle(request({ cookie: cookieFor(TOKEN) }))).status, 403)
      assert.equal((await r.mintAnswer(TOKEN)).status, 403)
    })

    it('keeps the token when the read fails in passing, says so, and reads again at the next look', async () => {
      let state: TokenRead = { state: 'unreadable' }
      const { r, said, issued } = rigOver(() => state)
      r.clock.set(T0 + TOKEN_RECHECK_MS)
      assert.equal((await r.handle(request({ cookie: cookieFor(TOKEN) }))).status, 200)
      assert.equal(issued.length, 0)
      assert.equal(said.length, 1)
      state = { state: 'ok', token: NEW }
      r.clock.set(T0 + 2 * TOKEN_RECHECK_MS)
      assert.equal((await r.handle(request({ cookie: cookieFor(TOKEN) }))).status, 403)
    })

    it("keeps no session while the state folder is not the owner's alone, and trusts no file found there afterwards", async () => {
      let state: TokenRead = { state: 'invalid', cause: 'folder' }
      const { r, said, issued } = rigOver(() => state)
      r.clock.set(T0 + TOKEN_RECHECK_MS)
      assert.equal((await r.handle(request({ cookie: cookieFor(TOKEN) }))).status, 403)
      assert.equal((await r.mintAnswer(TOKEN)).status, 403)
      assert.equal(issued.length, 0, 'nothing is written into that folder')
      assert.match(
        said[0] ?? '',
        /state folder ~\/\.prowlet must belong to you and not be writable by others/,
      )
      // fixed: the file that sat there is not adopted, a new token replaces it
      state = { state: 'ok', token: 'P'.repeat(43) }
      r.clock.set(T0 + 2 * TOKEN_RECHECK_MS)
      assert.equal((await r.mintAnswer('P'.repeat(43))).status, 403)
      assert.equal(issued.length, 1)
      assert.equal((await r.mintAnswer(NEW)).status, 200)
    })

    it('refuses a session time with a leading zero, even when the MAC is right for the number', async () => {
      const r = bare()
      const ok = signed(TOKEN, T0)
      assert.equal((await r.handle(request({ cookie: `${SESSION_COOKIE}=${ok}` }))).status, 200)
      const padded = `v1.0${T0}.${hmacBase64Url(TOKEN, `${SESSION_LABEL}${T0}`)}`
      assert.equal((await r.handle(request({ cookie: `${SESSION_COOKIE}=${padded}` }))).status, 403)
    })

    it('sets a cookie with HttpOnly, SameSite=Strict, Path=/ and Max-Age, and no Secure or Domain', async () => {
      const r = bare()
      const code = await r.mint()
      const redeem = await r.handle(session(code))
      const header = redeem.setCookie ?? ''
      assert.match(header, /; HttpOnly/)
      assert.match(header, /; SameSite=Strict/)
      assert.match(header, /; Path=\//)
      assert.match(header, /; Max-Age=34560000$/)
      assert.doesNotMatch(header, /Secure/i)
      assert.doesNotMatch(header, /Domain/i)
    })
  })

  it('answers a redeem body that is not exactly one code with 400, a wrong content type with 400, and a large one with 413', async () => {
    const r = rig()
    for (const body of ['', 'x=1', 'code=a&code=b', 'code=a&x=1', '{"code":"abc"}']) {
      assert.equal(
        (await r.handle(session('', { body: () => Promise.resolve(body) }))).status,
        400,
        body,
      )
    }
    for (const contentType of [
      undefined,
      'application/json',
      'text/plain',
      'multipart/form-data',
    ]) {
      const answer = await r.handle(session(await r.mint(), { contentType }))
      assert.equal(answer.status, 400, String(contentType))
    }
    const large = await r.handle(session('', { body: () => Promise.resolve(null) }))
    assert.equal(large.status, 413)
    assert.equal(MAX_SESSION_BODY_BYTES, 1024)
    assert.equal(r.refusals.length, 0, 'none of these counts as a refused code')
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

  it('refuses a page asked for at localhost with words, and anything else there as before', async () => {
    const r = rig()
    const host = `localhost:${PORT}`
    const page = (over: Partial<LocalApiRequest>) =>
      r.handle(request({ target: '/', host, ...over }))
    for (const over of [{ secFetchDest: 'document' }, { accept: 'text/html,*/*;q=0.8' }]) {
      const answer = await page(over)
      assert.equal(answer.status, 403)
      assert.match(answer.body, /prowlet open/)
      assert.doesNotMatch(answer.body, /<script|<a |http-equiv|127\.0\.0\.1/)
      assert.equal(answer.setCookie, undefined)
    }
    const others: Partial<LocalApiRequest>[] = [
      {},
      { accept: '*/*' },
      { secFetchDest: 'iframe', accept: 'text/html' },
      { secFetchDest: 'empty' },
      { method: 'POST', secFetchDest: 'document' },
      { target: '/api/inbox', secFetchDest: 'document' },
      { host: `evil.example:${PORT}`, secFetchDest: 'document' },
    ]
    for (const over of others) {
      const answer = await page(over)
      assert.equal(answer.status, 403)
      assert.equal(answer.body, FORBIDDEN, JSON.stringify(over))
    }
  })

  it('checks the Host before the cookie and the token, so a rebinding page learns nothing', async () => {
    const r = rig()
    const answer = await r.handle(
      session(TOKEN, {
        host: `evil.example:${PORT}`,
        origin: 'http://evil.example',
      }),
    )
    assert.equal(answer.status, 403)
    assert.equal(answer.setCookie, undefined)
    assert.deepEqual(r.refusals, ['host'])
  })

  it('refuses a redeem whose Origin is not null or this page, with a live code in the body', async () => {
    const r = rig()
    const code = await r.mint()
    const origins = [
      undefined,
      '',
      'Null',
      'http://evil.example',
      `http://evil.example:${PORT}`,
      `https://127.0.0.1:${PORT}`,
      `http://127.0.0.1:${PORT + 1}`,
      `http://127.0.0.1:${PORT}/`,
      `http://localhost:${PORT}`, // the page is at 127.0.0.1: a write from the other name is another origin
    ]
    for (const origin of origins) {
      const answer = await r.handle(session(code, { origin }))
      assert.equal(answer.status, 403, String(origin))
      assert.equal(answer.body, FORBIDDEN)
      assert.equal(answer.setCookie, undefined)
    }
    assert.deepEqual(new Set(r.refusals), new Set(['origin']))
    const own = await r.handle(session(code))
    assert.equal(own.status, 303, 'the refused tries did not spend the code')
  })

  it('accepts a redeem only as a top-level form navigation: never a script request, a frame, or one without fetch metadata', async () => {
    const r = rig({ login: false })
    const code = await r.mint()
    const refused: [string, Partial<LocalApiRequest>][] = [
      ['fetch (cors)', { secFetchMode: 'cors', secFetchDest: 'empty' }],
      ['fetch (no-cors)', { secFetchMode: 'no-cors', secFetchDest: 'empty' }],
      ['same-origin mode', { secFetchMode: 'same-origin' }],
      ['an iframe', { secFetchDest: 'iframe' }],
      ['an embed', { secFetchDest: 'embed' }],
      ['a script', { secFetchDest: 'script' }],
      ['no mode', { secFetchMode: undefined }],
      ['no destination', { secFetchDest: undefined }],
      ['no site', { secFetchSite: undefined }],
      ['same-site', { secFetchSite: 'same-site' }],
      ['none', { secFetchSite: 'none' }],
    ]
    for (const [label, over] of refused) {
      const answer = await r.handle(session(code, over))
      assert.equal(answer.status, 403, label)
      assert.equal(answer.setCookie, undefined, label)
    }
    assert.deepEqual(new Set(r.refusals), new Set(['site', 'origin']))
    assert.equal(
      (await r.handle(session(code))).status,
      303,
      'the refused tries did not spend the code',
    )
  })

  it('accepts the form of the page itself (a pasted address) as Chrome sends it: Origin `null` (the page sends no referrer) with Sec-Fetch-Site same-origin', async () => {
    const r = rig({ login: false })
    const measured = await r.handle(
      session(await r.mint(), { origin: 'null', secFetchSite: 'same-origin' }),
    )
    assert.equal(measured.status, 303)
    assert.deepEqual(r.refusals, [])
  })

  it("also accepts that form with the page's own origin as its Origin, in case a browser sends it", async () => {
    const r = rig({ login: false })
    const answer = await r.handle(
      session(await r.mint(), { origin: `http://127.0.0.1:${PORT}`, secFetchSite: 'same-origin' }),
    )
    assert.equal(answer.status, 303)
  })

  it('tells the service of a code when it is spent or found expired, once, and never of an unknown code', async () => {
    const r = rig({ login: false })
    const code = await r.mint()
    assert.deepEqual(r.spentCodes, [])
    await r.handle(session('unknown-code-unknown-code'))
    assert.deepEqual(r.spentCodes, [])
    assert.equal((await r.handle(session(code))).status, 303)
    assert.deepEqual(r.spentCodes, [code])
    assert.equal((await r.handle(session(code))).status, 403)
    assert.deepEqual(r.spentCodes, [code], 'a used code is unknown now')
    const late = await r.mint()
    r.clock.set(T0 + CODE_TTL_MS + 1)
    assert.equal((await r.handle(session(late))).status, 403)
    assert.deepEqual(r.spentCodes, [code, late])
  })

  it('answers a GET at /open with 405 and a cross-site GET with the site refusal', async () => {
    const r = rig()
    assert.equal((await r.handle(request({ target: '/open' }))).status, 405)
    const cross = await r.handle(
      request({
        target: '/open',
        secFetchSite: 'cross-site',
        secFetchMode: 'navigate',
        secFetchDest: 'document',
        fetchMetadata: true,
      }),
    )
    assert.equal(cross.status, 403)
  })

  it('refuses any POST with a bad Origin, whatever the path', async () => {
    const r = rig()
    for (const target of ['/api/inbox', '/api/pull/acme/api/1', '/', '/api/nothing']) {
      const answer = await r.handle(request({ method: 'POST', target, origin: undefined }))
      assert.equal(answer.status, 403, target)
    }
  })

  it('has no write but the twelve actions: every method but GET (and POST at /open, /api/proof, /api/code and the actions) is 405 or 404', async () => {
    const r = rig()
    const origin = `http://127.0.0.1:${PORT}`
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
      for (const target of ['/api/inbox', '/api/health', '/api/pulse', '/api/pull/acme/api/1']) {
        const answer = await r.handle(request({ method, target, origin }))
        assert.equal(answer.status, 405, `${method} ${target}`)
      }
    }
    for (const target of ['/open', '/api/proof', '/api/code']) {
      assert.equal((await r.handle(request({ target }))).status, 405, target)
    }
  })
})

describe('the Sec-Fetch-Site guard', () => {
  it('refuses cross-site and same-site requests, to the page, the API and the code paths alike', async () => {
    const r = rig()
    for (const secFetchSite of [
      'cross-site',
      'same-site',
      'Cross-Site',
      'same-site, cross-site',
      '',
    ]) {
      for (const target of ['/', '/api/health', '/api/pulse', '/app.js', '/api/code']) {
        const answer = await r.handle(
          request({
            target,
            secFetchSite,
            fetchMetadata: true,
            method: target === '/api/code' ? 'POST' : 'GET',
          }),
        )
        assert.equal(answer.status, 403, `${secFetchSite} ${target}`)
        assert.equal(answer.body, FORBIDDEN)
      }
    }
    assert.deepEqual(new Set(r.refusals), new Set(['site']))
  })

  it('allows no header (a program), same-origin and none (a window opened from the command line)', async () => {
    const r = rig()
    for (const secFetchSite of [undefined, 'same-origin', 'none']) {
      assert.equal((await r.handle(request({ secFetchSite, fetchMetadata: true }))).status, 200)
    }
    assert.deepEqual(r.refusals, [])
  })

  it('lets only the page itself be navigated to from another site: after a redeem from the launcher file the redirect to / is cross-site', async () => {
    const r = rig()
    const nav = {
      secFetchSite: 'cross-site',
      secFetchMode: 'navigate',
      secFetchDest: 'document',
      fetchMetadata: true,
    }
    const page = await r.handle(request({ target: '/', cookie: undefined, ...nav }))
    assert.equal(page.status, 200)
    for (const [label, over] of [
      ['an iframe', { target: '/', secFetchDest: 'iframe' }],
      ['a script request', { target: '/', secFetchMode: 'cors', secFetchDest: 'empty' }],
      ['a navigation to the API', { target: '/api/health' }],
      ['a navigation to a script file', { target: '/app.js' }],
      ['a POST to the page', { target: '/', method: 'POST' }],
      ['same-site', { target: '/', secFetchSite: 'same-site' }],
    ] as [string, Partial<LocalApiRequest>][]) {
      const answer = await r.handle(request({ ...nav, ...over }))
      assert.equal(answer.status, 403, label)
    }
  })

  it('is checked before the session, so another port of this machine learns nothing', async () => {
    const r = rig()
    const answer = await r.handle(
      request({ secFetchSite: 'same-site', cookie: `${SESSION_COOKIE}=${SID}` }),
    )
    assert.equal(answer.status, 403)
    assert.deepEqual(r.refusals, ['site'])
  })
})

describe('the page', () => {
  it('serves each file at its fixed path with the exact content type and security headers', async () => {
    const r = rig()
    const expected: [string, string, string][] = [
      ['/', 'index.html', 'text/html; charset=utf-8'],
      ['/window.css', 'window.css', 'text/css; charset=utf-8'],
      ['/owl.css', 'owl.css', 'text/css; charset=utf-8'],
      ['/home.css', 'home.css', 'text/css; charset=utf-8'],
      ['/lists.css', 'lists.css', 'text/css; charset=utf-8'],
      ['/pull.css', 'pull.css', 'text/css; charset=utf-8'],
      ['/screens.css', 'screens.css', 'text/css; charset=utf-8'],
      ['/parts.js', 'parts.js', 'text/javascript; charset=utf-8'],
      ['/pullStatus.js', 'pullStatus.js', 'text/javascript; charset=utf-8'],
      ['/icons.js', 'icons.js', 'text/javascript; charset=utf-8'],
      ['/owl.js', 'owl.js', 'text/javascript; charset=utf-8'],
      ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
      ['/render.js', 'render.js', 'text/javascript; charset=utf-8'],
      ['/home.js', 'home.js', 'text/javascript; charset=utf-8'],
      ['/lists.js', 'lists.js', 'text/javascript; charset=utf-8'],
      ['/pull.js', 'pull.js', 'text/javascript; charset=utf-8'],
      ['/ask.js', 'ask.js', 'text/javascript; charset=utf-8'],
      ['/screens.js', 'screens.js', 'text/javascript; charset=utf-8'],
      ['/memory.js', 'memory.js', 'text/javascript; charset=utf-8'],
      ['/favicon.svg', 'favicon.svg', 'image/svg+xml'],
      ...FONT_FILES.map((f): [string, string, string] => [`/${f}`, f, 'font/woff2']),
      ...FONT_LICENCES.map((f): [string, string, string] => [
        `/${f}`,
        f,
        'text/plain; charset=utf-8',
      ]),
    ]
    assert.equal(PAGE_ROUTES.size, expected.length)
    for (const [path, file, type] of expected) {
      const answer = await r.handle(request({ target: path, cookie: undefined }))
      assert.equal(answer.status, 200, path)
      assert.equal(answer.body, FAKE_PAGES[file as keyof PageFiles])
      assert.equal(answer.contentType, type, path)
      assert.equal(answer.binary, type === 'font/woff2' ? true : undefined, path)
      assert.equal(answer.headers, PAGE_HEADERS)
    }
    assert.deepEqual(PAGE_HEADERS, {
      'Content-Security-Policy':
        "default-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'Referrer-Policy': 'no-referrer',
    })
    assert.equal((await r.handle(request({ target: '/?x=1', cookie: undefined }))).status, 200)
  })

  it('needs no session, and a missing session does not stop a page file', async () => {
    const r = rig()
    assert.equal(
      (await r.handle(request({ target: '/', cookie: 'prowlet_session=junk' }))).status,
      200,
    )
    assert.deepEqual(r.refusals, [])
  })

  it('answers 404 for any other path and 405 for a write to a page path', async () => {
    const r = rig()
    for (const target of [
      '/index.html',
      '/app.js/',
      '/APP.JS',
      '/../package.json',
      '/%2e%2e/package.json',
      '/window.css/../app.js',
      '/__proto__',
      '/constructor',
      '//evil.example/',
      'http://127.0.0.1/',
      '/favicon.ico',
      '/secret.txt',
      '',
    ]) {
      const answer = await r.handle(request({ target, cookie: undefined }))
      assert.equal(answer.status, 404, target)
      assert.equal(answer.body, '{"error":"not found"}')
      assert.equal(answer.headers, undefined)
    }
    const post = await r.handle(
      request({ method: 'POST', target: '/', origin: `http://127.0.0.1:${PORT}` }),
    )
    assert.equal(post.status, 405)
  })

  it('serves no page when the files could not be read, and the API still answers', async () => {
    const r = rig({ pages: null })
    assert.equal((await r.handle(request({ target: '/' }))).status, 404)
    assert.equal((await r.handle(request())).status, 200)
  })

  it('still needs the session for every /api path', async () => {
    const r = rig()
    for (const target of [
      '/api/inbox',
      '/api/health',
      '/api/pulse',
      '/api/usage',
      '/api/activity',
      '/api/settings',
    ]) {
      assert.equal((await r.handle(request({ target, cookie: undefined }))).status, 403, target)
    }
    assert.equal((await r.handle(request({ target: '/api/settings' }))).status, 200)
  })
})

describe('the one-time code and the server proof', () => {
  it('makes a code only for the right token in an Authorization header', async () => {
    const r = rig()
    for (const authorization of [
      undefined,
      '',
      'Bearer',
      'Bearer ',
      `Bearer ${TOKEN}x`,
      `Bearer x${TOKEN}`,
      `bearer ${TOKEN}`,
      `Basic ${TOKEN}`,
      TOKEN,
      `Bearer ${TOKEN} extra`,
    ]) {
      const answer = await r.mintAnswer({ authorization })
      assert.equal(answer.status, 403, String(authorization))
      assert.equal(answer.body, FORBIDDEN)
    }
    assert.deepEqual(new Set(r.refusals), new Set(['token']))
    const ok = await r.mintAnswer()
    assert.equal(ok.status, 200)
    assert.deepEqual(parse(ok), { code: 'code-1-abcdefghijklmnop', expiresInSeconds: 60 })
  })

  it('refuses a request with an Origin or any Sec-Fetch header on the code and proof paths, whatever the token', async () => {
    const r = rig()
    for (const target of ['/api/code', '/api/proof']) {
      for (const over of [
        { origin: `http://127.0.0.1:${PORT}` },
        { origin: 'http://evil.example' },
        { origin: '' },
        { fetchMetadata: true, secFetchSite: 'same-origin' },
        { fetchMetadata: true },
      ]) {
        const answer = await r.handle(
          request({
            method: 'POST',
            target,
            cookie: undefined,
            authorization: `Bearer ${TOKEN}`,
            body: () => Promise.resolve('{"nonce":"abcdefghijklmnopqrstuvwx"}'),
            ...over,
          }),
        )
        assert.equal(answer.status, 403, `${target} ${JSON.stringify(over)}`)
      }
    }
    assert.deepEqual(new Set(r.refusals), new Set(['origin']))
    assert.equal((await r.mintAnswer()).status, 200, 'without them the same request works')
  })

  it('keeps a code for 60 seconds and not longer', async () => {
    const r = rig({ login: false })
    const code = await r.mint()
    assert.equal(CODE_TTL_MS, 60_000)
    r.clock.set(T0 + CODE_TTL_MS - 1)
    assert.equal((await r.handle(session(code))).status, 303)
    const late = await r.mint()
    r.clock.set(T0 + CODE_TTL_MS - 1 + CODE_TTL_MS)
    const answer = await r.handle(session(late))
    assert.equal(answer.status, 403, 'expired exactly at 60 s')
    assert.equal(answer.setCookie, undefined)
  })

  it('works once: a second use of the same code is refused', async () => {
    const r = rig({ login: false })
    const code = await r.mint()
    const first = await r.handle(session(code))
    assert.equal(first.status, 303)
    const again = await r.handle(session(code))
    assert.equal(again.status, 403)
    assert.equal(again.setCookie, undefined)
    assert.deepEqual(r.refusals, ['code'])
  })

  it('spends an expired code too, so it cannot be tried again later', async () => {
    const r = rig({ login: false })
    const code = await r.mint()
    r.clock.set(T0 + CODE_TTL_MS + 1)
    assert.equal((await r.handle(session(code))).status, 403)
    r.clock.set(T0)
    assert.equal((await r.handle(session(code))).status, 403)
  })

  it('keeps at most 4 codes waiting, counts only live ones, and frees a place when one is used', async () => {
    const r = rig({ login: false })
    assert.equal(MAX_CODES, 4)
    const codes: string[] = []
    for (let n = 0; n < MAX_CODES; n++) codes.push(await r.mint())
    const full = await r.mintAnswer()
    assert.equal(full.status, 429)
    assert.equal(full.body, '{"error":"too many codes waiting"}')
    assert.equal((await r.handle(session(codes[0] as string))).status, 303)
    assert.equal((await r.mintAnswer()).status, 200, 'a used code frees its place')
    assert.equal((await r.mintAnswer()).status, 429)
    r.clock.set(T0 + CODE_TTL_MS)
    assert.equal((await r.mintAnswer()).status, 200, 'expired codes do not count')
  })

  it('answers the proof for a nonce with the HMAC of the nonce keyed by the token, without the token or a session', async () => {
    const r = rig()
    const nonce = 'n'.repeat(32)
    const answer = await r.handle(
      request({
        method: 'POST',
        target: '/api/proof',
        cookie: undefined,
        body: () => Promise.resolve(JSON.stringify({ nonce })),
      }),
    )
    assert.equal(answer.status, 200)
    assert.deepEqual(parse(answer), { proof: hmacOf(TOKEN, PROOF_LABEL + nonce) })
    assert.equal(windowProof(hmacOf, TOKEN, nonce), hmacOf(TOKEN, PROOF_LABEL + nonce))
    assert.equal(
      answer.body.includes(`"${TOKEN}"`),
      false,
      'the token itself is never in the answer',
    )
  })

  it('answers 400 to a nonce that is missing, short, long or not made of URL-safe characters', async () => {
    const r = rig()
    for (const body of [
      '{}',
      '{"nonce":5}',
      '{"nonce":"short"}',
      `{"nonce":"${'a'.repeat(129)}"}`,
      '{"nonce":"abcdefghijklmnop qrstuv"}',
      'x',
    ]) {
      const answer = await r.handle(
        request({
          method: 'POST',
          target: '/api/proof',
          cookie: undefined,
          body: () => Promise.resolve(body),
        }),
      )
      assert.equal(answer.status, 400, body)
    }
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
    const view = readInbox(store, LOCK, 'UTC', T0)
    const approvals = standingApprovals(view, (jobId) => store.isApprovalSettled(jobId))
    const expected = JSON.stringify(inboxDocument(view, approvals))
    assert.equal(answer.body, expected)
    const body = parse(answer) as {
      version: number
      needsYou: unknown[]
      recent: unknown[]
      home: { kpis: { needsYou: { total: number } } }
    }
    assert.equal(body.version, 2)
    assert.equal(body.home.kpis.needsYou.total, 1)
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
      notifications: store.listPullNotifications('acme/api', 412, 500),
      jobs: store.listPullJobs('acme/api', 412, 100),
      queue: store.listJobs(['queued', 'reviewing']),
      outcomes: store.listOutcomes('acme/api', 412),
      events: store.listPullEvents('acme/api', 412, 500),
      state: store.getState(),
      now: T0,
      figuresOf: figuresFrom(
        store.listReviewRuns(store.listPullJobs('acme/api', 412, 100).map((j) => j.id)),
        T0,
      ),
    })
    assert.equal(
      answer.body,
      JSON.stringify({
        ...pullDocument(expected),
        author: 'sam',
        request: null,
        detail: null,
        // a job in line has only arrived
        course: { arrivedAt: '2026-11-25T20:55:00.000Z', startedAt: null, endedAt: null },
        story: pullStory(expected, null),
        draft: null,
        truncated: false,
      }),
    )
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

  it('/api/pull carries the author, the newest review with its findings and passes, and the draft waiting for the owner', async () => {
    enqueue(412)
    const claimed = store.claimNext(T0 - 3 * HOUR)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', T0 - 2 * HOUR, 1, false, undefined, {
      kind: 'draft',
      reviewId: 5150,
      postedHead: claimed.headSha,
      repositoryId: '5001',
    })
    saveReview(claimed)
    store.recordUsage(
      { jobId: claimed.id, repo: 'acme/api', number: 412, outcome: 'done' },
      [
        {
          pass: 'correctness',
          usage: {
            inputTokens: 1,
            outputTokens: 900,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.5,
            turns: 2,
            durationMs: 52_000,
            apiDurationMs: 50_000,
            models: [],
          },
        },
      ],
      T0 - 2 * HOUR,
    )
    const body = parse(await rig().handle(request({ target: '/api/pull/acme/api/412' }))) as {
      author: string
      draft: { reviewId: number; headSha: string; jobId: number }
      detail: {
        jobId: number
        gate: string
        findings: { title: string; body: string; line: number }[]
        passes: { pass: string; result: string; durationMs: number; costUsd: number }[]
        attempt: number
      }
    }
    assert.equal(body.author, 'sam')
    assert.deepEqual(body.draft, {
      reviewId: 5150,
      headSha: claimed.headSha,
      jobId: claimed.id,
    })
    assert.equal(body.detail.jobId, claimed.id, 'the draft and the review block name one job')
    assert.equal(body.detail.gate, 'REVISE')
    assert.deepEqual(
      [
        body.detail.findings[0]?.title,
        body.detail.findings[0]?.body,
        body.detail.findings[0]?.line,
      ],
      ['The retry runs late', 'It retries after the file is gone.', 12],
    )
    assert.deepEqual(body.detail.passes, [
      { pass: 'correctness', ran: true, result: '1 found', durationMs: 52_000, costUsd: 0.5 },
    ])
    assert.equal(body.detail.attempt, 1)
  })

  it('/api/pull draws a title without its escaping, and keeps the reference a dismissal finds it by', async () => {
    enqueue(412)
    const claimed = store.claimNext(T0 - 3 * HOUR)
    assert.ok(claimed)
    const stored = 'The field canceled\\_at is never read'
    store.finish(claimed.id, 'done', T0 - 2 * HOUR, 1)
    saveReview(claimed, {
      findings: [
        {
          id: 'f1',
          severity: 'major',
          category: 'correctness',
          file: 'src/a.ts',
          line: 1,
          endLine: null,
          text: `${stored}\nBody.`,
          kept: true,
          lens: 'correctness',
          verdict: 'confirmed',
        },
      ],
    })
    const body = parse(await rig().handle(request({ target: '/api/pull/acme/api/412' }))) as {
      findings: { holding: { title: string; ref: string }[] }
    }
    const [held] = body.findings.holding
    assert.equal(held?.title, 'The field canceled_at is never read')
    const view = findingsViewOf(store.getLatestReviewRecord('acme/api', 412), {}, [])
    assert.equal(held?.ref, view?.holding[0]?.ref)
    assert.equal(view?.holding[0]?.title, stored)
  })

  it('/api/pull gives the times of the review that speaks: the kept one when the end dropped a newer one', async () => {
    enqueueHead(412, 'a'.repeat(40))
    const claimed = store.claimNext(T0 - 3 * HOUR)
    assert.ok(claimed)
    store.addEvent(
      {
        kind: 'review_started',
        repo: 'acme/api',
        number: 412,
        headSha: claimed.headSha,
        detail: REVIEW_STARTED,
      },
      T0 - 3 * HOUR,
    )
    store.finish(claimed.id, 'done', T0 - 2 * HOUR, 1, false, undefined, {
      kind: 'posted',
      reviewId: 5150,
      postedHead: claimed.headSha,
      repositoryId: '5001',
    })
    saveReview(claimed, { postedKind: 'comment', draftText: null })
    enqueueHead(412, 'b'.repeat(40))
    const newer = store.claimNext(T0 - 40 * MIN)
    assert.ok(newer)
    // a third commit waits while the second is read, and the end of the pull request drops the one that waits
    enqueueHead(412, 'c'.repeat(40))
    store.saveCheck({
      repo: 'acme/api',
      number: 412,
      seenUpdatedAt: null,
      verdict: 'skipped',
      reason: 'not_open',
      baseline: false,
      checkedAt: T0 - 35 * MIN,
      fingerprint: null,
      detail: null,
    })
    const page = async (): Promise<{ jobs: string[]; startedAt: string | null }> => {
      const body = parse(await rig().handle(request({ target: '/api/pull/acme/api/412' }))) as {
        jobs: { state: string }[]
        course: { startedAt: string | null }
      }
      return { jobs: body.jobs.map((j) => j.state), startedAt: body.course.startedAt }
    }
    const kept = new Date(T0 - 3 * HOUR).toISOString()
    assert.deepEqual(await page(), { jobs: ['dropped', 'reviewing', 'done'], startedAt: null })
    store.noteHeadSeen('acme/api', 412, 'c'.repeat(40), T0 - 20 * MIN, 'merged')
    assert.notEqual((await page()).startedAt, kept, 'the second review still runs')
    store.retire(newer.id, 'dropped', 'the pull request is closed or merged', T0 - 15 * MIN)
    assert.deepEqual(await page(), { jobs: ['dropped', 'dropped', 'done'], startedAt: kept })
  })

  it('/api/pull and /api/inbox say a pull request is queued with its place, then reviewing now', async () => {
    enqueue(7)
    enqueue(412)
    sent({ headSha: 'b'.repeat(40) }, T0 - 2 * HOUR)
    const pull = async (): Promise<{ review: unknown }> =>
      parse(await rig().handle(request({ target: '/api/pull/acme/api/412' }))) as {
        review: unknown
      }
    const inbox = async (): Promise<{ needsYou: { review: unknown }[] }> =>
      parse(await rig().handle(request({ target: '/api/inbox' }))) as {
        needsYou: { review: unknown }[]
      }
    assert.deepEqual((await pull()).review, { state: 'queued', place: 2 })
    assert.deepEqual((await inbox()).needsYou[0]?.review, { state: 'queued', place: 2 })
    store.claimNext(T0)
    assert.deepEqual((await pull()).review, { state: 'queued', place: 1 })
    store.claimNext(T0)
    assert.deepEqual((await pull()).review, { state: 'reviewing' })
    assert.deepEqual((await inbox()).needsYou[0]?.review, { state: 'reviewing' })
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
    const extra = body as unknown as {
      zone: string
      daily: unknown[]
      passes: unknown[]
      reviews: object
    }
    assert.equal(extra.zone, 'UTC')
    assert.equal(extra.daily.length, 30)
    assert.ok(Array.isArray(extra.passes))
    assert.deepEqual(Object.keys(extra.reviews), ['today', 'last7Days', 'last30Days'])
    assert.deepEqual(
      body.attempts,
      view.attempts
        .slice(0, USAGE_ATTEMPTS_SHOWN)
        // these attempts have no job in the store, so no clock time is known for one
        .map(({ jobId: _job, ...a }) => ({
          ...JSON.parse(JSON.stringify(a)),
          at: new Date(a.at).toISOString(),
          tookMs: null,
        })),
    )
    assert.ok(body.attempts.every((a) => ISO.test(a.at)))
    assert.deepEqual(Object.keys(body.totals), ['today', 'last7Days', 'last30Days'])
    assert.deepEqual(body.totals, {
      today: JSON.parse(JSON.stringify(view.totals.today)),
      last7Days: JSON.parse(JSON.stringify(view.totals.last7Days)),
      last30Days: JSON.parse(JSON.stringify(view.totals.allTime)),
    })
    assert.equal(body.totals['last30Days']?.attempts, USAGE_ATTEMPTS_SHOWN + 5)
    assert.equal((body as unknown as { truncated: boolean }).truncated, true, 'the cut is said')
    assert.equal(
      body.attempts.some((a) => a.repo === 'acme/old'),
      false,
    )
  })

  it('/api/usage gives each attempt the title of its job, made safe to show, and none where no job is left', async () => {
    enqueue(1)
    const id = store.listPullJobs('acme/api', 1, 1)[0]?.id as number
    const passes = [
      {
        pass: 'correctness' as const,
        usage: {
          inputTokens: 3,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd: 1,
          turns: 1,
          durationMs: 1000,
          apiDurationMs: 900,
          models: [],
        },
      },
    ]
    store.recordUsage({ jobId: id, repo: 'acme/api', number: 1, outcome: 'done' }, passes, T0 - MIN)
    store.recordUsage({ jobId: id + 50, repo: 'acme/api', number: 2, outcome: 'done' }, passes, T0)
    const body = parse(await rig().handle(request({ target: '/api/usage' }))) as {
      attempts: { number: number; title?: string }[]
    }
    assert.deepEqual(
      body.attempts.map((a) => [a.number, a.title]),
      [
        [2, undefined],
        [1, 'Add retry to the uploader'],
      ],
    )
  })

  it('/api/inbox says when an approval that still stands was given, not when its notice went out', async () => {
    const stands = store.raiseNotification(
      row({ kind: 'approved', number: 1, counts: null, createdAt: T0 - 30 * MIN }),
    ) as number
    store.markSent(stands, T0 - MIN)
    sent({ kind: 'posted', number: 2 })
    const body = parse(await rig().handle(request({ target: '/api/inbox' }))) as {
      recent: { kind: string; at: string; approvedAt?: string }[]
    }
    assert.deepEqual(
      body.recent.map((i) => [i.kind, i.approvedAt]),
      [
        ['approved', new Date(T0 - 30 * MIN).toISOString()],
        ['posted', undefined],
      ],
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
    assert.equal((body as unknown as { truncated: boolean }).truncated, true, 'the cut is said')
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

  it('/api/pull says `truncated` when this pull request has more history rows than the cap, and not at the cap', async () => {
    const r = rig()
    const flag = async (): Promise<boolean> =>
      (parse(await r.handle(request({ target: '/api/pull/acme/api/1' }))) as { truncated: boolean })
        .truncated
    const add = (at: number, number = 1): void =>
      store.addEvent({ kind: 'pass', repo: 'acme/api', number, headSha: null, detail: 'x' }, at)
    for (let n = 1; n <= PULL_EVENT_ROWS; n++) add(T0 + n)
    assert.equal(await flag(), false, 'exactly the cap is everything there is')
    add(T0)
    assert.equal(await flag(), true)
  })

  it("/api/pull says `truncated` for this pull request's notification rows too", async () => {
    const r = rig()
    for (let n = 1; n <= PULL_NOTIFICATION_ROWS; n++)
      sent({ kind: 'approved', number: 1, headSha: String(n) })
    const read = async (): Promise<boolean> =>
      (parse(await r.handle(request({ target: '/api/pull/acme/api/1' }))) as { truncated: boolean })
        .truncated
    assert.equal(await read(), false)
    sent({ kind: 'approved', number: 1, headSha: 'extra' })
    assert.equal(await read(), true)
  })

  it('/api/pull does not say `truncated` because other pull requests are busy', async () => {
    const r = rig()
    sent({ number: 1 })
    for (let n = 1; n <= PULL_NOTIFICATION_ROWS + 5; n++) sent({ number: n + 1000 })
    for (let n = 1; n <= PULL_EVENT_ROWS + 5; n++) {
      store.addEvent(
        { kind: 'pass', repo: 'acme/api', number: 2000 + n, headSha: null, detail: 'x' },
        T0 + n,
      )
    }
    const body = parse(await r.handle(request({ target: '/api/pull/acme/api/1' }))) as {
      truncated: boolean
      notifications: unknown[]
    }
    assert.equal(body.truncated, false)
    assert.equal(body.notifications.length, 1)
  })

  it('/api/pull says `truncated` when the pull request has more jobs than it lists', async () => {
    const r = rig()
    for (let n = 0; n < PULL_JOBS; n++) enqueueHead(1, `${n}`.padStart(40, '0'))
    const read = async (): Promise<{ truncated: boolean; jobs: unknown[] }> =>
      parse(await r.handle(request({ target: '/api/pull/acme/api/1' }))) as {
        truncated: boolean
        jobs: unknown[]
      }
    assert.equal((await read()).truncated, false)
    enqueueHead(1, 'f'.repeat(40))
    const over = await read()
    assert.equal(over.truncated, true)
    assert.equal(over.jobs.length, PULL_JOBS)
  })

  it('/api/pull still shows an item that waits on the owner when more than 500 newer rows of other pull requests exist, the way the inbox does', async () => {
    const r = rig()
    sent({ number: 1 })
    for (let n = 1; n <= PULL_NOTIFICATION_ROWS + 5; n++) sent({ number: n + 1000 })
    const home = parse(await r.handle(request({ target: '/api/inbox' }))) as {
      needsYou: { number: number }[]
    }
    assert.ok(
      home.needsYou.some((i) => i.number === 1),
      'the inbox lists it',
    )
    const page = parse(await r.handle(request({ target: '/api/pull/acme/api/1' }))) as {
      notifications: { waiting: boolean }[]
    }
    assert.deepEqual(
      page.notifications.map((n) => n.waiting),
      [true],
      'so does its page, with the Dismiss that follows',
    )
  })

  it('answers 404 with a fixed body for a path that is not an endpoint', async () => {
    const r = rig()
    for (const target of [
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

describe('the list cache', () => {
  const NEEDS = '/api/lists/needs-you'
  const FAILED = '/api/lists/failed'
  const get = (r: Rig, target: string): Promise<LocalApiResponse> => r.handle(request({ target }))
  const times = (r: Rig, name: string): number => r.reads.filter((n) => n === name).length
  const origin = `http://127.0.0.1:${PORT}`
  const pause = (): LocalApiRequest =>
    request({
      method: 'POST',
      target: '/api/pause',
      origin,
      secFetchSite: 'same-origin',
      secFetchMode: 'cors',
      secFetchDest: 'empty',
      fetchMetadata: true,
      contentType: 'application/json',
      body: () => Promise.resolve('{}'),
    })

  it('reads a finished list once for calls inside the window, and again after a change or when the window ends', async () => {
    const r = rig()
    const first = await get(r, FAILED)
    assert.equal(times(r, 'listNotificationsOfKindSince'), 1)
    r.clock.set(T0 + INBOX_CACHE_MS - 1)
    const second = await get(r, FAILED)
    assert.equal(second.body, first.body)
    assert.equal(times(r, 'listNotificationsOfKindSince'), 1, 'inside the window: from the cache')

    sent({ kind: 'failed', title: 'Changed after the first read', counts: null }, T0 - HOUR)
    const third = await get(r, FAILED)
    assert.equal(times(r, 'listNotificationsOfKindSince'), 2, 'a change in the store: read again')
    assert.match(third.body, /Changed after the first read/)

    r.clock.set(T0 + 2 * INBOX_CACHE_MS)
    await get(r, FAILED)
    assert.equal(times(r, 'listNotificationsOfKindSince'), 3, 'the window ended: read again')
  })

  it('reads a record and an author per row of Needs you once for calls inside the window', async () => {
    const r = rig()
    for (let i = 0; i < 5; i++) sent({ number: 500 + i })
    await get(r, NEEDS)
    assert.equal(times(r, 'getLatestRecordFindings'), 5)
    // the authors and the figures of all the rows are read at once; the inbox behind the list reads its own
    assert.equal(times(r, 'listPullAuthors'), 1)
    assert.equal(times(r, 'listReviewRuns'), 2)
    const authors = times(r, 'listPullJobs')
    await get(r, NEEDS)
    await get(r, NEEDS)
    assert.equal(times(r, 'getLatestRecordFindings'), 5, 'the same document is served')
    assert.equal(times(r, 'listPullJobs'), authors)
  })

  it('keeps each address apart, reads again for another store or time zone, and caches no failed answer', async () => {
    const r = rig()
    sent({ number: 501, repo: 'acme/api' })
    await get(r, NEEDS)
    await get(r, '/api/lists/needs-you/majors')
    await get(r, FAILED)
    // the inbox behind Needs you reads the newest rows of each of the five kinds, and the failed list reads its own once
    assert.equal(times(r, 'listNotificationsOfKindSince'), 6)
    const scans = times(r, 'listInboxCandidates')
    await get(r, NEEDS)
    await get(r, '/api/lists/needs-you/majors')
    assert.equal(times(r, 'listInboxCandidates'), scans, 'each address has its own cached answer')
    assert.equal((await get(r, '/api/lists/needs-you/nonsense')).status, 404)

    r.setZone('Asia/Tokyo')
    await get(r, FAILED)
    assert.equal(times(r, 'listNotificationsOfKindSince'), 7, 'another zone is another answer')

    const other = await openWatchStore(':memory:')
    try {
      r.setStore(other)
      await get(r, FAILED)
      assert.equal(times(r, 'listNotificationsOfKindSince'), 8, 'another store is another answer')
    } finally {
      other.close()
    }
  })

  it('reads again when the clock steps backwards', async () => {
    const r = rig()
    await get(r, FAILED)
    r.clock.set(T0 - 1000)
    await get(r, FAILED)
    assert.equal(times(r, 'listNotificationsOfKindSince'), 2)
  })

  it('forgets every cached list after an action, even when the store did not change', async () => {
    const r = rig()
    sent({ number: 501 })
    await get(r, NEEDS)
    await get(r, FAILED)
    const records = times(r, 'getLatestRecordFindings')
    const finished = times(r, 'listNotificationsOfKindSince')
    await get(r, NEEDS)
    await get(r, FAILED)
    assert.equal(times(r, 'getLatestRecordFindings'), records)
    assert.equal(times(r, 'listNotificationsOfKindSince'), finished)
    assert.equal((await r.handle(pause())).status, 200)
    await get(r, NEEDS)
    await get(r, FAILED)
    assert.ok(times(r, 'getLatestRecordFindings') > records, 'Needs you is read again')
    assert.ok(times(r, 'listNotificationsOfKindSince') > finished, 'a finished list is read again')
  })
})

describe('the People and Bots lists', () => {
  const get = (r: Rig, target: string): Promise<LocalApiResponse> => r.handle(request({ target }))
  const written = (n: number, author: string): void => {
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
      // the head the default notification names, so the draft still waits
      { ...job(n), headSha: 'a'.repeat(40), author },
    )
  }
  const bot = (n: number, checkedAt: number, seenUpdatedAt: string | null): void => {
    store.saveCheck({
      repo: 'acme/api',
      number: n,
      seenUpdatedAt,
      verdict: 'skipped',
      reason: 'bot_author',
      baseline: false,
      checkedAt,
      fingerprint: null,
      detail: null,
    })
  }

  it('groups what needs you by author: most waiting first, then the oldest first', async () => {
    const r = rig()
    const waiting = [
      [601, 'kai', 5 * HOUR],
      [602, 'sam', 2 * HOUR],
      [603, 'sam', 3 * HOUR],
      [604, 'lee', 4 * HOUR],
    ] as const
    for (const [n, author, age] of waiting) {
      written(n, author)
      sent({ number: n }, T0 - age)
    }
    sent({ number: 605 })
    const reply = await get(r, '/api/lists/people')
    assert.equal(reply.status, 200)
    const doc = JSON.parse(reply.body) as {
      total: number
      truncated: boolean
      authors: { author: string | null; count: number; rows: { number: number }[] }[]
    }
    assert.equal(doc.total, 5)
    assert.equal(doc.truncated, false)
    assert.deepEqual(
      doc.authors.map((a) => [a.author, a.count, a.rows.map((x) => x.number)]),
      [
        ['sam', 2, [603, 602]],
        ['kai', 1, [601]],
        ['lee', 1, [604]],
        [null, 1, [605]],
      ],
    )
    assert.equal((await get(r, '/api/lists/people/sam')).status, 404)
  })

  it('keeps at most 500 rows of 1,000 long ones, the longest waiting, with true counts', async () => {
    const r = rig()
    // quotes cost two characters each in the reply
    const long = '"'.repeat(5000)
    for (let n = 1; n <= 1000; n++) {
      written(2000 + n, `author-${n % 3}-${'x'.repeat(100)}`)
      sent({ number: 2000 + n, title: long, summary: long, createdAt: T0 - n * MIN }, T0 - n * MIN)
    }
    const reply = await get(r, '/api/lists/people')
    assert.equal(reply.status, 200)
    assert.ok(reply.body.length < MAX_RESPONSE_CHARS, String(reply.body.length))
    const doc = JSON.parse(reply.body) as {
      total: number
      authors: { count: number; rows: { number: number }[] }[]
    }
    assert.equal(doc.total, 1000)
    assert.equal(
      doc.authors.reduce((sum, a) => sum + a.count, 0),
      1000,
    )
    const numbers = doc.authors.flatMap((a) => a.rows.map((x) => x.number)).sort((a, b) => a - b)
    assert.equal(numbers.length, 500)
    assert.equal(numbers[0], 2501, 'the newest half is left out')
  })

  it('lists a bot request found by either route, read in the past 14 days, and no other check', async () => {
    const r = rig()
    const edge = T0 - 14 * 24 * HOUR
    bot(711, edge, '2026-12-01T00:00:00Z')
    bot(712, edge - 1, '2026-12-01T00:00:00Z')
    // asked by a notification alone: it has a request time and no search time
    store.recordPending(
      [
        {
          repo: 'acme/api',
          number: 713,
          source: 'notification',
          listed: false,
          requestAt: '2026-12-01T00:00:00Z',
          eventAt: null,
          seenUpdatedAt: null,
        },
      ],
      T0 - HOUR,
    )
    bot(713, T0 - HOUR, null)
    const other = (
      number: number,
      verdict: 'accepted' | 'skipped',
      reason: 'bot_author' | 'draft',
    ): void => {
      store.saveCheck({
        repo: 'acme/api',
        number,
        seenUpdatedAt: '2026-12-01T00:00:00Z',
        verdict,
        reason,
        baseline: false,
        checkedAt: T0,
        fingerprint: null,
        detail: null,
      })
    }
    other(714, 'accepted', 'bot_author')
    other(715, 'skipped', 'draft')
    const doc = JSON.parse((await get(r, '/api/lists/bots')).body) as {
      total: number
      days: number
      rows: { number: number }[]
    }
    assert.equal(doc.days, 14)
    assert.equal(doc.total, 2)
    assert.deepEqual(
      doc.rows.map((x) => x.number),
      [713, 711],
    )
    const one = store.listSkippedRequests('bot_author', edge, 1)
    assert.equal(one.total, 2)
    assert.deepEqual(
      one.rows.map((x) => x.number),
      [713],
    )
    assert.equal(botsDocument(one, T0).truncated, true)
  })

  it('lists the pull requests from bots that asked for your review, newest first', async () => {
    const r = rig()
    bot(701, T0 - 3 * HOUR, '2026-12-01T00:00:00Z')
    bot(702, T0 - HOUR, '2026-12-01T00:00:00Z')
    // read only because something happened on it: the review was never asked
    bot(703, T0, null)
    const reply = await get(r, '/api/lists/bots')
    assert.equal(reply.status, 200)
    const doc = JSON.parse(reply.body) as {
      total: number
      truncated: boolean
      rows: { repo: string; number: number; why: string; at: string }[]
    }
    assert.equal(doc.total, 2)
    assert.equal(doc.truncated, false)
    assert.deepEqual(
      doc.rows.map((x) => x.number),
      [702, 701],
    )
    assert.equal(doc.rows[0]?.why, 'a bot opened it')
    assert.equal(doc.rows[0]?.at, new Date(T0 - HOUR).toISOString())
    assert.equal((await get(r, '/api/lists/bots/x')).status, 404)
    assert.equal(
      (await r.handle(request({ target: '/api/lists/bots', cookie: undefined }))).status,
      403,
    )
  })
})

describe('one number, one meaning: both sides of each pair come from one seeded store', () => {
  const get = (r: Rig, target: string): Promise<LocalApiResponse> => r.handle(request({ target }))
  type Home = {
    outcomes24h: { commented: number; approved: number; noFindings: number; failed: number }
    finished: Record<
      'commented' | 'approved' | 'noFindings' | 'failed',
      { id: number; kind: string }[]
    >
    doneToday: {
      commented: number
      approved: number
      draftsLeft: number
      noFindings: number
      yourCall: number
      failed: number
    }
    endedToday: Home['doneToday']
    kpis: { needsYou: { total: number; drafts: number; yourCall: number } }
    repos: { repo: string; waiting: number; finished: number }[]
  }
  type InboxBody = {
    home: Home
    needsYou: { id: number; repo: string | null }[]
    health: { queue: { failed: number } }
  }
  type ListBody = { total: number; rows: { id: number; review: unknown }[]; truncated: boolean }
  /** Twelve approved, three commented, one failed, in two repositories, and two items waiting on the owner. */
  const seed = (): void => {
    for (let n = 1; n <= 12; n++) {
      sent(
        {
          kind: 'approved',
          number: 100 + n,
          repo: n <= 8 ? 'acme/api' : 'acme/web',
          counts: null,
          createdAt: T0 - n * 10 * MIN,
        },
        T0 - n * 10 * MIN,
      )
    }
    for (let n = 1; n <= 3; n++) {
      sent(
        { kind: 'posted', number: 200 + n, counts: { minor: 1 }, createdAt: T0 - n * MIN },
        T0 - n * MIN,
      )
    }
    sent({ kind: 'failed', number: 300, counts: null, createdAt: T0 - 5 * MIN }, T0 - 5 * MIN)
    sent({ kind: 'draft_ready', number: 400 }, T0 - 30 * MIN)
    sent({ kind: 'needs_you', number: 401, repo: 'acme/web', counts: null }, T0 - 40 * MIN)
  }
  const bothSides = async (
    r: Rig,
  ): Promise<{ inbox: InboxBody; lists: Record<string, ListBody> }> => {
    const inbox = parse(await get(r, '/api/inbox')) as InboxBody
    const lists: Record<string, ListBody> = {}
    for (const name of ['changes', 'approved', 'no-findings', 'failed']) {
      lists[name] = parse(await get(r, `/api/lists/${name}`)) as ListBody
    }
    return { inbox, lists }
  }

  it("Home's tab count, the sidebar count and the list screen's total are one number per kind", async () => {
    seed()
    const { inbox, lists } = await bothSides(rig())
    const day = inbox.home.outcomes24h
    assert.deepEqual(day, { commented: 3, requested: 0, approved: 12, noFindings: 0, failed: 1 })
    assert.equal(lists['changes']?.total, day.commented)
    assert.equal(lists['approved']?.total, day.approved)
    assert.equal(lists['no-findings']?.total, day.noFindings)
    assert.equal(lists['failed']?.total, day.failed)
  })

  it('a finished tab lists rows from the notifications its count counts: never a count over "nothing here"', async () => {
    seed()
    const { inbox, lists } = await bothSides(rig())
    const finished = inbox.home.finished
    // 12 approved, only the newest ten kept on Home: the same ten the list screen starts with
    assert.equal(finished.approved.length, 10)
    assert.deepEqual(
      finished.approved.map((r) => r.id),
      lists['approved']?.rows.slice(0, 10).map((r) => r.id),
    )
    assert.deepEqual(
      finished.commented.map((r) => r.id),
      lists['changes']?.rows.map((r) => r.id),
    )
    assert.deepEqual(
      finished.failed.map((r) => r.id),
      lists['failed']?.rows.map((r) => r.id),
    )
    for (const [key, count] of Object.entries(inbox.home.outcomes24h) as [
      keyof Home['finished'],
      number,
    ][]) {
      assert.equal(
        count > 0,
        finished[key].length > 0,
        `${key}: a count above zero has rows, a zero has none`,
      )
      assert.equal(finished[key].length, Math.min(10, count), key)
    }
    assert.equal(
      finished.approved.every((r) => r.kind === 'approved'),
      true,
    )
  })

  it('"Finished today" and the 24-hour counts agree when everything finished today, and waiting items are counted apart', async () => {
    seed()
    const { inbox } = await bothSides(rig())
    const { draftsLeft, yourCall, ...finished } = inbox.home.doneToday
    assert.deepEqual(finished, inbox.home.outcomes24h)
    assert.equal(typeof draftsLeft, 'number')
    assert.equal(typeof yourCall, 'number')
    assert.equal(inbox.home.kpis.needsYou.total, inbox.needsYou.length)
    assert.equal(
      inbox.home.kpis.needsYou.drafts + inbox.home.kpis.needsYou.yourCall,
      inbox.needsYou.length,
    )
  })

  it('every review that ended today is in one row of the day: a notice left to the owner counts even after its pull request was merged and it stopped waiting', async () => {
    const approved = sent({ kind: 'approved', number: 1, counts: null }, T0 - 50 * MIN)
    const left = sent({ kind: 'needs_you', number: 2, counts: null }, T0 - 40 * MIN)
    sent({ kind: 'draft_ready', number: 3 }, T0 - 30 * MIN)
    sent({ kind: 'posted', number: 4, counts: { minor: 1 } }, T0 - 20 * MIN)
    assert.notEqual(approved, left)
    store.markTouched(left, T0 - 10 * MIN)
    const { inbox } = await bothSides(rig())
    const day = inbox.home.doneToday
    assert.deepEqual(
      { ...day },
      {
        commented: 1,
        requested: 0,
        approved: 1,
        draftsLeft: 1,
        noFindings: 0,
        yourCall: 1,
        failed: 0,
      },
    )
    assert.equal(inbox.home.kpis.needsYou.total, 1, 'the merged one no longer waits')
    assert.equal(
      Object.values(day).reduce((sum, n) => sum + n, 0),
      4,
      'the four reviews that ended',
    )
  })

  it('a notice raised later about a review that already ended is not a second review: a held approval and a push', async () => {
    const approved = sent({ kind: 'approved', number: 1, jobId: 11, counts: null }, T0 - 50 * MIN)
    sent(
      {
        kind: 'needs_you',
        number: 1,
        jobId: 11,
        summary: 'The approval is held',
        episode: 'approval:11:5',
      },
      T0 - 40 * MIN,
    )
    sent({ kind: 'posted', number: 2, jobId: 12, counts: { minor: 1 } }, T0 - 30 * MIN)
    sent(
      { kind: 'needs_you', number: 2, jobId: 12, summary: 'A push', episode: 'head_move:12' },
      T0 - 20 * MIN,
    )
    sent({ kind: 'needs_you', number: 3, jobId: 13, summary: 'Left to you' }, T0 - 10 * MIN)
    assert.notEqual(approved, null)
    const { inbox } = await bothSides(rig())
    // the contract's count is of notices; the window's is of reviews
    assert.equal(inbox.home.doneToday.yourCall, 3)
    assert.deepEqual(
      { ...inbox.home.endedToday },
      {
        commented: 1,
        requested: 0,
        approved: 1,
        draftsLeft: 0,
        noFindings: 0,
        yourCall: 1,
        failed: 0,
      },
    )
  })

  it('"Finished today" stops at the owner\'s midnight while the 24-hour counts do not', async () => {
    sent({ kind: 'approved', number: 1, counts: null, createdAt: T0 - 22 * HOUR }, T0 - 22 * HOUR)
    sent({ kind: 'approved', number: 2, counts: null, createdAt: T0 - 20 * MIN }, T0 - 20 * MIN)
    const { inbox, lists } = await bothSides(rig())
    // T0 is 21:00 in the harness zone: 22 hours ago is yesterday evening, inside the last 24 hours but not today
    assert.equal(inbox.home.outcomes24h.approved, 2)
    assert.equal(lists['approved']?.total, 2)
    assert.equal(inbox.home.doneToday.approved, 1)
  })

  it('each repository row counts what waits there and what finished there, and the rows add up to the totals', async () => {
    seed()
    const { inbox } = await bothSides(rig())
    const byRepo = Object.fromEntries(inbox.home.repos.map((r) => [r.repo, r]))
    assert.deepEqual(byRepo['acme/api'], { repo: 'acme/api', waiting: 1, finished: 8 + 3 + 1 })
    assert.deepEqual(byRepo['acme/web'], { repo: 'acme/web', waiting: 1, finished: 4 })
    const waiting = inbox.home.repos.reduce((sum, r) => sum + r.waiting, 0)
    const finished = inbox.home.repos.reduce((sum, r) => sum + r.finished, 0)
    assert.equal(waiting, inbox.needsYou.length)
    assert.equal(
      finished,
      Object.values(inbox.home.outcomes24h).reduce((a, b) => a + b, 0),
    )
  })

  it('lists a repository the settings name even when nothing waits or finished there', async () => {
    const r = rig({ toml: '[repos."acme/quiet"]\n[repos."acme/*"]\n' })
    const inbox = parse(await get(r, '/api/inbox')) as InboxBody
    assert.deepEqual(inbox.home.repos, [{ repo: 'acme/quiet', waiting: 0, finished: 0 }])
  })

  it("the status bar's failed count is the jobs in the failed state, which is not the 24-hour Failed list", async () => {
    seed()
    enqueue(500)
    const claimed = store.claimNext(T0 - 3 * HOUR)
    assert.ok(claimed)
    store.releaseClaim(claimed.id, T0 - 2 * 24 * HOUR, 'engine:timeout', 1)
    const { inbox, lists } = await bothSides(rig())
    assert.equal(inbox.health.queue.failed, 1, 'a job that failed two days ago is a failed job')
    assert.equal(
      lists['failed']?.total,
      1,
      'the Failed list counts the one failed review of the last day',
    )
    assert.notEqual(inbox.health.queue.failed, 0)
  })

  it('a list row says when its pull request is queued again, with its place, and when it is being reviewed again', async () => {
    seed()
    enqueue(101)
    enqueue(102)
    const claimed = store.claimNext(T0 - MIN)
    assert.ok(claimed)
    const { lists, inbox } = await bothSides(rig())
    const review = (n: number): unknown =>
      lists['approved']?.rows.find((row) => (row as { id: number; number?: number }).number === n)
        ?.review
    const reviews = (lists['approved']?.rows ?? []).map((row) => ({
      number: (row as unknown as { number: number }).number,
      review: row.review,
    }))
    assert.equal(review(101) !== undefined, true)
    assert.deepEqual(
      reviews
        .filter((x) => x.review !== null)
        .map((x) => [x.number, x.review])
        .sort(),
      [
        [101, { state: 'reviewing' }],
        [102, { state: 'queued', place: 1 }],
      ],
    )
    const home = inbox.home.finished.approved as unknown as { number: number; review: unknown }[]
    assert.deepEqual(
      home
        .filter((x) => x.review !== null)
        .map((x) => x.number)
        .sort(),
      [101, 102],
    )
  })
})

describe('the pulse and the pull request cache', () => {
  const get = (r: Rig, target: string): Promise<LocalApiResponse> => r.handle(request({ target }))
  const act = (target: string): LocalApiRequest =>
    request({
      method: 'POST',
      target,
      origin: `http://127.0.0.1:${PORT}`,
      secFetchSite: 'same-origin',
      secFetchMode: 'cors',
      secFetchDest: 'empty',
      fetchMetadata: true,
      contentType: 'application/json',
      body: () => Promise.resolve('{}'),
    })
  const times = (r: Rig, name: string): number => r.reads.filter((n) => n === name).length
  type Pulse = {
    mark: string
    generatedAt: string
    health: { queue: { queued: number }; lastFailure: unknown }
  }

  it('answers with the store change mark and the health block, and nothing heavy', async () => {
    const r = rig()
    const body = parse(await get(r, '/api/pulse')) as Pulse
    assert.equal(body.mark, store.changeMark())
    assert.equal(body.health.queue.queued, 0)
    assert.equal(body.generatedAt, new Date(T0).toISOString())
    assert.equal(times(r, 'listInboxCandidates'), 0, 'no inbox read')
    assert.equal(times(r, 'listRecent'), 0)
  })

  it('names the version of PRowlet that is running, so an open window can tell an upgrade', async () => {
    const r = rig()
    const body = parse(await get(r, '/api/pulse')) as { app: string }
    assert.equal(body.app, APP_VERSION)
  })

  it('has a mark that changes with any write to the store', async () => {
    const r = rig()
    const before = (parse(await get(r, '/api/pulse')) as Pulse).mark
    sent({ title: 'Arrived after the first poll' })
    const after = (parse(await get(r, '/api/pulse')) as Pulse).mark
    assert.notEqual(after, before)
    const same = (parse(await get(r, '/api/pulse')) as Pulse).mark
    assert.equal(same, after, 'a read changes nothing')
  })

  it('carries the last failed GitHub check and the time the oldest review began', async () => {
    store.patchState({ lastFailure: { kind: 'rate_limited', message: 'x', at: T0 - 1000 } })
    enqueue(7)
    const claimed = store.claimNext(T0 - 5000)
    assert.ok(claimed)
    const health = (
      parse(await get(rig(), '/api/pulse')) as {
        health: {
          lastFailure: { sentence: string; at: string } | null
          reviewingSince: string | null
        }
      }
    ).health
    assert.equal(health.lastFailure?.at, new Date(T0 - 1000).toISOString())
    assert.match(health.lastFailure?.sentence ?? '', /rate-limiting/i)
    assert.equal(health.reviewingSince, new Date(T0 - 5000).toISOString())
  })

  it('is served from the cache inside the window, and read again after a change or when the window ends', async () => {
    const r = rig()
    const first = await get(r, '/api/pulse')
    const reads = times(r, 'listJobs')
    r.clock.set(T0 + PULSE_CACHE_MS - 1)
    assert.equal((await get(r, '/api/pulse')).body, first.body)
    assert.equal(times(r, 'listJobs'), reads, 'inside the window: from the cache')
    sent({ title: 'Changed' })
    await get(r, '/api/pulse')
    assert.ok(times(r, 'listJobs') > reads, 'a change: read again')
    const after = times(r, 'listJobs')
    r.clock.set(T0 + 2 * PULSE_CACHE_MS)
    await get(r, '/api/pulse')
    assert.ok(times(r, 'listJobs') > after, 'the window ended: read again')
  })

  it("over an idle minute at the window's cadence (a poll every 2 s, the heavy read every 10 s), 20 of 30 polls are served from the cache", async () => {
    const r = rig()
    await get(r, '/api/pulse')
    await get(r, '/api/inbox')
    r.reads.length = 0
    let hits = 0
    let polls = 0
    let pollReads = 0
    for (let at = 2000; at <= 60_000; at += 2000) {
      r.clock.set(T0 + at)
      const before = r.reads.length
      await get(r, '/api/pulse')
      polls++
      const used = r.reads.length - before
      pollReads += used
      // a poll served from the cache reads only the store's change mark
      if (used === 1) hits++
      if (at % 10_000 === 0) await get(r, '/api/inbox')
    }
    assert.equal(polls, 30)
    assert.equal(hits, 20)
    assert.equal(pollReads, 70, '20 polls read the mark once, 10 read the whole health block')
  })

  it('keeps no pulse for a failed read', async () => {
    const r = rig()
    store.getState = () => {
      throw new Error('the disk said no')
    }
    assert.equal((await get(r, '/api/pulse')).status, 500)
  })

  it('reads a pull request once for calls inside the window, and again after a change, an action or the end of the window', async () => {
    const r = rig()
    enqueue(412)
    const target = '/api/pull/acme/api/412'
    const first = await get(r, target)
    assert.equal(first.status, 200)
    const reads = times(r, 'listPullNotifications')
    assert.equal(reads, 1)
    r.clock.set(T0 + INBOX_CACHE_MS - 1)
    assert.equal((await get(r, target)).body, first.body)
    assert.equal(times(r, 'listPullNotifications'), reads, 'inside the window: from the cache')

    sent({ number: 412, title: 'A change to this pull request' })
    await get(r, target)
    assert.equal(times(r, 'listPullNotifications'), reads + 1, 'a change in the store: read again')

    r.clock.set(T0 + 2 * INBOX_CACHE_MS)
    await get(r, target)
    assert.equal(times(r, 'listPullNotifications'), reads + 2, 'the window ended: read again')
  })

  it('reads the pulse and a pull request again after an action that changed nothing in the store, inside the window', async () => {
    const r = rig()
    enqueue(412)
    const target = '/api/pull/acme/api/412'
    await get(r, '/api/pulse')
    await get(r, target)
    const jobs = times(r, 'listJobs')
    const pulls = times(r, 'listPullNotifications')
    await get(r, '/api/pulse')
    await get(r, target)
    assert.equal(times(r, 'listJobs'), jobs, 'primed: both come from their caches')
    assert.equal(times(r, 'listPullNotifications'), pulls)
    assert.equal((await r.handle(act('/api/pause'))).status, 200)
    const afterAction = times(r, 'listJobs')
    await get(r, '/api/pulse')
    assert.ok(times(r, 'listJobs') > afterAction, 'the pulse is read again after an action')
    await get(r, target)
    assert.equal(
      times(r, 'listPullNotifications'),
      pulls + 1,
      'the pull request is read again after an action',
    )
  })

  it('keeps each pull request apart, reads again for another zone and caches no 404', async () => {
    const r = rig()
    enqueue(412)
    enqueue(413)
    await get(r, '/api/pull/acme/api/412')
    await get(r, '/api/pull/acme/api/413')
    assert.equal(times(r, 'listPullNotifications'), 2)
    await get(r, '/api/pull/acme/api/412')
    await get(r, '/api/pull/ACME/API/413')
    assert.equal(
      times(r, 'listPullNotifications'),
      2,
      'each address and its spellings share one answer',
    )
    r.setZone('Asia/Tokyo')
    await get(r, '/api/pull/acme/api/412')
    assert.equal(times(r, 'listPullNotifications'), 3, 'another zone is another answer')
    assert.equal((await get(r, '/api/pull/acme/api/0')).status, 404)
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
    const posted = await r.handle(session(FAKE_GITHUB_TOKEN))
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
    for (const kind of ['peer', 'host', 'origin', 'cookie', 'token', 'type'] as const) {
      assert.match(REFUSAL_LINES[kind], /^window: refused [a-z ]+$/)
    }
  })
})

describe('windowSentence off', () => {
  it('says off, and names the restart when config.toml disagrees with the running service', () => {
    assert.equal(
      windowSentence({ port: 47615, error: 'off', pid: 5 }, 5, false),
      'window off ([window] enabled = false)',
    )
    assert.match(
      windowSentence({ port: 47615, error: 'off', pid: 5 }, 5, true) ?? '',
      /restart with `prowlet restart` to apply$/,
    )
    assert.match(
      windowSentence({ port: 47615, error: null, pid: 5 }, 5, false) ?? '',
      /^local API on 127\.0\.0\.1:47615; config\.toml now has \[window\] enabled = false: restart/,
    )
    assert.match(
      windowSentence({ port: 47615, error: 'in_use', pid: 5 }, 5, false) ?? '',
      /in use; set window\.port; config\.toml now has \[window\] enabled = false: restart/,
    )
    assert.equal(windowSentence({ port: 47615, error: 'off', pid: 5 }, 6, false), null)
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
    assert.equal(
      windowSentence({ port: 47615, error: 'no_page', pid: 5 }, 5),
      'window unavailable: page files missing',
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

describe('/api/settings', () => {
  it('is settingsDocument of the settings in force, with no token, no path and no webhook address', async () => {
    const answer = await rig().handle(request({ target: '/api/settings' }))
    assert.equal(answer.status, 200)
    assert.equal(answer.body, JSON.stringify(settingsDocument(config())))
    const body = parse(answer) as {
      account: string
      notify: { macos: boolean; webhook: boolean; headline: string }
      windowPort: number
    }
    assert.equal(body.account, 'octo-owner')
    assert.deepEqual(body.notify, { macos: false, webhook: false, headline: 'reason_first' })
    assert.equal(body.windowPort, 47615)
    assert.equal(answer.body.includes(FAKE_GITHUB_TOKEN), false)
    assert.equal(answer.body.includes(TOKEN), false)
    assert.equal(/\/(Users|home)\//.test(answer.body), false)
  })

  it('says a webhook is set and never shows its address, and writes quiet hours as times', () => {
    const resolved = resolveConfig(
      '[github]\naccount = "octo-owner"\n[notify]\nwebhook = "https://hooks.example.com/services/SECRET-PATH-123"\n[schedule]\nquiet_hours = "22:00-07:00"\n',
      'UTC',
    )
    assert.ok(resolved.ok)
    const document = settingsDocument(resolved.config)
    assert.equal(document.notify.webhook, true)
    assert.equal(document.schedule.quietHours, '22:00 to 07:00')
    assert.equal(JSON.stringify(document).includes('SECRET-PATH-123'), false)
    assert.equal(JSON.stringify(document).includes('hooks.example.com'), false)
  })
})

describe('the actions', () => {
  const origin = `http://127.0.0.1:${PORT}`
  const ENDPOINTS = [
    { target: '/api/pause', call: 'pause' },
    { target: '/api/resume', call: 'resume' },
    { target: '/api/review-again/acme/api/412', call: 'review acme/api#412' },
    { target: '/api/dismiss/acme/api/412', call: 'dismiss acme/api#412' },
    { target: '/api/post-draft/acme/api/412', call: 'post acme/api#412' },
  ]
  /** The request the page's own fetch sends. */
  const act = (target: string, over: Partial<LocalApiRequest> = {}): LocalApiRequest =>
    request({
      method: 'POST',
      target,
      origin,
      secFetchSite: 'same-origin',
      secFetchMode: 'cors',
      secFetchDest: 'empty',
      fetchMetadata: true,
      contentType: 'application/json',
      body: () => Promise.resolve('{}'),
      ...over,
    })

  beforeEach(() => enqueue(412))

  it('runs the command for each endpoint, once, and answers with its own sentence', async () => {
    for (const { target, call } of ENDPOINTS) {
      const r = rig()
      r.setActionResult({ exit: 0, message: `the sentence of ${call}` })
      const answer = await r.handle(act(target))
      assert.equal(answer.status, 200, target)
      assert.deepEqual(parse(answer), {
        ok: true,
        result: 'done',
        message: `the sentence of ${call}`,
      })
      assert.deepEqual(r.actionCalls, [call])
      assert.deepEqual(r.refusals, [])
    }
  })

  it('answers a command that refuses with 422, ok false and its sentence', async () => {
    const r = rig()
    r.setActionResult({ exit: 1, message: 'acme/api#412 has not been seen asking for your review' })
    const answer = await r.handle(act('/api/review-again/acme/api/412'))
    assert.equal(answer.status, 422)
    assert.deepEqual(parse(answer), {
      ok: false,
      result: 'failed',
      message: 'acme/api#412 has not been seen asking for your review',
    })
  })

  it('passes the sentence of "already paused" and "not paused" through untouched', async () => {
    const r = rig()
    r.setActionResult({ exit: 0, message: 'already paused (since earlier)' })
    assert.equal(
      (parse(await r.handle(act('/api/pause'))) as { message: string }).message,
      'already paused (since earlier)',
    )
    r.setActionResult({ exit: 0, message: 'not paused' })
    assert.equal(
      (parse(await r.handle(act('/api/resume'))) as { message: string }).message,
      'not paused',
    )
  })

  it('refuses a request without a session, and runs nothing', async () => {
    for (const { target } of ENDPOINTS) {
      const r = rig()
      for (const cookie of [undefined, `${SESSION_COOKIE}=nope`, 'other=1']) {
        const answer = await r.handle(act(target, { cookie }))
        assert.equal(answer.status, 403, target)
        assert.equal(answer.body, FORBIDDEN)
      }
      assert.deepEqual(r.actionCalls, [])
      assert.ok(r.refusals.every((k) => k === 'cookie'))
    }
  })

  it('refuses another site, the same site on another port, and a request with no Sec-Fetch-Site', async () => {
    for (const { target } of ENDPOINTS) {
      const r = rig()
      for (const site of ['cross-site', 'same-site', 'none', 'nonsense', undefined]) {
        const answer = await r.handle(act(target, { secFetchSite: site }))
        assert.equal(answer.status, 403, `${target} ${String(site)}`)
        assert.equal(answer.body, FORBIDDEN)
      }
      assert.deepEqual(r.actionCalls, [])
    }
  })

  it('refuses a foreign, null or missing Origin', async () => {
    for (const { target } of ENDPOINTS) {
      const r = rig()
      for (const o of [
        'http://evil.example',
        'null',
        undefined,
        `http://localhost:${PORT}`,
        `http://127.0.0.1:${PORT + 1}`,
        `https://127.0.0.1:${PORT}`,
      ]) {
        const answer = await r.handle(act(target, { origin: o }))
        assert.equal(answer.status, 403, `${target} ${String(o)}`)
      }
      assert.deepEqual(r.actionCalls, [])
      assert.ok(r.refusals.every((k) => k === 'origin'))
    }
  })

  it('refuses a form or text content type, or none, and logs its own line', async () => {
    for (const { target } of ENDPOINTS) {
      const r = rig()
      for (const type of [
        'application/x-www-form-urlencoded',
        'multipart/form-data; boundary=x',
        'text/plain',
        'application/jsonx',
        'text/json',
        '',
        undefined,
      ]) {
        const answer = await r.handle(act(target, { contentType: type }))
        assert.equal(answer.status, 403, `${target} ${String(type)}`)
        assert.equal(answer.body, FORBIDDEN)
      }
      assert.deepEqual(r.actionCalls, [])
      assert.ok(r.refusals.every((k) => k === 'type'))
    }
    assert.match(REFUSAL_LINES.type, /^window: refused /)
  })

  it('accepts a JSON content type with a charset, in any case', async () => {
    const r = rig()
    for (const type of ['application/json; charset=utf-8', 'Application/JSON']) {
      assert.equal((await r.handle(act('/api/pause', { contentType: type }))).status, 200, type)
    }
  })

  it('answers 404 for a path with . or .. or anything not plain, and runs nothing', async () => {
    const r = rig()
    for (const verb of ['review-again', 'dismiss', 'post-draft']) {
      for (const tail of [
        '../api/412',
        './api/412',
        'acme/../412',
        'acme/./412',
        '../../412',
        'acme/api/0',
        'acme/api/-1',
        'acme/api/1e3',
        'acme/api/0412',
        'acme/api/1234567890',
        'acme/a%2Fb/412',
        'acme/%2e%2e/412',
        'acme/api/',
        'acme/api',
        'acme/api/412/extra',
        'ac me/api/412',
      ]) {
        const answer = await r.handle(act(`/api/${verb}/${tail}`))
        assert.ok([404, 405].includes(answer.status), `${verb} ${tail} -> ${answer.status}`)
      }
    }
    assert.deepEqual(r.actionCalls, [])
  })

  it('refuses a path that is not plain even when the store claims to know every pull request', async () => {
    const r = rig()
    const knowsAll = new Proxy(store, {
      get(target, name, receiver) {
        if (name === 'listPullJobs') return () => [{ id: 1 }]
        const value = Reflect.get(target, name, receiver) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    r.setStore(knowsAll)
    for (const tail of [
      '../api/412',
      'acme/../412',
      'acme/./412',
      './api/412',
      'ac%2Fme/api/412',
      'ac me/api/412',
    ]) {
      for (const verb of ['review-again', 'dismiss', 'post-draft']) {
        const answer = await r.handle(act(`/api/${verb}/${tail}`))
        assert.ok([404, 405].includes(answer.status), `${verb} ${tail} -> ${answer.status}`)
      }
    }
    assert.deepEqual(r.actionCalls, [])
    assert.equal((await r.handle(act('/api/dismiss/acme/api/412'))).status, 200)
  })

  it('answers 404 for a pull request the store has never seen, and runs nothing', async () => {
    const r = rig()
    for (const verb of ['review-again', 'dismiss', 'post-draft']) {
      for (const tail of ['acme/api/413', 'acme/other/412', 'nobody/api/412']) {
        const answer = await r.handle(act(`/api/${verb}/${tail}`))
        assert.equal(answer.status, 404, `${verb} ${tail}`)
        assert.equal(answer.body, '{"error":"not found"}')
      }
    }
    assert.deepEqual(r.actionCalls, [])
  })

  it('finds the pull request by its lower-case key, and runs the command on that key', async () => {
    const r = rig()
    const answer = await r.handle(act('/api/dismiss/ACME/Api/412'))
    assert.equal(answer.status, 200)
    assert.deepEqual(r.actionCalls, ['dismiss acme/api#412'])
  })

  it('takes nothing from the body: it must be exactly an empty object', async () => {
    const r = rig()
    for (const body of [
      '{"repo":"evil/x","number":1}',
      '{"a":1}',
      '[]',
      '"x"',
      'null',
      '7',
      'not json',
      '',
    ]) {
      const answer = await r.handle(
        act('/api/dismiss/acme/api/412', { body: () => Promise.resolve(body) }),
      )
      assert.equal(answer.status, 400, body)
    }
    assert.equal(
      (await r.handle(act('/api/pause', { body: () => Promise.resolve(null) }))).status,
      413,
    )
    assert.deepEqual(r.actionCalls, [])
  })

  it('ignores a query string, and takes no repository or number from it', async () => {
    const r = rig()
    const answer = await r.handle(act('/api/dismiss/acme/api/412?repo=evil/x&number=9'))
    assert.equal(answer.status, 200)
    assert.deepEqual(r.actionCalls, ['dismiss acme/api#412'])
  })

  it('is POST only: a GET, PUT or DELETE on an action path is 405 and runs nothing', async () => {
    const r = rig()
    for (const { target } of ENDPOINTS) {
      for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
        const answer = await r.handle(act(target, { method }))
        assert.equal(answer.status, 405, `${method} ${target}`)
      }
    }
    assert.deepEqual(r.actionCalls, [])
  })

  it('runs one action at a time, in the order asked', async () => {
    const order: string[] = []
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const r = rig()
    // a rig whose first action waits: build a second handler over the same store
    const raw = createLocalApi({
      version: APP_VERSION,
      notes: NO_NOTES,
      token: TOKEN,
      safeEqual,
      sessionMac: hmacBase64Url,
      randomId: () => 'code-abcdefghijklmnop',
      hmac: hmacOf,
      pages: FAKE_PAGES,
      read: () => ({ config: config(), store }),
      lock: {
        inspect: () => Promise.resolve(LOCK),
        acquire: () => Promise.reject(new Error('no')),
      },
      actions: {
        pause: async () => {
          order.push('pause start')
          await gate
          order.push('pause end')
          return { exit: 0, message: 'p' }
        },
        resume: () => {
          order.push('resume')
          return Promise.resolve({ exit: 0, message: 'r' })
        },
        reviewAgain: () => Promise.reject(new Error('no')),
        dismiss: () => Promise.reject(new Error('no')),
        dismissFinding: () => Promise.reject(new Error('no')),
        undismissFinding: () => Promise.reject(new Error('no')),
        postDraft: () => Promise.reject(new Error('no')),
        rememberNote: () => Promise.reject(new Error('no')),
        removeNote: () => Promise.reject(new Error('no')),
        ask: () => Promise.reject(new Error('no')),
        cancelAsk: () => Promise.reject(new Error('no')),
      },
      clock: fixedClock(T0),
      refused: () => undefined,
    })
    const code = JSON.parse(
      (
        await raw(
          request({
            method: 'POST',
            target: '/api/code',
            cookie: undefined,
            authorization: `Bearer ${TOKEN}`,
          }),
        )
      ).body,
    ) as { code: string }
    await raw(session(code.code))
    const first = raw(act('/api/pause'))
    const second = raw(act('/api/resume'))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(order, ['pause start'])
    release()
    await Promise.all([first, second])
    assert.deepEqual(order, ['pause start', 'pause end', 'resume'])
    void r
  })

  it('answers 500 with a fixed body when a command throws, never the failure', async () => {
    const r = rig()
    r.setActionResult(undefined as unknown as { exit: number; message: string })
    const answer = await r.handle(act('/api/pause'))
    assert.equal(answer.status, 500)
    assert.equal(answer.body, '{"error":"the service could not answer"}')
  })

  it('forgets the cached inbox after an action', async () => {
    const r = rig()
    await r.handle(request({ target: '/api/inbox' }))
    const before = r.reads.filter((n) => n === 'listInboxCandidates').length
    await r.handle(request({ target: '/api/inbox' }))
    assert.equal(r.reads.filter((n) => n === 'listInboxCandidates').length, before)
    await r.handle(act('/api/pause'))
    await r.handle(request({ target: '/api/inbox' }))
    assert.ok(r.reads.filter((n) => n === 'listInboxCandidates').length > before)
  })
})

// The API runs inside the process that holds the single-instance lock, and asks the real lock (real `lockHolder`
// logic, a fake process table) whether PRowlet is running. The lock must not call its own holder a leftover.
describe('the API served by the lock holder', () => {
  const SELF = 500
  const STARTED = 'Tue Nov 25 10:00:00 2026'
  const done = (stdout: string): Ran => ({
    exit: { code: 0, signal: null },
    stdout,
    stderr: '',
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
  })
  const processes: ProcessPort = {
    run: () => Promise.resolve(done(`${STARTED} /usr/local/bin/node\n`)),
  }
  type Node = { tag: string; children: (Node | string)[] }
  type Window = {
    statusBarView(health: unknown): Node[]
  }
  type Home = { homeView(inbox: unknown, now: number): Node[] }
  const words = (nodes: (Node | string)[]): string =>
    nodes.map((n) => (typeof n === 'string' ? n : words(n.children))).join('|')
  let dir = ''
  let page: Window
  let home: Home
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prowlet-api-lock-'))
    const url = pathToFileURL(
      join(import.meta.dirname, '..', '..', '..', 'src', 'window', 'render.js'),
    ).href
    page = (await import(url)) as Window
    home = (await import(url.replace(/render\.js$/, 'home.js'))) as Home
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('answers running with its own pid on health and inbox, and the window says Running or Paused', async () => {
    const lock = fileLock({ path: join(dir, 'prowlet.lock'), processes, selfPid: SELF })
    const got = await lock.acquire()
    assert.ok(got.ok)
    const r = rig({ lock })
    const health = parse(await r.handle(request({ target: '/api/health' }))) as {
      service: { running: boolean; pid: number }
    }
    assert.deepEqual(health.service, { running: true, pid: SELF })
    const inbox = parse(await r.handle(request({ target: '/api/inbox' }))) as {
      health: { service: { running: boolean; pid: number }; paused: unknown }
    }
    assert.deepEqual(inbox.health.service, { running: true, pid: SELF })
    const running = words(page.statusBarView(inbox.health))
    assert.match(running, /Running/)
    assert.doesNotMatch(running, /Stopped/)

    store.patchState({ paused: true, pausedAt: T0 - HOUR })
    r.clock.set(T0 + HOUR) // past the inbox cache
    const paused = parse(await r.handle(request({ target: '/api/inbox' }))) as {
      health: { service: { running: boolean }; paused: unknown }
    }
    assert.equal(paused.health.service.running, true)
    const text = words(home.homeView(paused, T0 + HOUR))
    assert.match(text, /Reviewing is paused\./)
    assert.match(text, /No review starts until you resume/)
    assert.doesNotMatch(text, /Stopped/)
    await got.release()
  })

  it('a lock that was never taken by this process is not running', async () => {
    await writeFile(join(dir, 'prowlet.lock'), formatLock({ pid: SELF, started: STARTED }))
    const lock = fileLock({ path: join(dir, 'prowlet.lock'), processes, selfPid: SELF })
    const health = parse(await rig({ lock }).handle(request({ target: '/api/health' }))) as {
      service: { running: boolean; pid: number | null }
    }
    assert.equal(health.service.running, false)
  })
})

/** A handler with no pre-made session over the test store, for the tests of the signed cookie; `over` replaces any dependency. */
function bare(over: Partial<LocalApiDeps> = {}): {
  handle: LocalApiHandle
  clock: ReturnType<typeof fixedClock>
  refusals: RefusalKind[]
  mint(): Promise<string>
  mintAnswer(token: string): Promise<LocalApiResponse>
} {
  const clock = fixedClock(T0)
  const refusals: RefusalKind[] = []
  const handle = createLocalApi({
    version: APP_VERSION,
    notes: NO_NOTES,
    token: TOKEN,
    safeEqual,
    sessionMac: hmacBase64Url,
    randomId: () => 'code-abcdefghijklmnop',
    hmac: hmacOf,
    pages: FAKE_PAGES,
    read: () => ({ config: config(), store }),
    lock: {
      inspect: () => Promise.resolve(LOCK),
      acquire: () => Promise.reject(new Error('the API never takes the lock')),
    },
    actions: recordingActions().actions,
    clock,
    refused: (kind) => refusals.push(kind),
    ...over,
  })
  const mintAnswer = (token: string): Promise<LocalApiResponse> =>
    handle(
      request({
        method: 'POST',
        target: '/api/code',
        cookie: undefined,
        authorization: `Bearer ${token}`,
      }),
    )
  return {
    handle,
    clock,
    refusals,
    mintAnswer,
    mint: async () =>
      (JSON.parse((await mintAnswer(over.token ?? TOKEN)).body) as { code: string }).code,
  }
}

describe('the finding actions', () => {
  const origin = `http://127.0.0.1:${PORT}`
  const DISMISS = '/api/findings/dismiss'
  const UNDISMISS = '/api/findings/undismiss'
  const act = (
    target: string,
    body: unknown,
    over: Partial<LocalApiRequest> = {},
  ): LocalApiRequest =>
    request({
      method: 'POST',
      target,
      origin,
      secFetchSite: 'same-origin',
      secFetchMode: 'cors',
      secFetchDest: 'empty',
      fetchMetadata: true,
      contentType: 'application/json',
      body: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      ...over,
    })
  const HEAD = 'a'.repeat(40)
  const REF = '0123abcd'
  const GOOD = {
    repository: 'acme/api',
    number: 412,
    id: 'F1',
    head: HEAD,
    ref: REF,
    reason: 'by design',
  }
  const UNDO = { repository: 'acme/api', number: 412, id: 'F1', head: HEAD, ref: REF }
  const SEEN = `head=${HEAD} ref=${REF}`

  const record = (): NewReviewRecord => ({
    jobId: 1,
    repo: 'acme/api',
    number: 412,
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    gate: 'REVISE',
    reasons: ['surviving_finding'],
    findingsText: '',
    findings: [
      {
        id: 'f1',
        severity: 'major',
        category: 'correctness',
        file: 'src/a.ts',
        line: 11,
        endLine: null,
        text: 'The loop skips the last row\nThe final page is never shown.',
        kept: true,
        lens: 'correctness',
        verdict: 'confirmed',
      },
    ],
    draftText: null,
    coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
    lenses: [],
    postedKind: 'draft',
    reviewId: null,
    model: null,
    costUsd: null,
    costPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: T0 - HOUR,
  })

  beforeEach(() => {
    enqueue(412)
    store.saveReviewRecord(record())
  })

  /** A body source that, like the real one, answers null when the text is longer than the limit the handler asks for. */
  const sized =
    (text: string): LocalApiRequest['body'] =>
    (limit = MAX_SESSION_BODY_BYTES) =>
      Promise.resolve(Buffer.byteLength(text) > limit ? null : text)

  it('takes the longest reason in multibyte text, and refuses a body one byte over the findings limit with 413', async () => {
    const r = rig()
    const longest = JSON.stringify({ ...GOOD, reason: '日'.repeat(2000) })
    assert.ok(
      Buffer.byteLength(longest) > MAX_SESSION_BODY_BYTES,
      'it would not have fitted the old limit',
    )
    assert.ok(Buffer.byteLength(longest) <= MAX_FINDING_BODY_BYTES)
    const taken = await r.handle(act(DISMISS, longest, { body: sized(longest) }))
    assert.equal(taken.status, 200)
    assert.equal(r.actionCalls.length, 1)
    // at the limit the body is read (and refused as a body that is not a finding request); a byte over is 413
    const pad = (n: number): string => JSON.stringify({ ...GOOD, pad: 'x'.repeat(n) })
    const base = Buffer.byteLength(pad(0))
    const atLimit = pad(MAX_FINDING_BODY_BYTES - base)
    assert.equal(Buffer.byteLength(atLimit), MAX_FINDING_BODY_BYTES)
    assert.equal((await r.handle(act(DISMISS, atLimit, { body: sized(atLimit) }))).status, 400)
    const over = pad(MAX_FINDING_BODY_BYTES - base + 1)
    for (const path of [DISMISS, UNDISMISS]) {
      assert.equal((await r.handle(act(path, over, { body: sized(over) }))).status, 413, path)
    }
    assert.equal(r.actionCalls.length, 1, 'nothing ran for the refused ones')
  })

  it('keeps 1 KiB for the action paths whose body is {}', async () => {
    const r = rig()
    const big = JSON.stringify({ pad: 'x'.repeat(MAX_SESSION_BODY_BYTES) })
    for (const path of [
      '/api/dismiss/acme/api/412',
      '/api/review-again/acme/api/412',
      '/api/pause',
    ]) {
      assert.equal((await r.handle(act(path, big, { body: sized(big) }))).status, 413, path)
    }
    const empty = '{}'
    assert.equal((await r.handle(act('/api/pause', empty, { body: sized(empty) }))).status, 200)
    assert.deepEqual(r.actionCalls, ['pause'])
  })

  it('runs the commands with the pull request, the id and the reason from the body, once each', async () => {
    const r = rig()
    r.setActionResult({ exit: 0, message: 'the sentence of the command' })
    const dismissed = await r.handle(act(DISMISS, GOOD))
    assert.equal(dismissed.status, 200)
    assert.deepEqual(parse(dismissed), {
      ok: true,
      result: 'done',
      message: 'the sentence of the command',
    })
    const undone = await r.handle(act(UNDISMISS, { ...UNDO, id: 'D1' }))
    assert.equal(undone.status, 200)
    assert.deepEqual(r.actionCalls, [
      `dismiss-finding acme/api#412 F1 by design ${SEEN}`,
      `undismiss-finding acme/api#412 D1 ${SEEN}`,
    ])
    assert.deepEqual(r.refusals, [])
  })

  it('passes includeSameTitle on to the command, and refuses a value that is not a boolean', async () => {
    const r = rig()
    const on = await r.handle(act(DISMISS, { ...GOOD, includeSameTitle: true }))
    assert.equal(on.status, 200)
    const off = await r.handle(act(DISMISS, { ...GOOD, includeSameTitle: false }))
    assert.equal(off.status, 200)
    assert.deepEqual(r.actionCalls, [
      `dismiss-finding acme/api#412 F1 by design ${SEEN} include-same-title`,
      `dismiss-finding acme/api#412 F1 by design ${SEEN}`,
    ])
    for (const bad of ['yes', 1, null]) {
      const refused = await r.handle(act(DISMISS, { ...GOOD, includeSameTitle: bad }))
      assert.equal(refused.status, 400, String(bad))
    }
    const undo = await r.handle(act(UNDISMISS, { ...UNDO, includeSameTitle: true }))
    assert.equal(undo.status, 400, 'an undo takes no such field')
    assert.equal(r.actionCalls.length, 2)
  })

  it('passes remember on to the command only when it is true, and refuses a value that is not a boolean', async () => {
    const r = rig()
    assert.equal((await r.handle(act(DISMISS, { ...GOOD, remember: true }))).status, 200)
    assert.equal((await r.handle(act(DISMISS, { ...GOOD, remember: false }))).status, 200)
    assert.deepEqual(r.actionCalls, [
      `dismiss-finding acme/api#412 F1 by design ${SEEN} remember`,
      `dismiss-finding acme/api#412 F1 by design ${SEEN}`,
    ])
    for (const bad of ['yes', 1, null]) {
      assert.equal(
        (await r.handle(act(DISMISS, { ...GOOD, remember: bad }))).status,
        400,
        String(bad),
      )
    }
    assert.equal(
      (await r.handle(act(UNDISMISS, { ...UNDO, remember: true }))).status,
      400,
      'an undo takes no such field',
    )
    assert.equal(r.actionCalls.length, 2)
  })

  it('finds the repository by its lower-case key, and answers a refusing command with 422', async () => {
    const r = rig()
    r.setActionResult({ exit: 1, message: 'acme/api#412 has no finding F9' })
    const answer = await r.handle(act(DISMISS, { ...GOOD, repository: 'ACME/Api', id: 'f9' }))
    assert.equal(answer.status, 422)
    assert.deepEqual(parse(answer), {
      ok: false,
      result: 'failed',
      message: 'acme/api#412 has no finding F9',
    })
    assert.deepEqual(r.actionCalls, [`dismiss-finding acme/api#412 f9 by design ${SEEN}`])
  })

  it('has the guards of every action: a session, same-origin, a JSON body, this page’s origin, POST only', async () => {
    const r = rig()
    for (const target of [DISMISS, UNDISMISS]) {
      const body = target === DISMISS ? GOOD : UNDO
      assert.equal(
        (await r.handle(act(target, body, { cookie: undefined }))).status,
        403,
        'no session',
      )
      assert.equal(
        (await r.handle(act(target, body, { secFetchSite: undefined }))).status,
        403,
        'a program',
      )
      assert.equal(
        (await r.handle(act(target, body, { secFetchSite: 'cross-site' }))).status,
        403,
        'another site',
      )
      assert.equal(
        (await r.handle(act(target, body, { secFetchSite: 'same-site' }))).status,
        403,
        'a sibling site',
      )
      assert.equal(
        (await r.handle(act(target, body, { contentType: 'text/plain' }))).status,
        403,
        'a form type',
      )
      assert.equal(
        (await r.handle(act(target, body, { contentType: undefined }))).status,
        403,
        'no type',
      )
      assert.equal(
        (await r.handle(act(target, body, { origin: 'http://evil.example' }))).status,
        403,
        'another origin',
      )
      assert.equal(
        (await r.handle(act(target, body, { host: 'evil.example' }))).status,
        403,
        'another host',
      )
      assert.equal(
        (await r.handle(act(target, body, { peer: '10.0.0.5' }))).status,
        403,
        'another peer',
      )
      for (const method of ['GET', 'PUT', 'DELETE', 'HEAD']) {
        assert.equal((await r.handle(act(target, body, { method }))).status, 405, method)
      }
    }
    assert.deepEqual(r.actionCalls, [])
    assert.ok(
      r.refusals.includes('site') && r.refusals.includes('type') && r.refusals.includes('cookie'),
    )
    assert.equal(
      (await r.handle(act(DISMISS, GOOD))).status,
      200,
      'control: the good request passes',
    )
  })

  it('takes only a repository, a number, an id, the head and ref it was chosen from and (to dismiss) a reason, each of the right kind', async () => {
    const r = rig()
    const bad: [string, unknown][] = [
      [DISMISS, { ...GOOD, reason: undefined }],
      [DISMISS, { ...GOOD, reason: 5 }],
      [DISMISS, { ...GOOD, reason: 'x'.repeat(2001) }],
      [DISMISS, { ...GOOD, id: 'banana' }],
      [DISMISS, { ...GOOD, id: 'F0' }],
      [DISMISS, { ...GOOD, id: 3 }],
      [DISMISS, { ...GOOD, repository: 'evil' }],
      [DISMISS, { ...GOOD, repository: '../x/y' }],
      [DISMISS, { ...GOOD, number: '412' }],
      [DISMISS, { ...GOOD, number: 0 }],
      [DISMISS, { ...GOOD, number: 1.5 }],
      [DISMISS, { ...GOOD, extra: 1 }],
      [DISMISS, { ...GOOD, head: undefined }],
      [DISMISS, { ...GOOD, head: 'abc' }],
      [DISMISS, { ...GOOD, ref: undefined }],
      [DISMISS, { ...GOOD, ref: 'ZZZZZZZZ' }],
      [UNDISMISS, { ...UNDO, head: undefined }],
      [UNDISMISS, { ...UNDO, ref: 3 }],
      [UNDISMISS, { ...UNDO, reason: 'x' }],
      [UNDISMISS, { repository: 'acme/api', number: 412 }],
      [DISMISS, []],
      [DISMISS, 'not json'],
      [DISMISS, 'null'],
    ]
    for (const [target, body] of bad) {
      const answer = await r.handle(act(target, body))
      assert.equal(answer.status, 400, JSON.stringify(body))
    }
    assert.deepEqual(r.actionCalls, [])
  })

  it('answers 404 for a pull request the store has never seen, and runs nothing', async () => {
    const r = rig()
    for (const [repository, number] of [
      ['acme/api', 413],
      ['acme/other', 412],
      ['nobody/api', 412],
    ] as const) {
      const answer = await r.handle(act(DISMISS, { ...GOOD, repository, number }))
      assert.equal(answer.status, 404, `${repository}#${number}`)
    }
    assert.deepEqual(r.actionCalls, [])
  })

  it('takes nothing from the query string', async () => {
    const r = rig()
    const answer = await r.handle(act(`${DISMISS}?repository=evil/x&id=F9`, GOOD))
    assert.equal(answer.status, 200)
    assert.deepEqual(r.actionCalls, [`dismiss-finding acme/api#412 F1 by design ${SEEN}`])
  })

  it('the pull request page lists the holding findings with their ids and dismissed state, with times as text and no fingerprint', async () => {
    const before = parse(await rig().handle(request({ target: '/api/pull/acme/api/412' }))) as {
      findings: {
        head: string
        holding: { id: string; severity: string; path: string; title: string; dismissed: unknown }[]
        gone: unknown[]
      }
    }
    assert.deepEqual(
      before.findings.holding.map((f) => [f.id, f.severity, f.path, f.title, f.dismissed]),
      [['F1', 'major', 'src/a.ts', 'The loop skips the last row', null]],
    )
    assert.equal(before.findings.head, 'a'.repeat(40))
    store.dismissFinding({
      repo: 'acme/api',
      number: 412,
      fingerprint: 'src/a.ts|correctness|the loop skips the last row',
      title: 'The loop skips the last row',
      reason: 'by design',
      severity: 'major',
      security: false,
      headSha: 'a'.repeat(40),
      now: T0 - 5 * MIN,
    })
    store.dismissFinding({
      repo: 'acme/api',
      number: 412,
      fingerprint: 'src/z.ts|correctness|gone',
      title: 'Gone',
      reason: 'fixed elsewhere',
      severity: 'major',
      security: false,
      headSha: 'a'.repeat(40),
      now: T0 - 4 * MIN,
    })
    const answer = await rig().handle(request({ target: '/api/pull/acme/api/412' }))
    const after = parse(answer) as {
      findings: {
        holding: { id: string; dismissed: { reason: string; at: string } | null }[]
        gone: { id: string; title: string; reason: string; at: string }[]
      }
    }
    assert.equal(after.findings.holding[0]?.dismissed?.reason, 'by design')
    assert.match(after.findings.holding[0]?.dismissed?.at ?? '', ISO)
    assert.deepEqual(
      after.findings.gone.map((g) => [g.id, g.title, g.reason]),
      [['D1', 'Gone', 'fixed elsewhere']],
    )
    assert.ok(!answer.body.includes('|correctness|'), 'no fingerprint is sent')
  })

  it('a pull request with no review record has findings null', async () => {
    enqueue(7)
    const body = parse(await rig().handle(request({ target: '/api/pull/acme/api/7' }))) as {
      findings: unknown
    }
    assert.equal(body.findings, null)
  })

  it('reads through the read-only slice: the records and the dismissals are read, nothing is written', async () => {
    const r = rig()
    await r.handle(request({ target: '/api/pull/acme/api/412' }))
    assert.ok(r.reads.includes('getLatestReviewRecord') && r.reads.includes('listDismissals'))
    assert.ok(!r.reads.some((name) => /^(dismiss|revoke|save)/.test(name)))
  })
})

describe('[notify] headline in the window’s documents', () => {
  it('a held item carries it in the inbox, its pull request and the Needs you list, and none does under needs_you', async () => {
    sent({ kind: 'needs_you', number: 7, summary: 'Left to you', reviewId: '5' })
    const headlines = async (toml: string): Promise<(string | undefined)[]> => {
      const r = rig({ toml })
      const read = async (target: string): Promise<Record<string, { headline?: string }[]>> =>
        parse(await r.handle(request({ target }))) as Record<string, { headline?: string }[]>
      return [
        (await read('/api/inbox'))['needsYou']?.[0]?.headline,
        (await read('/api/pull/acme/api/7'))['notifications']?.[0]?.headline,
        (await read('/api/lists/needs-you'))['rows']?.[0]?.headline,
      ]
    }
    const held = 'Draft ready, your own review needed'
    assert.deepEqual(await headlines(''), [held, held, held])
    assert.deepEqual(await headlines('[notify]\nheadline = "needs_you"\n'), [
      undefined,
      undefined,
      undefined,
    ])
  })
})

describe('the figures, authors and failed days of the lists', () => {
  const reviewed = (number: number): number => {
    enqueue(number)
    const claimed = store.claimNext(T0 - 4 * MIN)
    assert.ok(claimed)
    store.addEvent(
      {
        kind: 'review_started',
        repo: 'acme/api',
        number,
        headSha: claimed.headSha,
        detail: 'review started',
      },
      T0 - 4 * MIN,
    )
    store.recordUsage(
      { jobId: claimed.id, repo: 'acme/api', number, outcome: 'done' },
      [
        {
          pass: 'correctness',
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.5,
            turns: 1,
            durationMs: 1000,
            apiDurationMs: 900,
            models: [
              {
                model: 'claude-test',
                inputTokens: 1,
                outputTokens: 1,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: 0.1,
              },
            ],
          },
        },
      ],
      T0 - 2 * MIN,
    )
    store.finish(claimed.id, 'done', T0 - 2 * MIN, 1, false)
    return claimed.id
  }
  const get = async (target: string): Promise<Record<string, unknown>> => {
    const answer = await rig().handle(request({ target }))
    assert.equal(answer.status, 200, answer.body)
    return parse(answer) as Record<string, unknown>
  }
  const figures = { waitedMs: MIN, tookMs: 2 * MIN, costUsd: 0.5, costPartial: false }
  const pick = (row: Record<string, unknown> | undefined) => ({
    waitedMs: row?.['waitedMs'],
    tookMs: row?.['tookMs'],
    costUsd: row?.['costUsd'],
    costPartial: row?.['costPartial'],
  })

  beforeEach(() => {
    const id = reviewed(7)
    sent({ jobId: id, number: 7, headSha: 'b'.repeat(40), createdAt: T0 - 2 * MIN }, T0 - 2 * MIN)
  })

  it('puts them on every waiting row, of each list', async () => {
    const needs = await get('/api/lists/needs-you')
    assert.deepEqual(pick((needs['rows'] as Record<string, unknown>[])[0]), figures)
    const group = await get('/api/lists/needs-you/majors')
    assert.deepEqual(pick((group['rows'] as Record<string, unknown>[])[0]), figures)
    const people = await get('/api/lists/people')
    const authors = people['authors'] as { rows: Record<string, unknown>[] }[]
    assert.deepEqual(pick(authors[0]?.rows[0]), figures)
  })

  it('totals Needs you by author, the unknown one last', async () => {
    sent({ kind: 'needs_you', number: 99, counts: null, reviewId: null }, T0 - HOUR)
    const needs = await get('/api/lists/needs-you')
    assert.deepEqual(needs['authors'], [
      { author: 'sam', count: 1 },
      { author: null, count: 1 },
    ])
    const rows = needs['rows'] as Record<string, unknown>[]
    assert.deepEqual(pick(rows.find((r) => r['number'] === 99)), {
      waitedMs: null,
      tookMs: null,
      costUsd: null,
      costPartial: false,
    })
  })

  it('says that an approval is gone once the pull request was closed without merging', async () => {
    const id = reviewed(8)
    const headSha = store.listPullJobs('acme/api', 8, 1)[0]?.headSha ?? ''
    store.saveReviewRecord({
      jobId: id,
      repo: 'acme/api',
      number: 8,
      headSha,
      baseSha: 'b'.repeat(40),
      gate: 'PASS',
      reasons: [],
      findingsText: '',
      findings: [],
      draftText: null,
      coverage: { readInFull: ['src/uploader.ts'], diffOnly: [], deleted: [], binary: [] },
      lenses: [{ lens: 'correctness', ran: true, findings: 0, why: null }],
      postedKind: 'approval',
      reviewId: 7,
      model: null,
      costUsd: 0.5,
      costPartial: false,
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      createdAt: T0 - 2 * MIN,
    })
    const story = async () =>
      (await get('/api/pull/acme/api/8'))['story'] as { takenBack: string | null }
    assert.equal((await story()).takenBack, null)
    // what the head-move pass does with a closed pull request: the approval ends and its outcome is forgotten
    store.markApprovalSettled(id, T0 - MIN)
    store.addEvent(
      {
        kind: 'head_move',
        repo: 'acme/api',
        number: 8,
        headSha: null,
        detail: WITHDRAWN_LINES.closed_approval_proven,
      },
      T0 - MIN,
    )
    store.forgetOutcomes('acme/api', 8, T0 - MIN)
    assert.equal(
      (await story()).takenBack,
      'The pull request was closed without merging: PRowlet dismissed its approval.',
    )
  })

  it('puts them on a finished row and on each job of the pull request', async () => {
    const id = reviewed(8)
    sent(
      {
        kind: 'posted',
        jobId: id,
        number: 8,
        headSha: 'b'.repeat(40),
        createdAt: T0 - 2 * MIN,
      },
      T0 - 2 * MIN,
    )
    const changes = await get('/api/lists/changes')
    assert.deepEqual(pick((changes['rows'] as Record<string, unknown>[])[0]), figures)
    const pull = await get('/api/pull/acme/api/8')
    assert.deepEqual(pick((pull['jobs'] as Record<string, unknown>[])[0]), figures)
  })

  it('says what each listed attempt took', async () => {
    const usage = await get('/api/usage')
    const attempts = usage['attempts'] as Record<string, unknown>[]
    assert.equal(attempts[0]?.['tookMs'], 2 * MIN)
    assert.equal('jobId' in (attempts[0] as object), false)
  })
})
