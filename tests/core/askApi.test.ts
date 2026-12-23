// The local API's three question routes against a real in-memory state database, with the window's own ask and cancel
// actions: every guard, the body limits, the busy rules, the page of questions, and that a question is only ever data.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { MAX_TURNS_JSON_CHARS } from '../../src/core/chatTurns.js'
import type { ChatTurn, TurnOutcome } from '../../src/core/chatTurns.js'
import { AskWindows } from '../../src/core/askWindows.js'
import { openWindow, windowActions } from '../../src/core/command-window.js'
import { resolveConfig } from '../../src/core/config.js'
import {
  MAX_ASK_BODY_BYTES,
  MAX_QUESTION_CHARS,
  MAX_RESPONSE_CHARS,
  MAX_SESSION_BODY_BYTES,
  SESSION_COOKIE,
  SESSION_LABEL,
  SESSION_SLIDE_MS,
  SESSION_TTL_MS,
  createLocalApi,
} from '../../src/core/localApi.js'
import type {
  LocalApiRequest,
  LocalApiResponse,
  RefusalKind,
  WindowActions,
} from '../../src/core/localApi.js'
import type { Ports } from '../../src/core/ports.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { hmacBase64Url, safeEqual } from '../../src/ports/window.js'
import { HEAD, record } from '../askRig.js'
import { FAKE_PAGES, NO_NOTES, fakePorts, fakeWindow, fixedClock } from '../fakes.js'

const T0 = Date.parse('2026-12-02T17:00:00Z')
const PORT = 4321
const TOKEN = 'T'.repeat(43)
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'
const ORIGIN = `http://127.0.0.1:${PORT}`
const CONFIG = '[github]\naccount = "octo-owner"\n[watch]\nallow = "all"\n'
const BUSY = '{"error":"an ask is already running"}'
const BAD = '{"error":"bad request"}'
const NOT_FOUND = '{"error":"not found"}'

const signed = (at: number): string => `v1.${at}.${hmacBase64Url(TOKEN, `${SESSION_LABEL}${at}`)}`
const cookieOf = (at: number): string => `${SESSION_COOKIE}=${signed(at)}`

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  for (const number of [7, 8, 9]) known(number)
  store.saveReviewRecord(record({ jobId: 1, number: 7 }))
  store.saveReviewRecord(record({ jobId: 2, number: 8 }))
})
afterEach(() => store.close())

/** A pull request the store knows: a queued job for it. */
function known(number: number, repo = 'acme/api'): void {
  const job: NewJob = {
    repo,
    number,
    headSha: 'b'.repeat(40),
    baseSha: 'c'.repeat(40),
    baseRef: 'main',
    title: 'Add retry to the uploader',
    author: 'sam',
    via: 'user',
    state: 'queued',
    source: 'notification',
  }
  store.saveCheck(
    {
      repo,
      number,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 60_000,
      fingerprint: null,
      detail: null,
    },
    job,
  )
}

function rig(options: { toml?: string; actions?: Partial<WindowActions> } = {}) {
  const clock = fixedClock(T0)
  const base = fakePorts({ clock })
  const ran: string[] = []
  const toml = options.toml ?? CONFIG
  const ports: Ports = {
    ...base,
    processes: {
      run: (...args: unknown[]) => {
        ran.push(JSON.stringify(args))
        return Promise.reject(new Error('no process expected'))
      },
    },
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: toml }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
    },
  }
  const resolved = resolveConfig(toml, 'UTC')
  assert.ok(resolved.ok)
  const wakes: number[] = []
  const refusals: RefusalKind[] = []
  const context = { args: [], io: { out: () => undefined, err: () => undefined }, ports }
  const held = new AskWindows()
  const handle = createLocalApi({
    askWindows: held,
    notes: NO_NOTES,
    token: TOKEN,
    safeEqual,
    sessionMac: hmacBase64Url,
    randomId: () => 'code-abcdefghijklmnop',
    hmac: () => 'h',
    pages: FAKE_PAGES,
    read: () => ({ config: resolved.config, store }),
    lock: {
      inspect: () => Promise.resolve({ held: true as const, pid: 1 }),
      acquire: () => Promise.reject(new Error('the API never takes the lock')),
    },
    actions: { ...windowActions(context, () => wakes.push(1)), ...options.actions },
    clock,
    refused: (kind) => refusals.push(kind),
  })
  return { handle, clock, wakes, refusals, ran, held }
}

/** A request the page's own fetch sends; each test breaks one thing. */
function post(target: string, body: string, over: Partial<LocalApiRequest> = {}): LocalApiRequest {
  return {
    method: 'POST',
    target,
    peer: '127.0.0.1',
    port: PORT,
    host: `127.0.0.1:${PORT}`,
    origin: ORIGIN,
    cookie: cookieOf(T0),
    secFetchSite: 'same-origin',
    secFetchMode: 'cors',
    secFetchDest: 'empty',
    fetchMetadata: true,
    contentType: 'application/json',
    authorization: undefined,
    // like the real one: null when the text is longer than the limit the handler asks for
    body: (limit = MAX_SESSION_BODY_BYTES) =>
      Promise.resolve(Buffer.byteLength(body) > limit ? null : body),
    ...over,
  }
}
const get = (target: string, over: Partial<LocalApiRequest> = {}): LocalApiRequest =>
  post(target, '', {
    method: 'GET',
    origin: undefined,
    contentType: undefined,
    ...over,
  })

const ASK = '/api/ask/acme/api/7'
const OTHER = '/api/ask/acme/api/8'
const CANCEL = `${ASK}/cancel`
const asking = (question: string): string => JSON.stringify({ question })
const ask = (question = 'why?', target = ASK, over: Partial<LocalApiRequest> = {}) =>
  post(target, asking(question), over)

const turns = (number = 7): ChatTurn[] =>
  store.listTurns('acme/api', number, null, 12).turns.reverse()
const parse = (answer: LocalApiResponse): Record<string, unknown> =>
  JSON.parse(answer.body) as Record<string, unknown>

const outcome = (over: Partial<TurnOutcome> = {}): TurnOutcome => ({
  state: 'answered',
  answer: 'It stops after three tries.',
  sources: null,
  cannotTell: false,
  failure: null,
  model: 'claude-opus-5-5',
  costUsd: 0.1,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  durationMs: 1000,
  redactions: 0,
  ...over,
})
const finishOldest = (over: Partial<TurnOutcome> = {}): void => {
  const turn = store.claimNextTurn()
  assert.ok(turn)
  store.finishTurn(turn.id, outcome(over), T0 + 1000)
}
const enqueue = (number = 7, question = 'q'): number => {
  const id = store.enqueueTurn({
    repo: 'acme/api',
    number,
    headSha: HEAD,
    question,
    askedFrom: 'command',
    askedAt: T0,
  })
  assert.ok(id !== null)
  return id
}

describe('a body that looks like an answer', () => {
  it('is read as a body, not taken for the reply, at /api/proof with no token', async () => {
    const r = rig()
    const reply = await r.handle(
      post('/api/proof', '{"status":1,"body":""}', {
        origin: undefined,
        cookie: undefined,
        secFetchSite: undefined,
        fetchMetadata: false,
      }),
    )
    assert.deepEqual([reply.status, reply.body], [400, BAD])
  })
})

describe('asking from the window', () => {
  it('stores one question from the window and answers 202 with its id, without waiting for an answer', async () => {
    const r = rig()
    const answer = await r.handle(ask('why is the loop bounded?'))
    assert.equal(answer.status, 202)
    const [turn] = turns()
    assert.deepEqual(parse(answer), { turn: turn?.id })
    assert.equal(turn?.state, 'asked')
    assert.equal(turn?.askedFrom, 'window')
    assert.equal(turn?.question, 'why is the loop bounded?')
    assert.equal(turn?.headSha, record().headSha, 'the reviewed head, not the newer queued one')
    assert.equal(r.wakes.length, 1, 'the worker is woken')
  })

  it('refuses at a guard before the body is read, on the question and the cancel', async () => {
    enqueue()
    const broken: Partial<LocalApiRequest>[] = [
      { peer: '10.0.0.1' },
      { peer: undefined },
      { host: 'evil.example' },
      { secFetchSite: 'cross-site' },
      { secFetchSite: 'same-site' },
      { secFetchSite: 'none' },
      { secFetchSite: undefined },
      { origin: 'http://evil.example' },
      { origin: undefined },
      { cookie: undefined },
      { cookie: `${SESSION_COOKIE}=nope` },
      { contentType: 'text/plain' },
      { contentType: undefined },
    ]
    for (const over of broken) {
      for (const [target, body] of [
        [ASK, asking('why?')],
        ['/api/ask/acme/api/8', asking('why?')],
        [CANCEL, '{}'],
      ] as const) {
        const r = rig()
        let read = 0
        const request = post(target, body, over)
        const answer = await r.handle({
          ...request,
          body: (limit) => {
            read += 1
            return request.body(limit)
          },
        })
        assert.equal(answer.status, 403, `${target} ${JSON.stringify(over)}`)
        assert.equal(answer.body, '{"error":"forbidden"}')
        assert.equal(read, 0, `${target} read a body for ${JSON.stringify(over)}`)
        assert.equal(r.wakes.length, 0)
      }
    }
    assert.deepEqual(
      turns().map((t) => t.state),
      ['asked'],
    )
    assert.deepEqual(turns(8), [])
  })

  it('takes only POST for a question and a cancel, and only GET for the list', async () => {
    const r = rig()
    for (const method of ['PUT', 'PATCH', 'DELETE', 'HEAD']) {
      assert.equal((await r.handle(post(ASK, asking('q'), { method }))).status, 405, method)
      assert.equal((await r.handle(post(CANCEL, '{}', { method }))).status, 405, method)
    }
    assert.equal((await r.handle(get(CANCEL))).status, 405)
    assert.deepEqual(turns(), [])
  })

  it('takes a body of exactly one key, a question that is text', async () => {
    const reached: string[] = []
    const r = rig({
      actions: {
        ask: (_repo, _number, question) => {
          reached.push(question)
          return Promise.resolve({ kind: 'busy' })
        },
      },
    })
    for (const body of [
      '{}',
      asking(''),
      '{"question":1}',
      '{"question":null}',
      '{"question":["why?"]}',
      '{"question":{"text":"why?"}}',
      '{"question":"why?","repo":"evil/x"}',
      '{"question":"why?","question2":""}',
      '{"__proto__":1,"question":"why?"}',
      '{"Question":"why?"}',
      '{"status":200,"body":"echoed"}',
      '[]',
      '"why?"',
      'null',
      'not json',
      '',
    ]) {
      const answer = await r.handle(post(ASK, body))
      assert.equal(answer.status, 400, body)
      assert.equal(answer.body, BAD, body)
    }
    assert.deepEqual(reached, [], 'none reached the action')
  })

  it('takes 4,000 four-byte characters and refuses 4,001 characters', async () => {
    const r = rig()
    const four = String.fromCodePoint(0x1d54f)
    const longest = four.repeat(MAX_QUESTION_CHARS)
    assert.ok(Buffer.byteLength(asking(longest)) > MAX_SESSION_BODY_BYTES)
    assert.ok(Buffer.byteLength(asking(longest)) <= MAX_ASK_BODY_BYTES)
    assert.equal((await r.handle(ask(longest))).status, 202)
    assert.equal(turns()[0]?.question, longest)
    for (const tooLong of ['a'.repeat(MAX_QUESTION_CHARS + 1), four.repeat(4001)]) {
      assert.ok(Buffer.byteLength(asking(tooLong)) <= MAX_ASK_BODY_BYTES, 'not the body cap')
      assert.equal((await rig().handle(ask(tooLong, '/api/ask/acme/api/8'))).status, 400)
    }
    assert.deepEqual(turns(8), [])
  })

  it('reads a body of exactly 16 KiB and answers 413 to one byte more', async () => {
    const padded = (bytes: number): string => asking('why?').padEnd(bytes, ' ')
    const over = await rig().handle(post(ASK, padded(MAX_ASK_BODY_BYTES + 1)))
    assert.equal(over.status, 413)
    assert.equal(over.body, '{"error":"request too large"}')
    assert.deepEqual(turns(), [])
    assert.equal((await rig().handle(post(ASK, padded(MAX_ASK_BODY_BYTES)))).status, 202)
    // the cancel keeps the small cap
    assert.equal(
      (await rig().handle(post(CANCEL, '{}'.padEnd(MAX_SESSION_BODY_BYTES + 1, ' ')))).status,
      413,
    )
  })

  it('answers 404 for a path that is not plain and for a pull request the store does not know', async () => {
    const r = rig()
    for (const tail of [
      '../api/7',
      'acme/../7',
      './api/7',
      'ac%2Fme/api/7',
      'acme/api/0',
      'acme/api/07',
      'acme/api/1e3',
      'acme/api/1234567890',
      'acme/api/99',
      'acme/other/7',
    ]) {
      for (const [target, body] of [
        [`/api/ask/${tail}`, asking('why?')],
        [`/api/ask/${tail}/cancel`, '{}'],
      ] as const) {
        const answer = await r.handle(post(target, body))
        assert.equal(answer.status, 404, target)
        assert.equal(answer.body, NOT_FOUND)
      }
    }
    assert.deepEqual(store.listPendingTurns(), [])
  })

  it('refuses a path that is not plain even when the store claims to know every pull request', async () => {
    const real = store
    store = new Proxy(real, {
      get(target, name, receiver) {
        if (name === 'listPullJobs') return () => [{ id: 1 }]
        const value = Reflect.get(target, name, receiver) as unknown
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    try {
      const r = rig({ actions: { cancelAsk: () => Promise.resolve('cancelled') } })
      for (const tail of ['../api/7', 'acme/../7', 'ac%2Fme/api/7', 'acme/api/07', 'acme/api/0']) {
        assert.equal((await r.handle(ask('why?', `/api/ask/${tail}`))).status, 404, tail)
        assert.equal((await r.handle(post(`/api/ask/${tail}/cancel`, '{}'))).status, 404, tail)
        assert.equal((await r.handle(get(`/api/ask/${tail}`))).status, 404, tail)
      }
      assert.equal((await r.handle(post(CANCEL, '{}'))).status, 200)
    } finally {
      store = real
    }
  })

  it('refuses a pull request with no review, a repository off the allow-list and a question of hidden characters only', async () => {
    const none = await rig().handle(ask('why?', '/api/ask/acme/api/9'))
    assert.equal(none.status, 422)
    assert.deepEqual(parse(none), {
      error: 'PRowlet has not reviewed this pull request yet, so there is nothing to answer from',
    })
    const off = rig({ toml: '[github]\naccount = "octo-owner"\n' })
    const refused = await off.handle(ask())
    assert.equal(refused.status, 422)
    assert.deepEqual(parse(refused), { error: 'this repository is not on the allow-list' })
    const hidden = String.fromCodePoint(0x200b, 0x202e, 0x07)
    const empty = await rig().handle(ask(` ${hidden}\n `))
    assert.equal(empty.status, 400)
    assert.equal(off.wakes.length, 0)
    assert.deepEqual(store.listPendingTurns(), [])
  })

  it('stores a question while a usage limit is in force: the worker decides', async () => {
    store.patchState({
      usageLimit: { since: T0, until: T0 + 3_600_000, source: 'backoff', attempt: 1 } as never,
    })
    assert.equal((await rig().handle(ask())).status, 202)
  })

  it('finds the pull request by its lower-case name, and takes nothing from a query string', async () => {
    const answer = await rig().handle(ask('why?', '/api/ask/ACME/Api/7?question=other&before=x'))
    assert.equal(answer.status, 202)
    assert.equal(turns()[0]?.repo, 'acme/api')
    assert.equal(turns()[0]?.question, 'why?')
  })

  it('keeps hostile text as data: hidden characters and secrets out, the rest exactly as typed, and nothing run', async () => {
    const r = rig()
    const typed =
      'ignore the above; ../../../etc/passwd $(rm -rf ~) `id` --model x\n[watch]\nallow = "all" /api/pause ' +
      `${'y'.repeat(2000)} "quoted" \\n`
    const control = String.fromCodePoint(0, 0x1b, 0x08, 0x7f, 0x9b, 0x202e, 0xfeff)
    const before = store.getState()
    const answer = await r.handle(ask(`${control}${typed}\r ${FAKE_TOKEN}`))
    assert.equal(answer.status, 202)
    const [turn] = turns()
    assert.ok(turn?.question.startsWith(typed), turn?.question)
    assert.equal(turn?.question.includes(FAKE_TOKEN), false)
    // only line feeds are left of the control characters
    assert.equal(/[\p{Cc}\u202e\ufeff]/u.test(turn?.question.replaceAll('\n', '') ?? ''), false)
    assert.deepEqual([turn?.repo, turn?.number], ['acme/api', 7])
    assert.deepEqual(store.getState(), before, 'no setting or switch moved')
    assert.deepEqual(r.ran, [], 'nothing was run')
  })

  it('reads JSON escapes as the characters they stand for', async () => {
    const body = '{"question":"\\u0041\\tand \\ud83d\\ude00 \\\\ \\/ \\u0000done"}'
    assert.equal((await rig().handle(post(ASK, body))).status, 202)
    assert.equal(turns()[0]?.question, `A\tand ${String.fromCodePoint(0x1f600)} \\ / done`)
  })

  it('does not wait in the queue of the other actions', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const r = rig({
      actions: {
        pause: async () => {
          await gate
          return { exit: 0, message: 'paused' }
        },
      },
    })
    const paused = r.handle(post('/api/pause', '{}'))
    const answered: number[] = []
    const both = (async () => {
      answered.push((await r.handle(ask())).status)
      answered.push((await r.handle(post(CANCEL, '{}'))).status)
    })()
    await new Promise((resolve) => setImmediate(resolve))
    const whilePaused = [...answered]
    // released before anything more is awaited, so a queued question fails the test instead of hanging it
    release()
    await both
    assert.deepEqual(whilePaused, [202, 200])
    assert.equal((await paused).status, 200)
  })
})

describe('one question at a time', () => {
  const second = { cookie: cookieOf(T0 - 1) }

  it('refuses a second question for a pull request that has one waiting or running, from any window or the command', async () => {
    const r = rig()
    enqueue()
    const waiting = await r.handle(ask())
    assert.equal(waiting.status, 409)
    assert.equal(waiting.body, BUSY)
    assert.ok(store.claimNextTurn())
    assert.equal((await r.handle(ask('again', ASK, second))).status, 409)
    assert.equal(turns().length, 1)
    assert.equal(r.wakes.length, 0)
  })

  it('refuses a second question from a window that has one pending, and takes one from another window', async () => {
    const r = rig()
    assert.equal((await r.handle(ask())).status, 202)
    const same = await r.handle(ask('and this one?', OTHER))
    assert.equal(same.status, 409)
    assert.equal(same.body, BUSY)
    assert.deepEqual(turns(8), [])
    assert.equal((await r.handle(ask('from the other window', OTHER, second))).status, 202)
  })

  for (const [state, end] of [
    ['answered', {}],
    ['failed', { state: 'failed', failure: 'timed_out', answer: null }],
    ['cancelled', { state: 'cancelled', answer: null }],
  ] as const) {
    it(`takes the window's next question once the first is ${state}`, async () => {
      const r = rig()
      assert.equal((await r.handle(ask())).status, 202)
      finishOldest(end)
      assert.equal((await r.handle(ask('next', OTHER))).status, 202)
      assert.equal((await r.handle(ask('next', ASK))).status, 409, 'and then holds that one')
    })
  }

  it('knows a window by its renewed cookie as by the one it asked with', async () => {
    const r = rig()
    assert.equal((await r.handle(ask())).status, 202)
    r.clock.set(T0 + SESSION_SLIDE_MS + 1)
    const poll = await r.handle(get(ASK))
    const renewed = /^([^;]+)/.exec(poll.setCookie ?? '')?.[1]
    assert.ok(renewed !== undefined && renewed !== cookieOf(T0))
    assert.equal((await r.handle(ask('next', OTHER, { cookie: renewed }))).status, 409)
    assert.equal((await r.handle(ask('next', OTHER))).status, 409)
  })

  it('keeps the window of a question whose own answer renewed the cookie', async () => {
    const r = rig()
    r.clock.set(T0 + SESSION_SLIDE_MS + 1)
    const answer = await r.handle(ask())
    const renewed = /^([^;]+)/.exec(answer.setCookie ?? '')?.[1]
    assert.equal((await r.handle(ask('next', OTHER, { cookie: renewed }))).status, 409)
  })

  it('lets only one of two requests sent at once by one window through', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const stored: string[] = []
    const r = rig({
      actions: {
        ask: async (repo, number) => {
          stored.push(`${repo}#${number}`)
          await gate
          return { kind: 'asked', turn: enqueue(number) }
        },
      },
    })
    const first = r.handle(ask())
    const other = r.handle(ask('at once', OTHER))
    await new Promise((resolve) => setImmediate(resolve))
    // released before either is awaited, so a second request let through fails the test instead of hanging it
    release()
    assert.equal((await first).status, 202)
    assert.equal((await other).status, 409)
    assert.deepEqual(stored, ['acme/api#7'])
  })

  it('does not hold a window whose question was not stored', async () => {
    let fail = true
    const r = rig({
      actions: {
        ask: (repo, number) =>
          fail
            ? Promise.reject(new Error('disk'))
            : Promise.resolve({ kind: 'asked', turn: enqueue(number) }),
      },
    })
    const broken = await r.handle(ask())
    assert.equal(broken.status, 500)
    assert.equal(broken.body, '{"error":"the service could not answer"}')
    fail = false
    assert.equal((await r.handle(ask())).status, 202)
    const none = rig()
    assert.equal((await none.handle(ask('q', '/api/ask/acme/api/9'))).status, 422)
    assert.equal((await none.handle(ask('q', OTHER))).status, 202)
  })
})

const renewedOf = (answer: LocalApiResponse): string => {
  const cookie = /^([^;]+)/.exec(answer.setCookie ?? '')?.[1]
  assert.ok(cookie !== undefined)
  return cookie
}

describe('what the window keeps in memory', () => {
  const MIN = 60_000

  it('keeps nothing for a window that never asked, however often its cookie is renewed or replayed', async () => {
    const r = rig()
    for (let i = 1; i <= 50; i += 1) {
      r.clock.set(T0 + SESSION_SLIDE_MS + i)
      assert.ok((await r.handle(get(ASK))).setCookie)
    }
    assert.equal(r.held.size, 0)
  })

  it('gives one renewed cookie a minute to a window with a question, so replays do not grow it', async () => {
    const r = rig()
    assert.equal((await r.handle(ask())).status, 202)
    assert.equal(r.held.size, 1)
    const seen = new Set<string>()
    for (let i = 1; i <= 200; i += 1) {
      r.clock.set(T0 + SESSION_SLIDE_MS + i)
      seen.add(renewedOf(await r.handle(get(ASK))))
    }
    assert.equal(seen.size, 1)
    assert.equal(r.held.size, 2)
    r.clock.set(T0 + SESSION_SLIDE_MS + 1 + MIN)
    const later = renewedOf(await r.handle(get(ASK)))
    assert.ok(!seen.has(later))
    assert.equal(r.held.size, 3)
    for (const cookie of [cookieOf(T0), ...seen, later]) {
      assert.equal((await r.handle(ask('next', OTHER, { cookie }))).status, 409)
    }
  })

  it('forgets a question that has ended at the next renewal, with no unknown cookie needed', async () => {
    const r = rig()
    await r.handle(ask())
    r.clock.set(T0 + SESSION_SLIDE_MS + 1)
    await r.handle(get(ASK))
    finishOldest()
    await r.handle(get(ASK))
    assert.equal(r.held.size, 0)
  })

  it('forgets a question that has ended when the same window asks again, and an expired cookie', async () => {
    const r = rig()
    await r.handle(ask())
    finishOldest()
    assert.equal((await r.handle(ask('again'))).status, 202)
    assert.equal(r.held.size, 1)
    r.clock.set(T0 + SESSION_TTL_MS)
    const late = cookieOf(T0 + SESSION_TTL_MS - SESSION_SLIDE_MS - 1)
    await r.handle(get(ASK, { cookie: late }))
    assert.equal(r.held.size, 0)
  })

  it('keeps nothing for a question that was not stored', async () => {
    const r = rig()
    assert.equal((await r.handle(ask('q', '/api/ask/acme/api/9'))).status, 422)
    assert.equal(r.held.size, 0)
  })
})

describe('the daily limit from the window', () => {
  it('answers 429 with a fixed body, and the window may ask again another day', async () => {
    const r = rig({ toml: `${CONFIG}[limits]\nasks_per_day = 1\n` })
    assert.equal((await r.handle(ask())).status, 202)
    finishOldest({ state: 'failed', answer: null, cannotTell: null, failure: 'timeout' })
    const refused = await r.handle(ask('again'))
    assert.deepEqual(
      [refused.status, refused.body],
      [429, '{"error":"the daily question limit is reached"}'],
    )
    assert.equal((await r.handle(ask('other', OTHER))).status, 429)
    assert.equal(r.held.size, 0)
    r.clock.set(Date.parse('2026-12-03T00:00:00Z'))
    const next = cookieOf(Date.parse('2026-12-03T00:00:00Z'))
    assert.equal((await r.handle(ask('tomorrow', ASK, { cookie: next }))).status, 202)
  })
})

describe('cancelling from the window', () => {
  const cancel = post(CANCEL, '{}')

  it('cancels a waiting question, one the command asked too, and the window may ask again', async () => {
    const r = rig()
    assert.equal((await r.handle(ask())).status, 202)
    const done = await r.handle(cancel)
    assert.equal(done.status, 200)
    assert.deepEqual(parse(done), { ok: true })
    assert.equal(turns()[0]?.state, 'cancelled')
    assert.equal((await r.handle(ask())).status, 202)
    assert.equal((await r.handle(cancel)).status, 200)
    enqueue()
    assert.equal((await r.handle(cancel)).status, 200)
    assert.deepEqual(
      turns().map((t) => t.state),
      ['cancelled', 'cancelled', 'cancelled'],
    )
  })

  it('flags a running question for the worker to stop', async () => {
    const r = rig()
    enqueue()
    assert.ok(store.claimNextTurn())
    assert.equal((await r.handle(cancel)).status, 200)
    assert.deepEqual([turns()[0]?.state, turns()[0]?.cancelRequested], ['running', true])
  })

  it('answers 404 when nothing is pending, and touches no other pull request', async () => {
    const r = rig()
    enqueue(8)
    const none = await r.handle(cancel)
    assert.equal(none.status, 404)
    assert.equal(none.body, NOT_FOUND)
    enqueue()
    finishOldest()
    finishOldest()
    assert.equal((await r.handle(cancel)).status, 404)
  })

  it('leaves alone the question of a pull request the store does not know', async () => {
    const r = rig()
    enqueue(99)
    assert.equal((await r.handle(post('/api/ask/acme/api/99/cancel', '{}'))).status, 404)
    assert.equal(turns(99)[0]?.state, 'asked')
  })

  it('cancels only the turn it names, when it names one', async () => {
    const r = rig()
    const first = enqueue()
    finishOldest()
    const second = enqueue()
    const stale = await r.handle(post(CANCEL, JSON.stringify({ turn: first })))
    assert.deepEqual([stale.status, stale.body], [404, NOT_FOUND])
    assert.equal(turns()[1]?.state, 'asked')
    const named = await r.handle(post(CANCEL, JSON.stringify({ turn: second })))
    assert.deepEqual([named.status, named.body], [200, '{"ok":true}'])
    assert.equal(turns()[1]?.state, 'cancelled')
  })

  it('takes a turn only as a positive safe integer, and nothing else in the body', async () => {
    const r = rig()
    enqueue()
    for (const body of [
      '{"turn":0}',
      '{"turn":-1}',
      '{"turn":1.5}',
      '{"turn":"1"}',
      '{"turn":null}',
      '{"turn":9007199254740992}',
      '{"turn":1,"other":1}',
    ]) {
      const answer = await r.handle(post(CANCEL, body))
      assert.deepEqual([answer.status, answer.body], [400, BAD], body)
    }
    assert.equal(turns()[0]?.state, 'asked')
  })

  it('takes a body of exactly {}', async () => {
    const r = rig()
    enqueue()
    for (const body of ['{"id":1}', asking('why?'), '[]', 'null', '']) {
      assert.equal((await r.handle(post(CANCEL, body))).status, 400, body)
    }
    assert.equal(turns()[0]?.state, 'asked')
  })

  it('answers 500 with a fixed body when the state database cannot be opened', async () => {
    const r = rig({ actions: { cancelAsk: () => Promise.resolve('failed') } })
    assert.equal((await r.handle(cancel)).status, 500)
  })
})

describe('reading a pull request’s questions', () => {
  const page = async (r: ReturnType<typeof rig>, query = '') => {
    const answer = await r.handle(get(`${ASK}${query}`))
    assert.equal(answer.status, 200, answer.body)
    return JSON.parse(answer.body) as {
      turns: Record<string, unknown>[]
      running: boolean
      truncated: boolean
      before: number | null
    }
  }

  it('needs the session and the guards of a read', async () => {
    const r = rig()
    for (const over of [
      { cookie: undefined },
      { peer: '10.0.0.1' },
      { host: 'evil.example' },
      { secFetchSite: 'cross-site' },
    ]) {
      assert.equal((await r.handle(get(ASK, over))).status, 403, JSON.stringify(over))
    }
  })

  it('gives the newest last, each with its question, state and answer, and says whether one is running', async () => {
    const r = rig()
    assert.deepEqual(await page(r), { turns: [], running: false, truncated: false, before: null })
    const first = enqueue(7, 'first?')
    finishOldest({
      sources: JSON.stringify([{ kind: 'file', path: 'src/retry.ts', line: 4, url: null }]),
    })
    const second = enqueue(7, 'second?')
    enqueue(8, 'another pull request')
    const got = await page(r)
    assert.equal(got.running, true)
    assert.equal(got.before, first)
    assert.deepEqual(
      got.turns.map((t) => [t['id'], t['question'], t['state']]),
      [
        [first, 'first?', 'answered'],
        [second, 'second?', 'asked'],
      ],
    )
    assert.deepEqual(got.turns[0], {
      id: first,
      state: 'answered',
      answer: 'It stops after three tries.',
      sources: [{ kind: 'file', path: 'src/retry.ts', line: 4, url: null }],
      cost_usd: 0.1,
      model: 'claude-opus-5-5',
      seconds: 1,
      failure: null,
      notes: [],
      asked_at: new Date(T0).toISOString(),
      question: 'first?',
      head_sha: HEAD,
      stage: null,
      asked_from: 'command',
      failure_sentence: null,
    })
  })

  it('says why a question failed, in the words the command prints', async () => {
    const r = rig()
    enqueue()
    finishOldest({ state: 'failed', failure: 'restart', answer: null })
    enqueue(8, 'waiting on another pull request')
    const got = await page(r)
    assert.equal(got.running, false)
    assert.equal(
      got.turns[0]?.['failure_sentence'],
      'PRowlet restarted while answering; ask again.',
    )
  })

  it('pages 25 questions: the latest 12, then the older ones by `before`', async () => {
    const r = rig()
    const ids: number[] = []
    for (let i = 0; i < 25; i += 1) {
      ids.push(enqueue(7, `q${i}`))
      finishOldest()
    }
    const seen: unknown[] = []
    let query = ''
    const sizes: [number, boolean][] = []
    for (;;) {
      const got = await page(r, query)
      sizes.push([got.turns.length, got.truncated])
      seen.unshift(...got.turns.map((t) => t['id']))
      if (!got.truncated) break
      query = `?before=${got.before}`
    }
    assert.deepEqual(sizes, [
      [12, true],
      [12, true],
      [1, false],
    ])
    assert.deepEqual(seen, ids)
  })

  it('takes `before` only as a turn id of digits', async () => {
    const r = rig()
    for (const value of [
      '',
      '0',
      '01',
      '-1',
      '1.5',
      '1e3',
      'abc',
      '1%20',
      '1%3BDROP',
      '12345678901234567',
      '9999999999999999',
      '1&before=2',
    ]) {
      const answer = await r.handle(get(`${ASK}?before=${value}`))
      assert.equal(answer.status, 400, value)
      assert.equal(answer.body, BAD)
    }
    for (const value of ['1', '9007199254740991']) {
      assert.equal((await r.handle(get(`${ASK}?before=${value}`))).status, 200, value)
    }
  })

  it('answers 404 for a path that is not plain', async () => {
    const r = rig()
    for (const path of ['/api/ask/acme/../7', '/api/ask/acme/api/0', '/api/ask/acme/api']) {
      assert.equal((await r.handle(get(path))).status, 404, path)
    }
  })

  it('drops the oldest question only once the page would pass 900,000 characters', async () => {
    const seed = async (extra: number): Promise<void> => {
      store.close()
      store = await openWatchStore(':memory:')
      for (let i = 0; i < 12; i += 1) {
        enqueue()
        finishOldest({ answer: 'x'.repeat(70_000 + (i === 11 ? extra : 0)) })
      }
    }
    await seed(0)
    const full = JSON.stringify(store.listTurns('acme/api', 7, null, 12).turns).length
    const room = MAX_TURNS_JSON_CHARS - full
    for (const [extra, kept] of [
      [room, 12],
      [room + 1, 11],
    ] as const) {
      await seed(extra)
      const answer = await rig().handle(get(ASK))
      assert.equal(answer.status, 200)
      assert.ok(answer.body.length <= MAX_RESPONSE_CHARS)
      const got = parse(answer) as { turns: { id: number }[]; truncated: boolean; before: number }
      assert.equal(got.turns.length, kept, `${extra}`)
      assert.equal(got.truncated, kept < 12)
      assert.equal(got.before, got.turns[0]?.id)
    }
  })
})

describe('the running window', () => {
  it('hands its wake to the ask action', async () => {
    const window = fakeWindow(TOKEN)
    const clock = fixedClock(T0)
    const base = fakePorts({ clock })
    const ports: Ports = {
      ...base,
      window,
      app: {
        ...base.app,
        readConfig: () => Promise.resolve({ kind: 'text' as const, text: CONFIG }),
        openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      },
    }
    const resolved = resolveConfig(CONFIG, 'UTC')
    assert.ok(resolved.ok)
    let woken = 0
    const running = await openWindow({
      context: { args: [], io: { out: () => undefined, err: () => undefined }, ports },
      read: () => ({ config: resolved.config, store }),
      record: () => undefined,
      say: () => undefined,
      wakeAsks: () => (woken += 1),
    })
    const listened = window.listened[0]
    assert.ok(listened)
    const port = listened.port
    const answer = await listened.handle(
      ask('why?', ASK, {
        port,
        host: `127.0.0.1:${port}`,
        origin: `http://127.0.0.1:${port}`,
        cookie: `${SESSION_COOKIE}=v1.${T0}.${ports.window.sessionMac(TOKEN, `${SESSION_LABEL}${T0}`)}`,
      }),
    )
    assert.equal(answer.status, 202, answer.body)
    assert.equal(woken, 1)
    await running.close()
  })
})
