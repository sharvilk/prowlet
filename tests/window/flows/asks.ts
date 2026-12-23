// The harness's stand-in for answering a question: the service's own worker and answer engine over the seeded store,
// with `claude` replaced by a script chosen by words in the question. No program is ever started.
//
//   window ─POST─► store row `asked` ─kick─► createAskWorker ─► answerTurn ─► this script ─► row answered | failed
//                                                                  └─ "slowly": parts of the answer, shown as they come
//
//   "slowly"       parts over a few seconds, laid over the running question (the service itself stores an answer once)
//   "break"        the run fails
//   "wait forever" the run never ends; only a cancel stops it
//   anything else  answered at once, with a finding, a file and a comment as sources

import { answerTurn } from '../../../src/core/askRun.js'
import { createAskWorker } from '../../../src/core/askWorker.js'
import type { ProcessPort, Ran } from '../../../src/core/ports.js'
import { createReserve } from '../../../src/core/reserve.js'
import type { WatchStore } from '../../../src/core/watch-ports.js'
import { answerText, rig, stream } from '../../askRig.js'
import { json } from '../../fake-github.js'
import type { FakeGithub } from '../../fake-github.js'
import { headOf } from './seed.js'

export const SLOW_PARTS = [
  'You are a code owner of src/queue/. ',
  'The blocker stands: the retry loop never stops on a 4xx reply, ',
  'so one bad request is sent for ever. ',
  'The limit is also checked after the insert.',
]
export const QUICK_ANSWER =
  'You are a code owner of src/queue/, and the blocker stands: the retry loop never stops.\n\nStart with src/queue/retry.ts.'
export const COMMENT_URL = 'https://github.com/acme/api/pull/101#issuecomment-4401'

const PART_MS = 900
const CHANGED = ['src/queue/retry.ts', 'src/queue/limit.ts', 'src/queue/names.ts']
const SOURCES = [
  { kind: 'finding', id: 'F1' },
  { kind: 'file', path: 'src/queue/retry.ts', line: 41 },
  { kind: 'comment', id: 'c-1' },
]

const ran = (over: Partial<Ran>): Ran => ({
  exit: { code: 0, signal: null },
  stdout: '',
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
  ...over,
})

export type Asks = {
  /** The store as the API reads it: a running question carries the part of the answer written so far. */
  store: WatchStore
  kick(): void
  stop(): Promise<void>
}

export function startAsks(store: WatchStore, github: FakeGithub, timeZone: string): Asks {
  let soFar: string | null = null
  github.on('/repos/acme/api/commits/', json(200, { total_count: 0, check_runs: [], statuses: [] }))
  github.on(
    '/repos/acme/api/issues/101/comments',
    json(200, [
      {
        id: 4401,
        body: 'Does this stop on a 404?',
        created_at: '2026-12-01T11:00:00Z',
        html_url: COMMENT_URL,
        user: { login: 'octocat' },
      },
    ]),
  )

  const processes: ProcessPort = {
    async run(_file, _args, options) {
      const prompt = options.stdin ?? ''
      const signal = options.signal
      const pause = (ms: number): Promise<void> =>
        new Promise((done) => {
          const timer = setTimeout(done, ms)
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              done()
            },
            { once: true },
          )
        })
      const stopped = ran({ exit: { code: null, signal: 'SIGTERM' }, aborted: true })
      if (prompt.includes('break')) {
        await pause(400)
        return ran({ exit: { code: 1, signal: null }, stderr: 'synthetic failure' })
      }
      if (prompt.includes('wait forever')) {
        while (signal?.aborted !== true) await pause(60_000)
        return stopped
      }
      let text = QUICK_ANSWER
      if (prompt.includes('slowly')) {
        text = SLOW_PARTS.join('')
        soFar = ''
        for (const part of SLOW_PARTS) {
          await pause(PART_MS)
          if (signal?.aborted === true) break
          soFar += part
        }
        await pause(PART_MS)
        soFar = null
        if (signal?.aborted === true) return stopped
      } else await pause(300)
      return ran({ stdout: stream(answerText(text, SOURCES)) })
    },
  }

  const clock = { now: () => Date.now() }
  const { deps } = rig({
    repos: { paths: { ok: true, value: CHANGED } },
    lineCounts: Object.fromEntries(CHANGED.map((path) => [path, 200])),
  })
  const stop = new AbortController()
  const worker = createAskWorker({
    clock,
    sleep: (ms, signal) =>
      new Promise((done) => {
        if (signal.aborted) return done()
        const timer = setTimeout(done, ms)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            done()
          },
          { once: true },
        )
      }),
    stop: stop.signal,
    store,
    log: (line) => console.log(line),
    askTimeoutMs: () => 600_000,
    answer: (turn, signal, stage) =>
      answerTurn(
        {
          ...deps,
          processes,
          store,
          http: github,
          clock,
          reserve: createReserve({ clock, limit: () => null }),
          timeZone,
          stage,
        },
        turn,
        signal,
      ),
  })
  const running = worker.run()

  return {
    store: {
      ...store,
      listTurns: (...args) => {
        const page = store.listTurns(...args)
        const text = soFar
        if (text === null) return page
        return {
          ...page,
          turns: page.turns.map((t) => (t.state === 'running' ? { ...t, answer: text } : t)),
        }
      },
    },
    kick: () => worker.kick(),
    stop: async () => {
      stop.abort()
      await running
    },
  }
}

/** A question already asked and ended, written straight to the store, as an earlier day or another door left it. */
export function storedTurn(
  store: WatchStore,
  number: number,
  turn: {
    question: string
    answer?: string | null
    sources?: unknown[]
    askedAt: number
    state?: 'answered' | 'failed'
    failure?: string
  },
): void {
  const id = store.enqueueTurn({
    repo: 'acme/api',
    number,
    headSha: headOf(number),
    question: turn.question,
    askedFrom: 'window',
    askedAt: turn.askedAt,
  })
  if (id === null || store.claimNextTurn()?.id !== id)
    throw new Error('the stored question was not taken')
  store.finishTurn(
    id,
    {
      state: turn.state ?? 'answered',
      answer: turn.answer ?? null,
      sources: turn.sources === undefined ? null : JSON.stringify(turn.sources),
      cannotTell: false,
      failure: turn.failure ?? null,
      model: null,
      costUsd: 0.12,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      durationMs: 6000,
      redactions: null,
    },
    turn.askedAt + 6000,
  )
}
