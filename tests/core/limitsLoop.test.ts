// The usage-limit handling around a failed run: the structured signals, the kept tail of an
// unrecognised failure, the throttle, an administrator's switch-off, and the small check that ends a
// wait. Synthetic outputs only; nothing here starts a real `claude`.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildClaudeArgs, readDenyRules } from '../../src/core/engineArgs.js'
import { parseEnvelope } from '../../src/core/envelope.js'
import {
  TAIL_CHARS,
  cleanTail,
  readSignals,
  readUnrecognised,
} from '../../src/core/limitSignals.js'
import type { ProcessPort, Ran, StartOptions } from '../../src/core/ports.js'
import { CLEAR_CHECK_PROMPT, CLEAR_CHECK_TIMEOUT_MS, runClearCheck } from '../../src/core/runner.js'
import {
  OBSERVED_FIVE_HOUR_LIMIT_1PM,
  PLAIN_429,
  SESSION_LIMIT,
  ranWith,
} from '../fixtures/usageLimit.js'

const RETRY = JSON.stringify({
  type: 'system',
  subtype: 'api_retry',
  error: 'rate_limit',
  error_status: 429,
  retry_delay_ms: 2000,
})
const OTHER_RETRY = JSON.stringify({ type: 'system', subtype: 'api_retry', error: 'server_error' })
const UNKNOWN_EVENT = JSON.stringify({ type: 'rate_limit_event', whatever: { nobody: 'knows' } })
const SECRET = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

describe('reading structured signals', () => {
  it('finds the documented api_retry rate-limit event in lines and in an array', () => {
    const lines = readSignals(`${OTHER_RETRY}\n${RETRY}\nnot json\n`)
    assert.deepEqual([lines.seen, lines.rateLimit, lines.events.length], [true, true, 2])
    const array = readSignals(`[${RETRY}, {"type":"result"}]`)
    assert.deepEqual([array.seen, array.rateLimit], [true, true])
  })
  it('sees an api_retry with another error without calling it a rate limit', () => {
    const s = readSignals(OTHER_RETRY)
    assert.deepEqual([s.seen, s.rateLimit], [true, false])
  })
  it('keeps a rate_limit_event raw and does not act on it', () => {
    const s = readSignals(UNKNOWN_EVENT)
    assert.deepEqual([s.seen, s.rateLimit], [false, false])
    assert.deepEqual(s.events, [UNKNOWN_EVENT])
  })
  it('finds nothing in a single result envelope, plain text or nothing, and bounds the events', () => {
    for (const text of [
      JSON.stringify({ type: 'result', subtype: 'success' }),
      'hello',
      '',
      '{broken',
    ]) {
      assert.deepEqual(readSignals(text), { seen: false, rateLimit: false, events: [] })
    }
    const many = Array.from({ length: 50 }, () =>
      RETRY.replace('2000', `"${'x'.repeat(5000)}"`),
    ).join('\n')
    const s = readSignals(many)
    assert.equal(s.events.length, 20)
    const parsed = parseEnvelope(ranWith({ code: 1, stdout: many }))
    assert.ok(!parsed.ok)
    if (!parsed.ok) {
      assert.equal(parsed.failure.tail?.events.length, 20)
      assert.ok(parsed.failure.tail?.events.every((e) => e.length <= 1000))
    }
  })
})

describe('throttle versus limit, from the run', () => {
  const noWording = (stdout: string, stderr = '') =>
    parseEnvelope(ranWith({ code: 1, stdout, stderr }))

  it('a rate-limit signal with no limit wording is a throttle', () => {
    const parsed = noWording(`${RETRY}\nsomething else\n`)
    assert.ok(!parsed.ok)
    if (!parsed.ok) {
      assert.equal(parsed.failure.kind, 'throttle')
      assert.equal(parsed.failure.disagree, 'signal-without-limit')
      assert.ok(parsed.failure.tail !== undefined)
    }
  })
  it('a rate-limit signal with the limit wording is a usage limit', () => {
    const parsed = noWording(`${RETRY}\n${OBSERVED_FIVE_HOUR_LIMIT_1PM}\n`)
    assert.ok(!parsed.ok)
    if (!parsed.ok) {
      assert.equal(parsed.failure.kind, 'usage-limit')
      assert.equal(parsed.failure.disagree, undefined)
      assert.equal(parsed.failure.limit?.reset?.hour, 13)
    }
  })
  it('limit wording beside an api_retry that is not a rate limit is a limit marked as disagreeing', () => {
    const parsed = noWording(`${OTHER_RETRY}\n${SESSION_LIMIT}\n`)
    assert.ok(!parsed.ok)
    if (!parsed.ok) {
      assert.equal(parsed.failure.kind, 'usage-limit')
      assert.equal(parsed.failure.disagree, 'limit-without-signal')
    }
  })
  it('limit wording alone, with no events at all, is a limit and not a disagreement', () => {
    const parsed = noWording(`${SESSION_LIMIT}\n`)
    assert.ok(!parsed.ok)
    if (!parsed.ok) assert.equal(parsed.failure.disagree, undefined)
  })
  it('an unknown rate_limit_event is kept and not acted on', () => {
    const parsed = noWording(`${UNKNOWN_EVENT}\n`)
    assert.ok(!parsed.ok)
    if (!parsed.ok) {
      assert.equal(parsed.failure.kind, 'bad-envelope')
      assert.deepEqual(parsed.failure.tail?.events, [UNKNOWN_EVENT])
    }
  })
  it('a plain 429 with no signal is an ordinary failure', () => {
    const parsed = noWording(`${PLAIN_429}\n`)
    assert.ok(!parsed.ok)
    if (!parsed.ok) assert.equal(parsed.failure.kind, 'exit-code')
  })
})

describe('the tail kept of an unrecognised failure', () => {
  it('is the last 4000 characters of stderr and of the final message, cleaned', () => {
    const text = `${'a'.repeat(9000)}END`
    const envelope = JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: text,
      session_id: 's-1',
    })
    const parsed = parseEnvelope(
      ranWith({ code: 1, stdout: envelope, stderr: `${'b'.repeat(9000)}ERR` }),
    )
    assert.ok(!parsed.ok)
    if (parsed.ok) return
    const tail = parsed.failure.tail
    assert.ok(tail)
    assert.equal(tail.stdout.length, TAIL_CHARS)
    assert.ok(tail.stdout.endsWith('END'))
    assert.equal(tail.stderr.length, TAIL_CHARS)
    assert.ok(tail.stderr.endsWith('ERR'))
    assert.equal(tail.exit, 'code 1')
    const fields = JSON.parse(tail.envelope ?? '{}') as Record<string, unknown>
    assert.deepEqual(fields, {
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: 's-1',
    })
  })
  it('takes control characters and secrets out', () => {
    assert.equal(cleanTail('a\u001b[31mb\u0007c\nd\te', 100), 'a[31mbc\nd\te')
    assert.ok(!cleanTail(`token ${SECRET} here`, 100).includes(SECRET))
  })
  it('is attached to every unrecognised kind and to a recognised limit, and to no administrator wording', () => {
    const cases: [Partial<Ran> & { code?: number }, string, boolean][] = [
      [{ code: 0, stdout: 'hello' }, 'not-json', true],
      [{ code: 1, stdout: 'boom' }, 'exit-code', true],
      [{ code: 1, stdout: '{"a":1}' }, 'bad-envelope', true],
      [
        {
          code: 1,
          stdout: JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'x' }),
        },
        'engine-error',
        true,
      ],
      [{ code: 1, stdout: `${SESSION_LIMIT}\n` }, 'usage-limit', true],
      [{ code: 1, stdout: 'disabled by your admin\n' }, 'admin-pause', false],
    ]
    for (const [over, kind, hasTail] of cases) {
      const parsed = parseEnvelope(ranWith(over))
      assert.ok(!parsed.ok)
      if (parsed.ok) continue
      assert.equal(parsed.failure.kind, kind)
      assert.equal(parsed.failure.tail !== undefined, hasTail, kind)
    }
  })
  it('redacts a token with an invisible character inside it, and drops bidi and zero-width controls', () => {
    const split = `ghp_${'A'.repeat(18)}\u200B${'A'.repeat(18)}`
    const out = cleanTail(`x ${split} y`, 500)
    assert.ok(!out.includes('ghp_A'), out)
    // Split near the prefix: stripping must come before redaction, or the whole token survives.
    const early = `ghp_AA\u200B${'A'.repeat(34)}`
    assert.equal(
      /[A-Za-z0-9_]{16,}/.test(cleanTail(`x ${early} y`, 500)),
      false,
      'no long run of token characters',
    )
    for (const ch of ['\u202E', '\u2066', '\u200F', '\u200B']) {
      assert.ok(!cleanTail(`a${ch}b`, 50).includes(ch), ch)
    }
    assert.equal(cleanTail('a\u202Eb\nc\td', 50), 'ab\nc\td')
  })
  it('redacts a token before cutting, so a token at the cut does not escape', () => {
    const text = `${'x'.repeat(190)}${SECRET}` // the 200-character cut falls inside the token
    const parsed = parseEnvelope(
      ranWith({
        code: 1,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'e',
          is_error: true,
          result: 'r',
          note: text,
        }),
      }),
    )
    assert.ok(!parsed.ok)
    if (!parsed.ok) {
      const kept = parsed.failure.tail?.envelope ?? ''
      assert.ok(!kept.includes('ghp_'), kept)
      assert.ok(!kept.includes('ghp'), kept)
    }
    const event = JSON.stringify({
      type: 'system',
      subtype: 'api_retry',
      error: 'rate_limit',
      pad: 'y'.repeat(960),
      t: SECRET,
    })
    const throttled = parseEnvelope(ranWith({ code: 1, stdout: `${event}\n` }))
    assert.ok(!throttled.ok)
    if (!throttled.ok) assert.ok(!(throttled.failure.tail?.events[0] ?? '').includes('ghp_'))
  })
  it('redacts before the 4,000-character cut, so a token at the cut is redacted whole', () => {
    const parsed = parseEnvelope(
      ranWith({ code: 1, stdout: 'boom', stderr: `${SECRET}${'y'.repeat(3990)}` }),
    )
    assert.ok(!parsed.ok)
    if (!parsed.ok) {
      const kept = parsed.failure.tail?.stderr ?? ''
      assert.ok(!kept.includes(SECRET.slice(-10)), 'no leftover half of the token')
      assert.ok(!kept.includes('ghp_'))
    }
  })
  it('turns a carriage return into a line break, so it cannot move the cursor', () => {
    assert.equal(cleanTail('one\rtwo\r\nthree', 50), 'one\ntwo\nthree')
  })
  it('keeps the raw text of a recognised usage limit, bounded and cleaned, and not of an administrator wording', () => {
    const long = `${'z'.repeat(9000)}\nreal ${SESSION_LIMIT}\u202E`
    const parsed = parseEnvelope(ranWith({ code: 1, stdout: long, stderr: `${'e'.repeat(9000)}` }))
    assert.ok(!parsed.ok)
    if (parsed.ok) return
    assert.equal(parsed.failure.kind, 'usage-limit')
    const tail = parsed.failure.tail
    assert.ok(tail)
    assert.equal(tail.stdout.length, TAIL_CHARS)
    assert.equal(tail.stderr.length, TAIL_CHARS)
    assert.ok(tail.stdout.includes(SESSION_LIMIT))
    assert.ok(!tail.stdout.includes('\u202E'))
  })
  it('cleans a stored value again when it is read', () => {
    const edited = {
      at: 1,
      job: 'acme/api#1\u001b[31m',
      kind: 'exit-code',
      tail: {
        stderr: 'bad\u001b[2Jtext\u202Eevil',
        stdout: `tok ghp_${'A'.repeat(18)}\u200B${'A'.repeat(18)}`,
        exit: 'code 1',
        envelope: null,
        events: ['{"a":"\u2066x"}'],
      },
    }
    const read = readUnrecognised(edited)
    assert.ok(read)
    const shown = JSON.stringify(read)
    for (const ch of ['\u001b', '\u202E', '\u2066', '\u200B']) assert.ok(!shown.includes(ch), ch)
    const withCr = readUnrecognised({ ...edited, tail: { ...edited.tail, stderr: 'a\rb' } })
    assert.equal(withCr?.tail.stderr, 'a\nb')
    assert.ok(!shown.includes('ghp_A'))
  })
  it('is read back only when whole', () => {
    const whole = {
      at: 1,
      job: 'acme/api#1',
      kind: 'exit-code',
      tail: { stderr: '', stdout: 'x', exit: 'code 1', envelope: null, events: [] },
    }
    assert.deepEqual(readUnrecognised(whole), whole)
    for (const bad of [
      null,
      'x',
      {},
      { ...whole, tail: null },
      { ...whole, at: 'x' },
      { ...whole, tail: { ...whole.tail, events: [1] } },
    ]) {
      assert.equal(readUnrecognised(bad), null)
    }
  })
})

describe('an administrator switch-off in a run', () => {
  it('is never read as a limit, whatever else the text says', () => {
    for (const stdout of [
      'Your organization has paused access to Claude\n',
      `${SESSION_LIMIT} (disabled by your admin)\n`,
    ]) {
      const parsed = parseEnvelope(ranWith({ code: 1, stdout }))
      assert.ok(!parsed.ok)
      if (!parsed.ok) {
        assert.equal(parsed.failure.kind, 'admin-pause')
        assert.equal(parsed.failure.limit, undefined)
      }
    }
  })
})

describe('the engine arguments for the check', () => {
  it('are the review pass arguments, with no model option', () => {
    assert.ok(
      !buildClaudeArgs({ effort: 'medium', maxBudgetUsd: 1, readDeny: [] }).includes('--model'),
    )
    assert.ok(
      !buildClaudeArgs({ effort: 'medium', maxBudgetUsd: null, readDeny: [] }).includes('--model'),
    )
  })
})

/** A stream as `--output-format stream-json --verbose` prints it: an init line, then the given lines. */
const streamOf = (...lines: object[]): string =>
  [{ type: 'system', subtype: 'init' }, ...lines].map((line) => JSON.stringify(line)).join('\n') +
  '\n'

describe('the clear check', () => {
  type Call = { file: string; args: readonly string[]; options: StartOptions }
  const make = (answer: Ran | Error) => {
    const calls: Call[] = []
    const processes: ProcessPort = {
      run: (file, args, options) => {
        calls.push({ file, args, options })
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer)
      },
    }
    const deps = {
      processes,
      env: { PATH: '/usr/bin', HOME: '/home/x', SECRET: 'no' },
      programs: { find: () => Promise.resolve('/usr/bin/claude') },
    }
    return { calls, deps }
  }
  const success = ranWith({
    code: 0,
    stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }),
  })

  it('asks for one word in 60 seconds, with the review pass arguments, the review model included', async () => {
    const { calls, deps } = make(success)
    const readDeny = readDenyRules({ home: '/home/x', checkout: '/state' })
    assert.deepEqual(await runClearCheck(deps, '/state'), { kind: 'answered' })
    assert.equal(calls.length, 1)
    const call = calls[0] as Call
    assert.equal(call.file, '/usr/bin/claude')
    assert.deepEqual(call.args, buildClaudeArgs({ effort: 'medium', maxBudgetUsd: null, readDeny }))
    const budgeted = make(success)
    await runClearCheck(budgeted.deps, '/state', undefined, 0.5)
    assert.deepEqual(
      (budgeted.calls[0] as Call).args,
      buildClaudeArgs({ effort: 'medium', maxBudgetUsd: 0.5, readDeny }),
    )
    assert.ok((budgeted.calls[0] as Call).args.includes('--max-budget-usd'))
    assert.ok(!call.args.includes('--max-budget-usd'), 'no budget configured: none passed')
    assert.ok(!call.args.includes('--model'), 'no review model set: none passed')
    const modelled = make(success)
    await runClearCheck(modelled.deps, '/state', undefined, null, 'opus[1m]')
    assert.deepEqual(
      (modelled.calls[0] as Call).args,
      buildClaudeArgs({ effort: 'medium', maxBudgetUsd: null, model: 'opus[1m]', readDeny }),
    )
    const args = (modelled.calls[0] as Call).args
    assert.equal(args[args.indexOf('--model') + 1], 'opus[1m]')
    assert.equal(call.options.stdin, CLEAR_CHECK_PROMPT)
    assert.equal(CLEAR_CHECK_PROMPT, 'Reply with the single word: ok')
    assert.equal(call.options.timeoutMs, CLEAR_CHECK_TIMEOUT_MS)
    assert.equal(CLEAR_CHECK_TIMEOUT_MS, 60_000)
    assert.equal(call.options.cwd, '/state')
    assert.equal(call.options.group, true)
    assert.equal(call.options.endAtCap, true)
    assert.equal(call.options.env['SECRET'], undefined, 'only the allow-listed environment')
  })
  it('passes the stop signal to the process', async () => {
    const { calls, deps } = make(success)
    const stop = new AbortController()
    await runClearCheck(deps, '/state', stop.signal)
    assert.equal((calls[0] as Call).options.signal, stop.signal)
  })
  it('reports a usage limit as limited, with what it said', async () => {
    const { deps } = make(
      ranWith({
        code: 1,
        stdout: `${streamOf({ type: 'result', subtype: 'success', is_error: true, result: OBSERVED_FIVE_HOUR_LIMIT_1PM })}\n`,
      }),
    )
    const result = await runClearCheck(deps, '/state')
    assert.equal(result.kind, 'limited')
    if (result.kind === 'limited') assert.equal(result.hit.reset?.hour, 13)
  })
  describe('reads the stream the review arguments ask for', () => {
    const answered = [
      { type: 'result', subtype: 'success', is_error: false, result: 'ok' },
    ] as const
    it('counts a stream-shaped success as answered', async () => {
      const { deps } = make(ranWith({ code: 0, stdout: streamOf(...answered) }))
      assert.deepEqual(await runClearCheck(deps, '/state'), { kind: 'answered' })
    })
    it('counts a stream-shaped budget stop as answered', async () => {
      const stop = { type: 'result', subtype: 'error_max_budget_usd', is_error: true }
      for (const code of [0, 1]) {
        const { deps } = make(ranWith({ code, stdout: streamOf(stop) }))
        assert.deepEqual(await runClearCheck(deps, '/state', undefined, 0.01), {
          kind: 'answered',
        })
      }
    })
    it('reports a stream-shaped usage limit as limited', async () => {
      const limit = {
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: OBSERVED_FIVE_HOUR_LIMIT_1PM,
      }
      const { deps } = make(ranWith({ code: 1, stdout: streamOf(limit) }))
      assert.equal((await runClearCheck(deps, '/state')).kind, 'limited')
      const inSystemLine = { type: 'system', subtype: 'x', message: OBSERVED_FIVE_HOUR_LIMIT_1PM }
      const bare = { type: 'result', subtype: 'success', is_error: true, result: 'stopped' }
      const other = make(ranWith({ code: 1, stdout: streamOf(inSystemLine, bare) }))
      assert.equal((await runClearCheck(other.deps, '/state')).kind, 'limited')
    })
    it('reports any other stream-shaped failure as failed', async () => {
      const boom = {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        result: 'boom',
      }
      for (const [code, stdout] of [
        [1, streamOf(boom)],
        [1, streamOf({ type: 'system', subtype: 'init' })],
        [0, streamOf({ type: 'system', subtype: 'init' })],
        [1, streamOf({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }, boom)],
      ] as const) {
        const { deps } = make(ranWith({ code, stdout }))
        assert.deepEqual(await runClearCheck(deps, '/state'), { kind: 'failed' })
      }
    })
  })
  it('counts a result that stopped on the spending cap as answered: the seat did answer', async () => {
    for (const code of [0, 1]) {
      const { deps } = make(
        ranWith({
          code,
          stdout: JSON.stringify({
            type: 'result',
            subtype: 'error_max_budget_usd',
            is_error: true,
          }),
        }),
      )
      assert.deepEqual(await runClearCheck(deps, '/state', undefined, 0.01), { kind: 'answered' })
    }
  })
  it('still reports an engine error that is not a budget stop as failed', async () => {
    const { deps } = make(
      ranWith({
        code: 1,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: 'boom',
        }),
      }),
    )
    assert.deepEqual(await runClearCheck(deps, '/state'), { kind: 'failed' })
  })
  it('reports every other outcome as failed', async () => {
    const failures: (Ran | Error)[] = [
      ranWith({ code: 1, stdout: 'boom' }),
      ranWith({ code: 1, stdout: `${RETRY}\n` }),
      ranWith({ code: 1, stdout: 'disabled by your admin\n' }),
      ranWith({ code: 0, timedOut: true }),
      new Error('spawn'),
    ]
    for (const answer of failures) {
      const { deps } = make(answer)
      assert.deepEqual(await runClearCheck(deps, '/state'), { kind: 'failed' })
    }
    const missing = { ...make(success).deps, programs: { find: () => Promise.resolve(undefined) } }
    assert.deepEqual(await runClearCheck(missing, '/state'), { kind: 'failed' })
  })
})
