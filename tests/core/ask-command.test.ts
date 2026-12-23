// `prowlet ask` against a real in-memory state database. The service is played by a hook that runs on each of the
// command's one-second looks and writes to the row as the worker would; nothing starts `claude` or reads GitHub.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import {
  GONE,
  HISTORY_PAGES,
  NOT_REVIEWED,
  NOT_RUNNING,
  ONE_OFF_RUNNING,
  SERVICE_STARTING,
  SERVICE_UNREADABLE,
  busySentence,
  historyCut,
  serviceDifferent,
  serviceOlder,
} from '../../src/core/command-ask.js'
import { writeNotes } from '../../src/core/askNotes.js'
import type { AnswerNote } from '../../src/core/askNotes.js'
import type { ChatTurn, TurnOutcome } from '../../src/core/chatTurns.js'
import type { Ports, StopSignal } from '../../src/core/ports.js'
import type { WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { NUMBER, REPO, record } from '../askRig.js'
import { fakePorts, fakeSetup, fixedClock, scriptedTerminal } from '../fakes.js'
import { ran } from '../setup-rig.js'

const T0 = Date.parse('2026-12-02T17:00:00Z')
const VERSION = '1.2.0'
const REF = `${REPO}#${NUMBER}`
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'
/** The process that holds the lock in the tests. */
const HOLDER = 4123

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
  /** The process id the service recorded at its start; the default is the lock holder's; `null` records none. */
  startedPid?: number | null
  /** The process the service manager runs, when the test needs it to tell a starting service from a one-off command. */
  managerPid?: number
  /** Methods of the store the command sees, replaced. */
  storeOverrides?: Partial<WatchStore>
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
      startedWith: {
        version: options.started ?? VERSION,
        nodePath: '/n',
        cliPath: '/c',
        at: T0,
        ...(options.startedPid === null ? {} : { pid: options.startedPid ?? HOLDER }),
      },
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
    processes: {
      run: () =>
        Promise.resolve(
          options.managerPid === undefined
            ? ran(1)
            : ran(0, `dev.prowlet.service = {\n\tpid = ${options.managerPid}\n}\n`),
        ),
    },
    setup: fakeSetup({
      version: options.version ?? VERSION,
      terminal: scriptedTerminal([], options.interactive ?? false),
      ...(options.managerPid === undefined ? {} : { platform: 'darwin' }),
    }),
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: options.config ?? CONFIG }),
      openStore: () =>
        Promise.resolve({ ...store, ...options.storeOverrides, close: () => undefined }),
      lock: {
        ...base.app.lock,
        inspect: () => Promise.resolve(options.lock ?? { held: true as const, pid: HOLDER }),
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
        "  2. finding f1 (an older answer: this is the review record's own number, which may not be the number prowlet findings shows, and the title was not kept)",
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
      'notes',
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
        { kind: 'finding', id: 'f1', url: null, numbering: 'review_record' },
      ],
      cost_usd: null,
      model: 'claude-opus-5-5',
      seconds: 12.3,
      failure: null,
      notes: [],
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

  it('refuses an older background service at once, names both versions and tells the owner to restart, with no row', async () => {
    for (const started of ['1.1.9', '1.2.0-beta.3', '0.9.0']) {
      const r = rig({ started })
      const { code, err } = await r.run('ask', REF, 'q?')
      assert.equal(code, 1, started)
      assert.equal(
        err,
        `prowlet: the background service is an older version (${started}; this command is ${VERSION}); run prowlet restart\n`,
      )
    }
    assert.equal(
      serviceOlder('1.1.9', '1.2.0'),
      'the background service is an older version (1.1.9; this command is 1.2.0); run prowlet restart',
    )
    assert.equal(turns().length, 0)
  })

  it('a service on a newer version is "a different version" that names both, and an unreadable one says so, with no row', async () => {
    for (const started of ['1.3.0', '2.0.0']) {
      const r = rig({ started })
      const { code, err } = await r.run('ask', REF, 'q?')
      assert.equal(code, 1, started)
      assert.equal(
        err,
        `prowlet: the background service is version ${started} and this command is version ${VERSION}; run prowlet restart\n`,
      )
    }
    assert.equal(
      serviceDifferent('1.3.0', '1.2.0'),
      'the background service is version 1.3.0 and this command is version 1.2.0; run prowlet restart',
    )
    const bad = rig({ started: 'not-a-version' })
    assert.deepEqual(await bad.run('ask', REF, 'q?'), {
      code: 1,
      out: '',
      err: `prowlet: ${SERVICE_UNREADABLE}\n`,
    })
    assert.equal(turns().length, 0)
  })

  it('a record from a service that noted no process id and is on another version still names the versions', async () => {
    const r = rig({ started: '1.1.9', startedPid: null })
    assert.equal(
      (await r.run('ask', REF, 'q?')).err,
      `prowlet: ${serviceOlder('1.1.9', VERSION)}\n`,
    )
  })

  it('a one-off command that holds the lock (run --once, reset) is not the service: refused at once, no row, nothing waited for', async () => {
    // the service that recorded itself earlier had another process id; the lock is held by this one
    const r = rig({ startedPid: 777 })
    const { code, out, err } = await r.run('ask', REF, 'q?')
    assert.deepEqual([code, out, err], [1, '', `prowlet: ${ONE_OFF_RUNNING}\n`])
    assert.equal(
      ONE_OFF_RUNNING,
      'PRowlet is running a one-off command, not the background service; try again when it finishes',
    )
    assert.equal(turns().length, 0)
    assert.equal(r.state.sleeps, 0)
    // and a database that has never recorded a service at all
    const none = rig({ started: null })
    assert.equal((await none.run('ask', REF, 'q?')).err, `prowlet: ${ONE_OFF_RUNNING}\n`)
    assert.equal(turns().length, 0)
  })

  it('the service manager\'s own process that has not recorded itself yet is "starting", not a one-off command', async () => {
    // nothing recorded yet, and the record of an earlier service with another process id
    for (const options of [{ started: null }, { startedPid: 777 }]) {
      const r = rig({ managerPid: HOLDER, ...options })
      const { code, err } = await r.run('ask', REF, 'q?')
      assert.deepEqual([code, err], [1, `prowlet: ${SERVICE_STARTING}\n`])
    }
    assert.equal(SERVICE_STARTING, 'the background service is starting; try again in a moment')
    assert.equal(turns().length, 0)
  })

  it('a prowlet start run in a terminal that recorded itself counts: it runs the worker', async () => {
    const r = rig({ managerPid: 999 })
    serve(r, outcome())
    assert.equal((await r.run('ask', REF, 'q?')).code, 0)
  })

  it('checks that the pull request was reviewed before it looks at the service', async () => {
    const r = rig({ lock: { held: false } })
    assert.equal((await r.run('ask', 'acme/api#999', 'q?')).err, `prowlet: ${NOT_REVIEWED}\n`)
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
      const { code, out } = await r.run('ask', REF, `q ${signal}?`)
      assert.equal(code, expected)
      assert.equal(out, 'cancelled\n')
      // the command itself cancelled the row: nothing here does it for it
      assert.equal(turns().at(-1)?.state, 'cancelled', signal)
    }
  })
})

const NEW_SOURCES = JSON.stringify([
  {
    kind: 'finding',
    id: 'F1',
    url: null,
    title: 'The retry never stops on a 4xx -&gt; it loops on required\\_reviewers',
    file: 'src/retry.ts',
    numbered: true,
  },
  { kind: 'finding', id: 'U1', url: null, title: 'Rename this', file: 'src/n.ts', numbered: false },
])

describe('finding numbers in an answer', () => {
  it('shows each cited finding with its title and file, the title as plain text, and one line about renumbering', async () => {
    const r = rig()
    serve(r, outcome({ sources: NEW_SOURCES }))
    const { out } = await r.run('ask', REF, 'q?')
    assert.equal(
      out,
      [
        'The loop stops after three tries.',
        '',
        'sources:',
        '  1. finding F1: "The retry never stops on a 4xx -> it loops on required_reviewers" in src/retry.ts',
        '  2. finding U1: "Rename this" in src/n.ts (not listed by prowlet findings)',
        '  A finding number is the one prowlet findings showed when this was answered; a newer review or a dismissal can change it, so check the title and file before you dismiss one.',
        '',
        '$0.10 API-equivalent · claude-opus-5-5 · 12.3 s',
        '',
      ].join('\n'),
    )
  })

  it('says a number can change when only the answer names a finding, and says nothing when no finding is named', async () => {
    for (const [answer, sources, noted] of [
      ['F2 matters most.', null, true],
      ['F2 matters most.', JSON.stringify([{ kind: 'check', url: null }]), true],
      ['The loop stops after three tries.', null, false],
      ['Press F for help, see UTF8 and PDF2.', null, false],
    ] as const) {
      const r = rig()
      serve(r, outcome({ answer, sources }))
      const { out } = await r.run('ask', REF, 'q?')
      assert.equal(
        out.includes('A finding number is the one prowlet findings showed'),
        noted,
        answer,
      )
      assert.equal(out.includes('sources:'), sources !== null, answer)
    }
  })

  it('keeps the same in --history and says in --json which numbering a source is in', async () => {
    const r = rig()
    for (const sources of [NEW_SOURCES, outcome().sources]) {
      store.enqueueTurn({
        repo: REPO,
        number: NUMBER,
        headSha: record().headSha,
        question: 'q?',
        askedFrom: 'command',
        askedAt: T0,
      })
      const claimed = store.claimNextTurn()
      assert.ok(claimed)
      store.finishTurn(claimed.id, outcome({ sources }), T0 + 5000)
    }
    const history = (await r.run('ask', REF, '--history')).out
    assert.match(
      history,
      /1\. finding F1: "The retry never stops on a 4xx -> it loops on required_reviewers" in src\/retry\.ts/,
    )
    assert.match(
      history,
      /2\. finding U1: "Rename this" in src\/n\.ts \(not listed by prowlet findings\)/,
    )
    assert.match(history, /finding f1 \(an older answer: /)
    const rows = JSON.parse((await r.run('ask', REF, '--history', '--json')).out) as {
      sources: Record<string, unknown>[]
    }[]
    const findings = rows.map((row) => row.sources.filter((s) => s['kind'] === 'finding'))
    assert.deepEqual(
      findings[0]?.map((s) => [s['id'], s['numbered'], s['numbering']]),
      [
        ['F1', true, undefined],
        ['U1', false, undefined],
      ],
    )
    assert.equal(
      findings[0]?.[0]?.['title'],
      'The retry never stops on a 4xx -&gt; it loops on required\\_reviewers',
    )
    assert.deepEqual(
      findings[1]?.map((s) => [s['id'], s['numbered'], s['numbering']]),
      [['f1', undefined, 'review_record']],
    )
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
      'notes',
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

const ask = (
  question: string,
  end: TurnOutcome,
  at = T0 - 3600_000,
  door: 'command' | 'window' = 'command',
): number => {
  const id = store.enqueueTurn({
    repo: REPO,
    number: NUMBER,
    headSha: record().headSha,
    question,
    askedFrom: door,
    askedAt: at,
  })
  assert.ok(id !== null)
  assert.ok(store.claimNextTurn())
  store.finishTurn(id, end, at + 5000)
  return id
}

describe('prowlet ask: the notes of an answer', () => {
  const notes: AnswerNote[] = [
    { kind: 'left_out' },
    { kind: 'sources_dropped', count: 2 },
    { kind: 'answer_cut' },
    { kind: 'no_source' },
  ]
  const sentences = [
    'Part of the pull request was left out or could not be read, so the answer may be incomplete.',
    '2 sources could not be checked and are not shown.',
    'The answer was cut at 20,000 characters.',
    'No source was given for this answer.',
  ]

  it('prints each note kind as its fixed sentence under the answer and its sources, above the figures', async () => {
    const r = rig()
    serve(r, outcome({ notes: writeNotes(notes) }))
    const { code, out } = await r.run('ask', REF, 'q?')
    assert.equal(code, 0)
    assert.equal(
      out,
      [
        'The loop stops after three tries.',
        '',
        'sources:',
        `  1. src/retry.ts:42  https://github.com/${REPO}/blob/abc/src/retry.ts#L42`,
        "  2. finding f1 (an older answer: this is the review record's own number, which may not be the number prowlet findings shows, and the title was not kept)",
        '',
        ...sentences,
        '',
        '$0.10 API-equivalent · claude-opus-5-5 · 12.3 s',
        '',
      ].join('\n'),
    )
  })

  it('says "1 source" for one, and shows nothing for a row that has no notes', async () => {
    const one = rig()
    serve(one, outcome({ notes: writeNotes([{ kind: 'sources_dropped', count: 1 }]) }))
    assert.match(
      (await one.run('ask', REF, 'q?')).out,
      /\n1 source could not be checked and is not shown\.\n/,
    )
    const none = rig()
    serve(none, outcome())
    assert.doesNotMatch(
      (await none.run('ask', REF, 'q?')).out,
      /left out|could not be checked|No source|cut at/,
    )
  })

  it('a row from before notes existed, and notes that do not read, show no note and print the answer', async () => {
    for (const stored of [
      null,
      'not json',
      '{"kind":"no_source"}',
      '[{"kind":"made_up"},{"kind":"sources_dropped","count":-1},7]',
    ]) {
      const r = rig()
      serve(r, outcome({ notes: stored }))
      const { code, out } = await r.run('ask', REF, 'q?', '--json')
      assert.equal(code, 0, String(stored))
      assert.deepEqual((JSON.parse(out) as { notes: unknown }).notes, [], String(stored))
    }
  })

  it('--json carries the notes as kinds and numbers, never as sentences', async () => {
    const r = rig()
    serve(r, outcome({ notes: writeNotes([...notes, { kind: 'limit_lifts', at: T0 + 3600_000 }]) }))
    const { out } = await r.run('ask', REF, 'q?', '--json')
    assert.deepEqual((JSON.parse(out) as { notes: unknown }).notes, [
      { kind: 'left_out' },
      { kind: 'sources_dropped', count: 2 },
      { kind: 'answer_cut' },
      { kind: 'no_source' },
      { kind: 'limit_lifts', lifts_at: '2026-12-02T18:00:00.000Z' },
    ])
  })

  it('--history shows them under each answer', async () => {
    const r = rig()
    ask('why?', outcome({ notes: writeNotes(notes) }))
    const { out } = await r.run('ask', REF, '--history')
    for (const sentence of sentences) assert.ok(out.includes(`  ${sentence}\n`), sentence)
    assert.ok(out.indexOf(sentences[0] as string) < out.indexOf('$0.10 API-equivalent'))
  })
})

describe('prowlet ask: a usage limit says when it lifts', () => {
  it('names `prowlet resume` when PRowlet was waiting the limit out', async () => {
    const r = rig({ config: `${CONFIG}[schedule]\ntime_zone = "America/Los_Angeles"\n` })
    ask(
      'why?',
      outcome({
        state: 'failed',
        answer: null,
        sources: null,
        failure: 'usage_limit',
        costUsd: null,
        notes: writeNotes([{ kind: 'limit_lifts', at: T0 + 3600_000, waiting: true }]),
      }),
      T0 - 3600_000,
    )
    const { out } = await r.run('ask', REF, '--history')
    assert.match(
      out,
      /try again after 10:00\. It may be sooner: PRowlet keeps checking, and `prowlet resume` checks now\./,
    )
  })

  it('says nothing keeps checking for a wait that has ended since', async () => {
    const r = rig({ config: `${CONFIG}[schedule]\ntime_zone = "America/Los_Angeles"\n` })
    ask(
      'why?',
      outcome({
        state: 'failed',
        answer: null,
        sources: null,
        failure: 'usage_limit',
        costUsd: null,
        notes: writeNotes([{ kind: 'limit_lifts', at: T0 - 60_000, waiting: true }]),
      }),
      T0 - 3600_000,
    )
    const { out } = await r.run('ask', REF, '--history')
    assert.match(out, /usage limit/)
    assert.doesNotMatch(out, /keeps checking|prowlet resume/)
  })

  const failedBy = (lifts: number): TurnOutcome =>
    outcome({
      state: 'failed',
      answer: null,
      sources: null,
      failure: 'usage_limit',
      costUsd: null,
      notes: writeNotes([{ kind: 'limit_lifts', at: lifts }]),
    })
  const zoned = (zone: string): string => `${CONFIG}[schedule]\ntime_zone = "${zone}"\n`

  it("prints the time in the owner's zone, as the clock alone when it is today, whatever zone the machine is in", async () => {
    // T0 is 09:00 on 2 December in Los Angeles and 22:30 in Kolkata
    for (const [zone, lifts, shown] of [
      ['America/Los_Angeles', T0 + 6 * 3600_000 + 20 * 60_000, '15:20'],
      ['UTC', T0 + 3 * 3600_000 + 20 * 60_000, '20:20'],
      ['Asia/Kolkata', T0 + 90 * 60_000, '2026-12-03 00:00'],
      ['America/Los_Angeles', T0 + 27 * 3600_000, '2026-12-03 12:00'],
    ] as const) {
      const r = rig({ config: zoned(zone) })
      serve(r, failedBy(lifts))
      const { code, out, err } = await r.run('ask', REF, 'q?')
      assert.equal(code, 1)
      assert.equal(out, '')
      assert.equal(
        err,
        `prowlet: Claude's usage limit is reached; try again after ${shown}.\n`,
        zone,
      )
    }
  })

  it("uses what the row kept, not the service's limit as it stands when the answer is printed", async () => {
    const r = rig({ config: zoned('America/Los_Angeles') })
    store.patchState({
      usageLimit: {
        until: T0 + 90 * 3600_000,
        hits: 1,
        relimits: 0,
        cleared: false,
        failedChecks: 0,
        at: T0,
        scope: 'session',
        source: 'backoff',
        resetText: null,
      },
    })
    serve(r, failedBy(T0 + 2 * 3600_000))
    assert.equal(
      (await r.run('ask', REF, 'q?')).err,
      "prowlet: Claude's usage limit is reached; try again after 11:00.\n",
    )
  })

  it('a failed limit with no time kept says to try again later, and --history says the time too', async () => {
    const r = rig({ config: zoned('America/Los_Angeles') })
    ask('first?', failedBy(T0 + 3600_000), T0 - 2 * 3600_000)
    ask('second?', { ...failedBy(T0), notes: null }, T0 - 3600_000)
    const { out } = await r.run('ask', REF, '--history')
    assert.match(out, /try again after 10:00\./)
    assert.match(out, /usage limit is reached; try again later\./)
  })
})

describe('prowlet ask: no carriage return reaches the terminal', () => {
  it('drops them from a question before it is stored', async () => {
    const r = rig()
    serve(r, outcome())
    await r.run('ask', REF, 'line one\r\nline two\rhidden')
    assert.equal(turns()[0]?.question, 'line one\nline twohidden')
  })

  it('prints an answer, a question, a model and a source label from a row without one, even a row another version wrote', async () => {
    const r = rig()
    ask(
      'a question\rrm -rf things',
      outcome({
        answer: 'Safe to merge.\rrm -rf /',
        model: 'claude\rEVIL',
        sources: JSON.stringify([{ kind: 'file', path: 'src/a\r.ts', line: 1, url: null }]),
      }),
    )
    const { out } = await r.run('ask', REF, '--history')
    assert.equal(out.includes('\r'), false)
    assert.match(out, /A: Safe to merge\.rm -rf \//)
    assert.match(out, /Q: a questionrm -rf things/)
    assert.match(out, /1\. src\/a\.ts:1/)
    assert.match(out, /claudeEVIL/)
  })

  it('prints the answer a waiting command shows without one, a line end kept as a line end', async () => {
    const r = rig()
    serve(r, outcome({ answer: 'x\ry\r\nz', sources: null }))
    const { out } = await r.run('ask', REF, 'q2?')
    assert.equal(out.startsWith('xy\nz\n'), true, JSON.stringify(out))
  })
})

describe('prowlet ask: --json keeps standard output for records', () => {
  it('exit 3 prints the row as it stands and the sentence on standard error', async () => {
    const r = rig({ config: `${CONFIG}[timeouts]\nask_minutes = 1\n` })
    serve(r, null)
    const { code, out, err } = await r.run('ask', REF, 'q?', '--json')
    assert.equal(code, 3)
    const record = JSON.parse(out) as Record<string, unknown>
    assert.deepEqual([record['state'], record['id']], ['running', turns()[0]?.id])
    assert.match(
      err,
      /^still working; the question keeps running in the background service: see it with prowlet ask acme\/api#7 --history\n$/,
    )
  })

  it('a cancel prints the row and says cancelled on standard error, and exits 130', async () => {
    const r = rig()
    r.state.onSleep = (call) => {
      if (call === 2) r.send('SIGINT')
    }
    const { code, out, err } = await r.run('ask', REF, 'q?', '--json')
    assert.equal(code, 130)
    assert.equal((JSON.parse(out) as { state: string }).state, 'cancelled')
    assert.equal(err, 'cancelled\n')
  })
})

describe('prowlet ask: a cancel acts on this question only', () => {
  it('a question that finished before Ctrl-C landed prints its own answer and exits 0, not "cancelled"', async () => {
    const r = rig()
    serve(r, outcome(), 99)
    r.state.onSleep = (call) => {
      if (call === 1) store.claimNextTurn()
      if (call === 2) {
        const running = store.listPendingTurns()[0]
        assert.ok(running)
        store.finishTurn(running.id, outcome(), T0 + 5000)
        r.send('SIGINT')
      }
    }
    const { code, out, err } = await r.run('ask', REF, 'q?')
    assert.equal(code, 0)
    assert.match(out, /^The loop stops after three tries\./)
    assert.equal(err, '')
  })

  it('a failure that landed before Ctrl-C prints its failure and exits 1', async () => {
    const r = rig()
    r.state.onSleep = (call) => {
      if (call === 1) store.claimNextTurn()
      if (call === 2) {
        const running = store.listPendingTurns()[0]
        assert.ok(running)
        store.finishTurn(
          running.id,
          outcome({ state: 'failed', answer: null, failure: 'bad_answer' }),
          T0 + 5000,
        )
        r.send('SIGINT')
      }
    }
    const { code, err } = await r.run('ask', REF, 'q?')
    assert.deepEqual([code, err], [1, 'prowlet: PRowlet could not use the answer; ask again.\n'])
  })

  it('never cancels a newer question on the same pull request', async () => {
    const r = rig()
    let newer: number | null = null
    r.state.onSleep = (call) => {
      if (call === 1) store.claimNextTurn()
      if (call === 2) {
        const running = store.listPendingTurns()[0]
        assert.ok(running)
        store.finishTurn(running.id, outcome(), T0 + 5000)
        newer = store.enqueueTurn({
          repo: REPO,
          number: NUMBER,
          headSha: record().headSha,
          question: 'a newer one',
          askedFrom: 'window',
          askedAt: T0 + 6000,
        })
        r.send('SIGINT')
      }
    }
    const { code } = await r.run('ask', REF, 'q?')
    assert.equal(code, 0)
    assert.ok(newer !== null)
    assert.deepEqual(
      store.listPendingTurns().map((t) => [t.id, t.state, t.cancelRequested]),
      [[newer, 'asked', false]],
    )
  })
})

describe('prowlet ask: the question vanishes, and a long history', () => {
  it('says the question is no longer in the state database when its row is gone while the command waits', async () => {
    let looks = 0
    const r = rig({
      storeOverrides: {
        listTurns: (...args: Parameters<WatchStore['listTurns']>) => {
          looks += 1
          return looks === 1
            ? store.listTurns(...args)
            : { turns: [], truncated: false, before: null }
        },
      },
    })
    const { code, out, err } = await r.run('ask', REF, 'q?')
    assert.deepEqual([code, out, err], [1, '', `prowlet: ${GONE}\n`])
    assert.equal(GONE, 'the question is no longer in the state database')
  })

  it('says a cancelled question vanished too', async () => {
    let looks = 0
    const r = rig({
      storeOverrides: {
        listTurns: (...args: Parameters<WatchStore['listTurns']>) => {
          looks += 1
          return looks === 1
            ? store.listTurns(...args)
            : { turns: [], truncated: false, before: null }
        },
      },
    })
    r.state.onSleep = (call) => {
      if (call === 1) r.send('SIGINT')
    }
    const { code, err } = await r.run('ask', REF, 'q?')
    assert.deepEqual([code, err], [1, `prowlet: ${GONE}\n`])
  })

  it('--history says when it stops short of the oldest questions, in the list and on standard error with --json', async () => {
    const r = rig()
    const total = HISTORY_PAGES * 12 + 1
    for (let i = 0; i < total; i += 1)
      ask(`q${i}`, outcome({ answer: `a${i}`, sources: null }), T0 + i)
    const text = await r.run('ask', REF, '--history')
    assert.match(text.out, new RegExp(`^acme/api#7 {2}${HISTORY_PAGES * 12} questions\\n`))
    assert.ok(text.out.endsWith(`\n\n${historyCut(HISTORY_PAGES * 12)}\n`))
    assert.equal(text.out.includes('Q: q0\n'), false, 'the oldest is the one left out')
    assert.ok(text.out.includes(`Q: q${total - 1}\n`))
    const json = await r.run('ask', REF, '--history', '--json')
    assert.equal((JSON.parse(json.out) as unknown[]).length, HISTORY_PAGES * 12)
    assert.equal(json.err, `prowlet: ${historyCut(HISTORY_PAGES * 12)}\n`)
    const few = await r.run('ask', 'acme/api#8', '--history')
    assert.equal(few.err, '')
  })

  it('--history labels a running question with its stage and a cancelled one as cancelled', async () => {
    const r = rig()
    store.enqueueTurn({
      repo: REPO,
      number: NUMBER,
      headSha: record().headSha,
      question: 'busy one',
      askedFrom: 'terminal',
      askedAt: T0,
    })
    assert.ok(store.claimNextTurn())
    const running = await r.run('ask', REF, '--history')
    assert.match(
      running.out,
      /asked from the terminal {2}· {2}still working \(gathering the pull request\)/,
    )
    store.setTurnStage(store.listPendingTurns()[0]?.id as number, 'writing')
    assert.match((await r.run('ask', REF, '--history')).out, /still working \(writing the answer\)/)
    store.requestTurnCancel(REPO, NUMBER, T0 + 1, store.listPendingTurns()[0]?.id)
    store.finishTurn(
      store.listPendingTurns()[0]?.id as number,
      outcome({ state: 'cancelled' }),
      T0 + 2,
    )
    assert.match((await r.run('ask', REF, '--history')).out, / {2}· {2}cancelled\n/)
  })
})

describe('prowlet ask: the daily limit', () => {
  const limited = (n: number, zone = 'UTC'): string =>
    `${CONFIG}[schedule]\ntime_zone = "${zone}"\n[limits]\nasks_per_day = ${n}\n`
  const sentence =
    "prowlet: today's limit of 2 questions is used up (asks_per_day under [limits] in config.toml); the count starts again at 2026-12-03 00:00 (UTC)\n"

  const ended = (state: 'answered' | 'failed' | 'cancelled', askedAt = T0): void => {
    const id = store.enqueueTurn({
      repo: REPO,
      number: NUMBER,
      headSha: record().headSha,
      question: 'q',
      askedFrom: 'window',
      askedAt,
    })
    assert.ok(id !== null)
    if (state === 'cancelled') {
      store.requestTurnCancel(REPO, NUMBER, askedAt, id)
      return
    }
    store.claimNextTurn()
    store.finishTurn(
      id,
      outcome(
        state === 'failed'
          ? { state, answer: null, sources: null, cannotTell: null, failure: 'timeout' }
          : {},
      ),
      askedAt + 1,
    )
  }

  it('refuses with exit 1 once the day holds that many questions, cancelled and failed ones too', async () => {
    ended('cancelled')
    ended('failed')
    const r = rig({ config: limited(2) })
    const refused = await r.run('ask', REF, 'one more')
    assert.deepEqual([refused.code, refused.out, refused.err], [1, '', sentence])
    const json = await r.run('ask', REF, 'one more', '--json')
    assert.deepEqual([json.code, json.out, json.err], [1, '', sentence])
    assert.equal(turns().length, 2)
  })

  it('counts the local day of the owner’s time zone, and nothing of the day before', async () => {
    // T0 is 09:00 on the 2nd in Los Angeles; its day began at 08:00 UTC
    const midnight = Date.parse('2026-12-02T08:00:00Z')
    ended('answered', midnight - 1)
    const r = rig({ config: limited(1, 'America/Los_Angeles') })
    serve(r, outcome())
    assert.equal((await r.run('ask', REF, 'first of the day')).code, 0)
    const refused = await r.run('ask', REF, 'second')
    assert.equal(refused.code, 1)
    assert.match(refused.err, /again at 2026-12-03 00:00 \(America\/Los_Angeles\)/)
  })

  it('takes 50 a day when the setting is absent, and has no limit when it is 0', async () => {
    for (let i = 0; i < 49; i += 1) ended('answered')
    const plain = rig({ config: CONFIG })
    serve(plain, outcome())
    assert.equal((await plain.run('ask', REF, 'the fiftieth')).code, 0)
    const refused = await rig({ config: CONFIG }).run('ask', REF, 'one more')
    assert.equal(refused.code, 1)
    assert.match(refused.err, /today's limit of 50 questions is used up/)
    const open = rig({ config: limited(0) })
    serve(open, outcome())
    assert.equal((await open.run('ask', REF, 'one more')).code, 0)
  })
})
