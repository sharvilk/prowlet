// `prowlet ask` against a real in-memory state database. The service is played by a hook that runs on each of the
// command's one-second looks and writes to the row as the worker would; nothing starts `claude` or reads GitHub.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import {
  NOT_REVIEWED,
  NOT_RUNNING,
  SERVICE_DIFFERENT,
  SERVICE_OLDER,
  busySentence,
} from '../../src/core/command-ask.js'
import type { ChatTurn, TurnOutcome } from '../../src/core/chatTurns.js'
import type { Ports, StopSignal } from '../../src/core/ports.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { NUMBER, REPO, record } from '../askRig.js'
import { fakePorts, fakeSetup, fixedClock, scriptedTerminal } from '../fakes.js'

const T0 = Date.parse('2026-12-02T17:00:00Z')
const VERSION = '1.2.0'
const REF = `${REPO}#${NUMBER}`
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.saveReviewRecord(record())
})
afterEach(() => store.close())

type Options = {
  config?: string
  version?: string
  /** What the lock says; the default is a running service. */
  lock?: { held: false } | { held: true; pid: number }
  /** The version the service recorded at its start; `null` for a service that recorded none. */
  started?: string | null
  interactive?: boolean
}

const CONFIG = '[github]\naccount = "octo-owner"\n[watch]\nallow = "all"\n'

function rig(options: Options = {}) {
  const clock = fixedClock(T0)
  const subscribers = new Set<(signal: StopSignal) => void>()
  const out: string[] = []
  const err: string[] = []
  const state = {
    /** Runs on each look, after the clock moved; the call number counts from 1. */
    onSleep: (_call: number) => undefined as void,
    sleeps: 0,
  }
  if (options.started !== null) {
    store.patchState({
      startedWith: { version: options.started ?? VERSION, nodePath: '/n', cliPath: '/c', at: T0 },
    })
  }
  const base = fakePorts({ clock })
  const ports: Ports = {
    ...base,
    sleeper: {
      sleep(ms) {
        state.sleeps += 1
        clock.set(clock.now() + ms)
        state.onSleep(state.sleeps)
        return Promise.resolve()
      },
    },
    signals: {
      subscribe: (handler) => {
        subscribers.add(handler)
        return () => void subscribers.delete(handler)
      },
    },
    setup: fakeSetup({
      version: options.version ?? VERSION,
      terminal: scriptedTerminal([], options.interactive ?? false),
    }),
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: options.config ?? CONFIG }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      lock: {
        ...base.app.lock,
        inspect: () => Promise.resolve(options.lock ?? { held: true as const, pid: 4123 }),
      },
    },
  }
  return {
    state,
    out,
    err,
    send: (signal: StopSignal) => subscribers.forEach((handler) => handler(signal)),
    subscribers: () => subscribers.size,
    async run(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
      out.length = 0
      err.length = 0
      const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports, {
        version: VERSION,
      })
      return { code, out: out.join(''), err: err.join('') }
    },
  }
}

const turns = (): ChatTurn[] => store.listTurns(REPO, NUMBER, null, 12).turns.reverse()

const outcome = (over: Partial<TurnOutcome> = {}): TurnOutcome => ({
  state: 'answered',
  answer: 'The loop stops after three tries.',
  sources: JSON.stringify([
    {
      kind: 'file',
      path: 'src/retry.ts',
      line: 42,
      url: `https://github.com/${REPO}/blob/abc/src/retry.ts#L42`,
    },
    { kind: 'finding', id: 'f1', url: null },
  ]),
  cannotTell: false,
  failure: null,
  model: 'claude-opus-5-5',
  costUsd: 0.1,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  durationMs: 12_300,
  redactions: 0,
  ...over,
})

/** The service's part: claims the waiting question and finishes it with `end` on a later look. */
function serve(r: ReturnType<typeof rig>, end: TurnOutcome | null, finishOn = 3): void {
  r.state.onSleep = (call) => {
    if (call === 1) store.claimNextTurn()
    if (call === 2) {
      const running = store.listPendingTurns()[0]
      if (running !== undefined) store.setTurnStage(running.id, 'reading')
    }
    if (call === finishOn && end !== null) {
      const running = store.listPendingTurns()[0]
      assert.ok(running)
      store.finishTurn(running.id, end, T0 + 20_000)
    }
  }
}

describe('prowlet ask: answered (exit 0)', () => {
  it('writes one asked-from-command row with the cleaned question, waits for the row, and prints the answer, its sources and its figures', async () => {
    const r = rig()
    serve(r, outcome())
    const { code, out, err } = await r.run('ask', REF, `why is the loop bounded? ${FAKE_TOKEN}`)
    assert.equal(code, 0)
    assert.equal(err, '')
    assert.equal(
      out,
      [
        'The loop stops after three tries.',
        '',
        'sources:',
        `  1. src/retry.ts:42  https://github.com/${REPO}/blob/abc/src/retry.ts#L42`,
        '  2. finding f1',
        '',
        '$0.10 API-equivalent · claude-opus-5-5 · 12.3 s',
        '',
      ].join('\n'),
    )
    const [row] = turns()
    assert.equal(row?.askedFrom, 'command')
    assert.equal(row?.headSha, record().headSha)
    assert.equal(
      row?.question.includes(FAKE_TOKEN),
      false,
      'a secret is removed before the question is stored',
    )
    assert.match(row?.question ?? '', /^why is the loop bounded\? /)
    assert.equal(r.subscribers(), 0, 'the signal listener is removed')
  })

  it('joins the words of a question that was not quoted', async () => {
    const r = rig()
    serve(r, outcome())
    const { code } = await r.run('ask', REF, 'why', 'is', 'it', 'bounded?')
    assert.equal(code, 0)
    assert.equal(turns()[0]?.question, 'why is it bounded?')
  })

  it('shows no progress line and no control character when output is not a terminal', async () => {
    const r = rig({ interactive: false })
    serve(r, outcome())
    const { out } = await r.run('ask', REF, 'q?')
    assert.equal(out.includes('\r'), false)
    assert.equal(out.includes('\u001b'), false)
    assert.doesNotMatch(out, / \.\.\. \d+ s/)
  })

  it('on a terminal shows only the stage and the seconds while it waits, then the answer once, whole', async () => {
    const r = rig({ interactive: true })
    serve(r, outcome(), 4)
    const { code, out } = await r.run('ask', REF, 'q?')
    assert.equal(code, 0)
    const lines = out.split('\r\u001b[K').filter((l) => l !== '')
    assert.deepEqual(lines.slice(0, 4), [
      'waiting for the service ... 0 s',
      'gathering the pull request ... 1 s',
      'reading the diff ... 2 s',
      'reading the diff ... 3 s',
    ])
    assert.equal(
      out.split('The loop stops after three tries.').length,
      2,
      'the answer is printed once',
    )
    assert.ok(
      out.indexOf('reading the diff ... 3 s') < out.indexOf('The loop stops after three tries.'),
    )
  })

  it('--json prints the full record of the one question, with ISO times and a null cost when none was reported', async () => {
    const r = rig({ interactive: true })
    serve(r, outcome({ costUsd: null, cannotTell: true }))
    const { code, out } = await r.run('ask', REF, 'q?', '--json')
    assert.equal(code, 0)
    assert.equal(out.includes('\u001b'), false, 'no progress line with --json')
    const record = JSON.parse(out) as Record<string, unknown>
    assert.deepEqual(Object.keys(record), [
      'id',
      'state',
      'answer',
      'sources',
      'cost_usd',
      'model',
      'seconds',
      'failure',
      'asked_at',
    ])
    assert.deepEqual(record, {
      id: turns()[0]?.id,
      state: 'answered',
      answer: 'The loop stops after three tries.',
      sources: [
        {
          kind: 'file',
          path: 'src/retry.ts',
          line: 42,
          url: `https://github.com/${REPO}/blob/abc/src/retry.ts#L42`,
        },
        { kind: 'finding', id: 'f1', url: null },
      ],
      cost_usd: null,
      model: 'claude-opus-5-5',
      seconds: 12.3,
      failure: null,
      asked_at: '2026-12-02T17:00:00.000Z',
    })
  })

  it('shows "cost not reported" for a question whose runs reported no cost, never zero', async () => {
    const r = rig()
    serve(r, outcome({ costUsd: null, sources: null }))
    const { out } = await r.run('ask', REF, 'q?')
    assert.match(out, /cost not reported · claude-opus-5-5 · 12\.3 s\n$/)
    assert.doesNotMatch(out, /\$0/)
  })
})

describe('prowlet ask: failed or refused (exit 1)', () => {
  const failures: [string, string][] = [
    ['usage_limit', "Claude's usage limit is reached; try again later."],
    ['timed_out', 'It took longer than 10 minutes and was stopped; ask a narrower question.'],
    ['bad_answer', 'PRowlet could not use the answer; ask again.'],
    ['restart', 'PRowlet restarted while answering; ask again.'],
    ['a_reason_from_a_newer_version', 'PRowlet could not answer; ask again.'],
  ]
  for (const [failure, sentence] of failures) {
    it(`a question that failed as ${failure} says why on stderr and exits 1`, async () => {
      const r = rig()
      serve(r, outcome({ state: 'failed', answer: null, sources: null, failure, costUsd: 0.04 }))
      const { code, out, err } = await r.run('ask', REF, 'q?')
      assert.equal(code, 1)
      assert.equal(out, '')
      assert.equal(err, `prowlet: ${sentence}\n`)
    })
  }

  it('--json of a failed question still prints the record, with the reason code', async () => {
    const r = rig()
    serve(
      r,
      outcome({ state: 'failed', answer: null, sources: null, failure: 'budget', costUsd: null }),
    )
    const { code, out, err } = await r.run('ask', REF, 'q?', '--json')
    assert.equal(code, 1)
    const record = JSON.parse(out) as Record<string, unknown>
    assert.deepEqual(
      [record['state'], record['failure'], record['cost_usd'], record['answer']],
      ['failed', 'budget', null, null],
    )
    assert.equal(err, 'prowlet: The answer reached your ask_budget_usd and was stopped.\n')
  })

  it('a question cancelled in another place (the window) says so and exits 1', async () => {
    const r = rig()
    r.state.onSleep = (call) => {
      if (call === 1) assert.equal(store.requestTurnCancel(REPO, NUMBER, T0 + 1000), 'cancelled')
    }
    const { code, err } = await r.run('ask', REF, 'q?')
    assert.equal(code, 1)
    assert.equal(err, 'prowlet: cancelled\n')
  })

  it('refuses a pull request PRowlet has not reviewed, and writes no row', async () => {
    const r = rig()
    for (const ref of [`${REPO}#8`, 'acme/api#999']) {
      const { code, err } = await r.run('ask', ref, 'q?')
      assert.equal(code, 1)
      assert.equal(err, `prowlet: ${NOT_REVIEWED}\n`)
    }
    assert.equal(
      NOT_REVIEWED,
      'PRowlet has not reviewed this pull request yet, so there is nothing to answer from',
    )
    assert.equal(store.listPendingTurns().length, 0)
    assert.equal(r.state.sleeps, 0)
  })

  it('refuses a question while one is already pending for the pull request, and writes no second row', async () => {
    const r = rig()
    store.enqueueTurn({
      repo: REPO,
      number: NUMBER,
      headSha: record().headSha,
      question: 'first',
      askedFrom: 'window',
      askedAt: T0,
    })
    const { code, out, err } = await r.run('ask', REF, 'second?')
    assert.equal(code, 1)
    assert.equal(out, '')
    assert.equal(
      err,
      `prowlet: an ask is already running for this pull request; wait for it or see prowlet ask ${REF} --history\n`,
    )
    assert.equal(busySentence(REF), err.slice('prowlet: '.length, -1))
    assert.equal(turns().length, 1)
  })

  it('says PRowlet is not running and writes no row when nothing holds the lock', async () => {
    const r = rig({ lock: { held: false } })
    const { code, err } = await r.run('ask', REF, 'q?')
    assert.equal(code, 1)
    assert.equal(err, 'prowlet: PRowlet is not running; start it with prowlet start\n')
    assert.equal(NOT_RUNNING, 'PRowlet is not running; start it with prowlet start')
    assert.equal(turns().length, 0)
  })

  it('refuses an older background service at once and tells the owner to restart, with no row', async () => {
    for (const started of ['1.1.9', '1.2.0-beta.3', '0.9.0']) {
      const r = rig({ started })
      const { code, err } = await r.run('ask', REF, 'q?')
      assert.equal(code, 1, started)
      assert.equal(
        err,
        'prowlet: the background service is an older version; run prowlet restart\n',
      )
    }
    assert.equal(SERVICE_OLDER, 'the background service is an older version; run prowlet restart')
    assert.equal(turns().length, 0)
  })

  it('a service that never recorded its version counts as an older one', async () => {
    const r = rig({ started: null })
    const { code, err } = await r.run('ask', REF, 'q?')
    assert.deepEqual([code, err], [1, `prowlet: ${SERVICE_OLDER}\n`])
    assert.equal(turns().length, 0)
  })

  it('a service on a newer or unreadable version is "a different version", not an older one, with no row', async () => {
    for (const started of ['1.3.0', '2.0.0', 'not-a-version']) {
      const r = rig({ started })
      const { code, err } = await r.run('ask', REF, 'q?')
      assert.equal(code, 1, started)
      assert.equal(
        err,
        'prowlet: the background service is a different version; run prowlet restart\n',
      )
    }
    assert.equal(
      SERVICE_DIFFERENT,
      'the background service is a different version; run prowlet restart',
    )
    assert.equal(turns().length, 0)
  })

  it('a service on the same version is accepted', async () => {
    const r = rig({ started: VERSION })
    serve(r, outcome())
    assert.equal((await r.run('ask', REF, 'q?')).code, 0)
  })
})

describe('prowlet ask: a usage mistake (exit 2)', () => {
  const cases: [string, string[]][] = [
    ['a missing question', ['ask', REF]],
    ['a missing reference', ['ask']],
    ['a reference that is not a pull request', ['ask', 'acme', 'q?']],
    ['an unknown flag', ['ask', REF, 'q?', '--stream']],
    ['--history with a question', ['ask', REF, 'q?', '--history']],
    ['a repeated flag', ['ask', REF, 'q?', '--json', '--json']],
  ]
  for (const [name, argv] of cases) {
    it(`${name} prints the usage line, exits 2 and writes no row`, async () => {
      const r = rig()
      const { code, err } = await r.run(...argv)
      assert.equal(code, 2)
      assert.match(err, /^prowlet: usage: prowlet ask /)
      assert.equal(turns().length, 0)
    })
  }

  it('a question that is empty once cleaned is a missing question', async () => {
    const r = rig()
    const { code } = await r.run('ask', REF, '​​')
    assert.equal(code, 2)
    assert.equal(turns().length, 0)
  })

  it('a repository that is not on the allow-list is refused with exit 2 and no row', async () => {
    const r = rig({
      config: '[github]\naccount = "octo-owner"\n[repos."acme/other"]\napprove = false\n',
    })
    const { code, err } = await r.run('ask', REF, 'q?')
    assert.equal(code, 2)
    assert.equal(
      err,
      `prowlet: ${REPO} is not on the allow-list; add it under [repos] in config.toml first\n`,
    )
    assert.equal(turns().length, 0)
  })

  it('an issue link and another host get their own sentences', async () => {
    const r = rig()
    assert.equal(
      (await r.run('ask', 'https://github.com/acme/api/issues/7', 'q?')).err,
      'prowlet: that is a link to an issue, not a pull request\n',
    )
    assert.equal((await r.run('ask', 'https://git.example.com/acme/api/pull/7', 'q?')).code, 2)
  })
})

describe('prowlet ask: still working (exit 3)', () => {
  it('when ask_minutes plus a minute pass and the row is not finished, says it keeps running and how to see it, and leaves the question alone', async () => {
    const r = rig({ config: `${CONFIG}[timeouts]\nask_minutes = 1\n` })
    serve(r, null)
    const { code, out } = await r.run('ask', REF, 'q?')
    assert.equal(code, 3)
    assert.equal(
      out,
      `still working; the question keeps running in the background service: see it with prowlet ask ${REF} --history\n`,
    )
    assert.equal(r.state.sleeps, 120, 'it waited the two minutes, one look a second')
    assert.deepEqual(
      store.listPendingTurns().map((t) => [t.state, t.cancelRequested]),
      [['running', false]],
      'the wait ending cancels nothing',
    )
  })
})

describe('prowlet ask: Ctrl-C (exit 130)', () => {
  it('cancels a waiting question with one update of the row, prints "cancelled" and exits 130', async () => {
    const r = rig()
    r.state.onSleep = (call) => {
      if (call === 2) r.send('SIGINT')
    }
    const { code, out } = await r.run('ask', REF, 'q?')
    assert.equal(code, 130)
    assert.equal(out, 'cancelled\n')
    assert.equal(turns()[0]?.state, 'cancelled')
    assert.equal(r.subscribers(), 0)
  })

  it('flags a running question for the service to stop, and does not wait for it', async () => {
    const r = rig()
    r.state.onSleep = (call) => {
      if (call === 1) store.claimNextTurn()
      if (call === 2) r.send('SIGINT')
    }
    const { code, out } = await r.run('ask', REF, 'q?')
    assert.equal(code, 130)
    assert.equal(out, 'cancelled\n')
    const [row] = turns()
    assert.deepEqual([row?.state, row?.cancelRequested], ['running', true])
  })

  it('a closed terminal and kill end it the same way, with their own codes', async () => {
    for (const [signal, expected] of [
      ['SIGHUP', 129],
      ['SIGTERM', 143],
    ] as const) {
      const r = rig()
      r.state.onSleep = (call) => {
        if (call === 1) r.send(signal)
      }
      const { code } = await r.run('ask', REF, `q ${signal}?`)
      assert.equal(code, expected)
      store.requestTurnCancel(REPO, NUMBER, T0)
    }
  })
})

describe('prowlet ask --history', () => {
  it("lists the pull request's questions oldest first, one from another door included, and reads nothing from the service", async () => {
    const r = rig({ lock: { held: false } })
    const ask = (
      question: string,
      askedFrom: 'window' | 'command' | 'terminal',
      at: number,
      end: TurnOutcome,
    ): void => {
      store.enqueueTurn({
        repo: REPO,
        number: NUMBER,
        headSha: record().headSha,
        question,
        askedFrom,
        askedAt: at,
      })
      const claimed = store.claimNextTurn()
      assert.ok(claimed)
      store.finishTurn(claimed.id, end, at + 5000)
    }
    ask(
      'first question?',
      'command',
      T0 - 3 * 3600_000,
      outcome({ answer: 'First answer.', sources: null }),
    )
    ask(
      'second from the window?',
      'window',
      T0 - 2 * 3600_000,
      outcome({ state: 'failed', answer: null, sources: null, failure: 'bad_answer' }),
    )
    store.enqueueTurn({
      repo: REPO,
      number: NUMBER,
      headSha: record().headSha,
      question: 'third, waiting',
      askedFrom: 'terminal',
      askedAt: T0,
    })
    const { code, out, err } = await r.run('ask', REF, '--history')
    assert.equal(code, 0)
    assert.equal(err, '')
    const first = out.indexOf('first question?')
    const second = out.indexOf('second from the window?')
    const third = out.indexOf('third, waiting')
    assert.ok(first > 0 && first < second && second < third, out)
    assert.match(out, /^acme\/api#7 {2}3 questions\n/)
    assert.match(out, /asked from prowlet ask {2}· {2}answered/)
    assert.match(out, /asked from the window {2}· {2}failed/)
    assert.match(out, /asked from the terminal {2}· {2}waiting for the service/)
    assert.match(out, /A: First answer\./)
    assert.match(out, /PRowlet could not use the answer; ask again\./)
  })

  it('says so when there are none, and prints [] with --json', async () => {
    const r = rig()
    assert.equal(
      (await r.run('ask', REF, '--history')).out,
      'no questions have been asked about acme/api#7 yet\n',
    )
    assert.equal((await r.run('ask', REF, '--history', '--json')).out, '[]\n')
  })

  it('--json lists every record oldest first, with the same fields as a single question', async () => {
    const r = rig()
    for (const [i, question] of ['one', 'two'].entries()) {
      store.enqueueTurn({
        repo: REPO,
        number: NUMBER,
        headSha: record().headSha,
        question,
        askedFrom: i === 0 ? 'window' : 'command',
        askedAt: T0 + i,
      })
      const claimed = store.claimNextTurn()
      assert.ok(claimed)
      store.finishTurn(claimed.id, outcome({ answer: question, costUsd: null }), T0 + i + 1)
    }
    const { out } = await r.run('ask', REF, '--history', '--json')
    const list = JSON.parse(out) as Record<string, unknown>[]
    assert.deepEqual(
      list.map((e) => e['answer']),
      ['one', 'two'],
    )
    assert.deepEqual(
      list.map((e) => e['cost_usd']),
      [null, null],
    )
    assert.deepEqual(Object.keys(list[0] ?? {}), [
      'id',
      'state',
      'answer',
      'sources',
      'cost_usd',
      'model',
      'seconds',
      'failure',
      'asked_at',
    ])
  })

  it('reads more than one page of questions', async () => {
    const r = rig()
    for (let i = 0; i < 15; i += 1) {
      store.enqueueTurn({
        repo: REPO,
        number: NUMBER,
        headSha: record().headSha,
        question: `q${i}`,
        askedFrom: 'command',
        askedAt: T0 + i,
      })
      const claimed = store.claimNextTurn()
      assert.ok(claimed)
      store.finishTurn(claimed.id, outcome({ answer: `a${i}`, sources: null }), T0 + i + 1)
    }
    const list = JSON.parse((await r.run('ask', REF, '--history', '--json')).out) as {
      answer: string
    }[]
    assert.deepEqual(
      list.map((e) => e.answer),
      Array.from({ length: 15 }, (_, i) => `a${i}`),
    )
  })

  it('an allow-listed repository is still required', async () => {
    const r = rig({
      config: '[github]\naccount = "octo-owner"\n[repos."acme/other"]\napprove = false\n',
    })
    assert.equal((await r.run('ask', REF, '--history')).code, 2)
  })
})
