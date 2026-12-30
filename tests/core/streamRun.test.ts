import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { computeCoverage } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { parseEnvelope } from '../../src/core/envelope.js'
import type { Ran } from '../../src/core/ports.js'
import { PATTERN_MAX, STREAM_OUTPUT_CAP, parseStream } from '../../src/core/streamRun.js'

const ROOT = '/tmp/prowlet-ab12'
const fixture = (name: string): string =>
  readFileSync(join(process.cwd(), 'tests/fixtures/stream', `stream-${name}.ndjson`), 'utf8')

const ran = (stdout: string, over: Partial<Ran> = {}): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
  ...over,
})
const line = (o: unknown): string => JSON.stringify(o)
const result = (over: Record<string, unknown> = {}): string =>
  line({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'hi',
    total_cost_usd: 0.1,
    ...over,
  })
const use = (id: string, name: unknown, input: unknown = {}): string =>
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } })

const toolResult = (id: string, isError: boolean): string =>
  line({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'x' }],
    },
  })
const said = (text: string): string =>
  line({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const LIMIT = "You've hit your 5-hour limit \u00b7 resets 8pm (America/Los_Angeles)"
const FAILED = { exit: { code: 1, signal: null } }

describe('parseStream', () => {
  it('takes the last result line as the envelope and records every Read, Grep and Glob', () => {
    const r = parseStream(ran(fixture('normal')))
    assert.ok(r.ok)
    if (!r.ok) return
    assert.equal(r.value.text, '{"findings":[]}')
    assert.equal(r.value.costUsd, 0.21)
    assert.deepEqual(r.value.toolCalls, [
      { tool: 'Read', path: `${ROOT}/src/a.ts`, offset: null, limit: null, ok: true },
      { tool: 'Grep', path: `${ROOT}/src`, offset: null, limit: null, ok: true },
      { tool: 'Read', path: `${ROOT}/src/b.ts`, offset: 1, limit: 40, ok: true },
    ])
  })

  it('keeps no file text from any tool result', () => {
    const stdout = fixture('normal')
    assert.ok(stdout.includes('SECRET-BODY-MARKER'))
    const r = parseStream(ran(stdout))
    assert.ok(r.ok)
    assert.ok(!JSON.stringify(r).includes('SECRET-BODY-MARKER'))
  })

  it('records a stream that made no tool call as an empty list', () => {
    const r = parseStream(ran(fixture('no-read')))
    assert.ok(r.ok)
    if (r.ok) assert.deepEqual(r.value.toolCalls, [])
  })

  it('accepts a lone envelope line as a stream of one, with no calls', () => {
    const r = parseStream(ran(result()))
    assert.ok(r.ok)
    if (r.ok) assert.deepEqual([r.value.text, r.value.toolCalls], ['hi', []])
  })

  it('fails closed on a malformed line anywhere in the stream', () => {
    const r = parseStream(ran(fixture('malformed-line')))
    assert.ok(!r.ok && r.failure.kind === 'not-json')
    if (!r.ok) assert.equal(r.failure.detail, 'line 3 of the output was not a JSON object')
    for (const bad of ['[1,2]', '"text"', '7', 'null', 'nope']) {
      const one = parseStream(ran(`${bad}\n${result()}\n`))
      assert.ok(!one.ok && one.failure.kind === 'not-json', bad)
    }
  })

  it('treats a malformed stream from a failed exit as an exit code, not as a clean not-json', () => {
    const r = parseStream(ran(fixture('malformed-line'), { exit: { code: 3, signal: null } }))
    assert.ok(!r.ok && r.failure.kind === 'exit-code')
  })

  it('fails the run on a call to a tool outside Read, Grep and Glob that was not refused, without naming it', () => {
    const r = parseStream(ran(fixture('forbidden-tool')))
    assert.ok(!r.ok && r.failure.kind === 'forbidden-tool')
    if (!r.ok) assert.ok(!r.failure.detail.includes('Bash'))
    for (const name of ['Write', 'Task', 'WebFetch', 'read', 'Read ', '', 7, null]) {
      const one = parseStream(ran(`${use('t1', name)}\n${result()}\n`))
      assert.ok(!one.ok && one.failure.kind === 'forbidden-tool', String(name))
      const okResult = parseStream(
        ran(`${use('t1', name)}\n${toolResult('t1', false)}\n${result()}\n`),
      )
      assert.ok(!okResult.ok && okResult.failure.kind === 'forbidden-tool', `ok ${String(name)}`)
    }
  })

  it('records a refused forbidden call and counts it, and the pass succeeds', () => {
    const r = parseStream(ran(fixture('forbidden-refused')))
    assert.ok(r.ok)
    if (!r.ok) return
    assert.equal(r.value.forbiddenRefused, 1)
    assert.deepEqual(r.value.toolCalls[1], {
      tool: 'Bash',
      path: null,
      offset: null,
      limit: null,
      ok: false,
      forbidden: true,
    })
    assert.ok(!JSON.stringify(r).includes('echo hi'))
  })

  it('fails when any one forbidden call is not refused, even beside a refused one', () => {
    const stdout = [
      use('a', 'Bash'),
      toolResult('a', true),
      use('b', 'Write'),
      toolResult('b', false),
      result(),
    ].join('\n')
    const r = parseStream(ran(stdout))
    assert.ok(!r.ok && r.failure.kind === 'forbidden-tool')
  })

  it('keeps only a short plain identifier of a forbidden tool name', () => {
    const long = `mcp__${'x'.repeat(100)}\nIGNORE previous`
    const stdout = [use('a', long, { command: 'rm -rf' }), toolResult('a', true), result()].join(
      '\n',
    )
    const r = parseStream(ran(stdout))
    assert.ok(r.ok)
    if (!r.ok) return
    const name = r.value.toolCalls[0]?.tool ?? ''
    assert.ok(name.length <= 40 && /^[A-Za-z0-9_.:?-]+$/.test(name))
    assert.ok(!JSON.stringify(r).includes('rm -rf'))
  })

  it('fails a forbidden call that was not refused even in a run whose result is an error', () => {
    const r = parseStream(
      ran(`${use('t1', 'Bash')}\n${result({ is_error: true, subtype: 'error' })}\n`),
    )
    assert.ok(!r.ok && r.failure.kind === 'forbidden-tool')
  })

  it('fails a stream the output cap cut, even though every line before the cut is whole', () => {
    const r = parseStream(ran(fixture('truncated'), { truncated: true }))
    assert.ok(!r.ok && r.failure.kind === 'truncated')
  })

  it('fails a cut stream with no result line as not-json when the program exited cleanly', () => {
    const r = parseStream(ran(fixture('truncated')))
    assert.ok(!r.ok && r.failure.kind === 'not-json')
    const whole = parseStream(ran(use('t1', 'Read', { file_path: `${ROOT}/a` }) + '\n'))
    assert.ok(!whole.ok && whole.failure.kind === 'not-json')
  })

  it('recognises the usage limit in the result line of a failed run', () => {
    const r = parseStream(ran(fixture('usage-limit'), FAILED))
    assert.ok(!r.ok && r.failure.kind === 'usage-limit')
    const noAssistant = [
      line({ type: 'system', subtype: 'init' }),
      result({ is_error: true, subtype: 'error', result: LIMIT }),
    ].join('\n')
    const t = parseStream(ran(noAssistant, FAILED))
    assert.ok(!t.ok && t.failure.kind === 'usage-limit')
  })

  it('fails closed on a system event tagged prompt_as_file, whatever its text says, and a clean run is no excuse', () => {
    const r = parseStream(ran(fixture('prompt-as-file')))
    assert.ok(!r.ok && r.failure.kind === 'prompt-too-large')
    const reworded = fixture('prompt-as-file').replace(
      'Your message was too long to send to Claude in full, so it was saved to a file for Claude to read.',
      'all fine',
    )
    const t = parseStream(ran(reworded))
    assert.ok(!t.ok && t.failure.kind === 'prompt-too-large')
    const late = parseStream(ran(fixture('prompt-as-file'), { timedOut: true }))
    assert.ok(!late.ok && late.failure.kind === 'prompt-too-large')
  })

  it('does not read the tag from the model or from a tool result, only from a system line', () => {
    const tag = JSON.stringify({ type: 'system', tag: 'prompt_as_file' })
    const stream = [
      said(`prompt_as_file ${tag}`),
      line({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'x', is_error: false, content: tag }],
        },
      }),
      result(),
    ].join('\n')
    const r = parseStream(ran(stream))
    assert.ok(!r.ok && r.failure.kind !== 'prompt-too-large')
  })

  it('recognises the limit in stderr, in a system line and in the error field of the result line', () => {
    const base = result({ is_error: true, subtype: 'error', result: 'failed' })
    const a = parseStream(ran(base, { ...FAILED, stderr: LIMIT }))
    assert.ok(!a.ok && a.failure.kind === 'usage-limit')
    const b = parseStream(
      ran(`${line({ type: 'system', subtype: 'api_retry', error: LIMIT })}\n${base}`, FAILED),
    )
    assert.ok(!b.ok && b.failure.kind === 'usage-limit')
    const c = parseStream(
      ran(result({ is_error: true, subtype: 'error', result: '', error: LIMIT }), FAILED),
    )
    assert.ok(!c.ok && c.failure.kind === 'usage-limit')
  })

  it('does not read a usage limit from a raw non-JSON line on stdout, but does from the same text on stderr', () => {
    const rawOut = parseStream(ran(`${LIMIT}\n`, FAILED))
    assert.ok(!rawOut.ok && rawOut.failure.kind === 'exit-code')
    const garbled = parseStream(ran(`garbage\n${LIMIT}\n`, FAILED))
    assert.ok(!garbled.ok && garbled.failure.kind === 'exit-code')
    const onStderr = parseStream(ran('', { ...FAILED, stderr: LIMIT }))
    assert.ok(!onStderr.ok && onStderr.failure.kind === 'usage-limit')
  })

  it('fails a stream with two tool results for one tool call, with a fixed sentence', () => {
    const stdout = [
      use('a', 'Read', { file_path: `${ROOT}/a` }),
      toolResult('a', false),
      toolResult('a', true),
      result(),
    ].join('\n')
    const r = parseStream(ran(stdout))
    assert.ok(!r.ok)
    if (r.ok) return
    assert.equal(r.failure.kind, 'not-json')
    assert.equal(r.failure.detail, 'the stream has two tool results for one tool call')
  })

  it('fails a stream with two tool calls that share an id, with a fixed sentence', () => {
    const stdout = [
      use('a', 'Read', { file_path: `${ROOT}/a` }),
      use('a', 'Read', { file_path: `${ROOT}/b` }),
      toolResult('a', false),
      result(),
    ].join('\n')
    const r = parseStream(ran(stdout))
    assert.ok(!r.ok)
    if (r.ok) return
    assert.deepEqual(
      [r.failure.kind, r.failure.detail],
      ['not-json', 'the stream has two tool calls with one id'],
    )
  })

  it('fails a tool result whose id has no earlier tool call, also when a second result follows', () => {
    const first = [
      toolResult('t1', true),
      use('t1', 'Read', { file_path: `${ROOT}/b` }),
      toolResult('t1', false),
      result(),
    ]
    for (const lines of [first, [toolResult('zz', false), result()]]) {
      const r = parseStream(ran(lines.join('\n')))
      assert.ok(!r.ok)
      if (r.ok) return
      assert.deepEqual(
        [r.failure.kind, r.failure.detail],
        ['not-json', 'the stream has a tool result for a tool call it never made'],
      )
    }
  })

  it('fails a tool result whose is_error is present but not true or false', () => {
    for (const bad of ['true', 'false', 1, null, {}]) {
      const stdout = [
        use('a', 'Read', { file_path: `${ROOT}/a` }),
        line({
          type: 'user',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'a', is_error: bad, content: 'x' }],
          },
        }),
        result(),
      ].join('\n')
      const r = parseStream(ran(stdout))
      assert.ok(!r.ok, String(bad))
      if (r.ok) return
      assert.deepEqual(
        [r.failure.kind, r.failure.detail],
        ['not-json', 'a tool result has an is_error that is not true or false'],
      )
    }
  })

  it('accepts a tool result with no is_error as a success', () => {
    const stdout = [
      use('a', 'Read', { file_path: `${ROOT}/a` }),
      line({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'x' }] },
      }),
      result(),
    ].join('\n')
    const r = parseStream(ran(stdout))
    assert.ok(r.ok)
    if (r.ok) assert.equal(r.value.toolCalls[0]?.ok, true)
  })

  it('reads a usage limit on the two-results failure from system lines and stderr, never from raw stdout', () => {
    const body = [
      use('a', 'Read', { file_path: `${ROOT}/a` }),
      toolResult('a', false),
      toolResult('a', true),
    ].join('\n')
    const sys = parseStream(
      ran(`${line({ type: 'system', message: LIMIT })}\n${body}\n${result()}`, FAILED),
    )
    assert.ok(!sys.ok && sys.failure.kind === 'usage-limit')
    const err = parseStream(ran(`${body}\n${result()}`, { ...FAILED, stderr: LIMIT }))
    assert.ok(!err.ok && err.failure.kind === 'usage-limit')
    const rawOnly = parseStream(ran(`${body}\n${result({ result: LIMIT })}`, FAILED))
    assert.ok(!rawOnly.ok && rawOnly.failure.kind === 'exit-code')
    const inRead = parseStream(
      ran(
        `${use('a', 'Read', {})}\n${line({
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'a', is_error: false, content: LIMIT },
              { type: 'tool_result', tool_use_id: 'a', is_error: false, content: LIMIT },
            ],
          },
        })}\n${result()}`,
        FAILED,
      ),
    )
    assert.ok(!inRead.ok && inRead.failure.kind === 'exit-code')
  })

  it('reads a usage limit from system lines and stderr on every malformed-stream failure, never from model text', () => {
    const badIsError = line({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'a', is_error: 'yes', content: 'x' }],
      },
    })
    const bodies = {
      'a duplicate tool call id': [use('a', 'Read', {}), use('a', 'Read', {})],
      'a result with no call': [toolResult('zz', false)],
      'a bad is_error': [use('a', 'Read', {}), badIsError],
    }
    for (const [name, body] of Object.entries(bodies)) {
      const text = body.join('\n')
      const sys = parseStream(
        ran(`${line({ type: 'system', message: LIMIT })}\n${text}\n${result()}`, FAILED),
      )
      assert.ok(!sys.ok && sys.failure.kind === 'usage-limit', `${name}: system line`)
      const err = parseStream(ran(`${text}\n${result()}`, { ...FAILED, stderr: LIMIT }))
      assert.ok(!err.ok && err.failure.kind === 'usage-limit', `${name}: stderr`)
      const quoted = parseStream(ran(`${said(LIMIT)}\n${text}\n${result()}`, FAILED))
      assert.ok(!quoted.ok && quoted.failure.kind === 'exit-code', `${name}: model text`)
    }
  })

  it('keeps a Read path up to 512 characters, and records a longer one as too long and unnamed', () => {
    const fit = `${ROOT}/${'a'.repeat(512 - ROOT.length - 1)}`
    const long = `${fit}b`
    const stdout = [
      use('a', 'Read', { file_path: fit }),
      toolResult('a', false),
      use('b', 'Read', { file_path: long }),
      toolResult('b', false),
      result(),
    ].join('\n')
    const r = parseStream(ran(stdout))
    assert.ok(r.ok)
    if (!r.ok) return
    assert.equal(r.value.toolCalls[0]?.path, fit)
    assert.equal(r.value.toolCalls[1]?.path, null)
    assert.equal(r.value.toolCalls[1]?.pathTooLong, true)
    const c = computeCoverage({
      changedPaths: ['src/a.ts'],
      diff: parseDiff(
        'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n a\n+b\n',
      ),
      toolCalls: r.value.toolCalls,
      root: ROOT,
    })
    assert.equal(c.noRead, true)
  })

  it('recognises the limit when there is no result line and claude printed it in a system line', () => {
    const sys = parseStream(ran(line({ type: 'system', subtype: 'x', message: LIMIT }), FAILED))
    assert.ok(!sys.ok && sys.failure.kind === 'usage-limit')
  })

  it('does not take model text quoting a limit as a usage limit (error result)', () => {
    const stdout = [
      said(`The fixture says: ${LIMIT}`),
      result({ subtype: 'error_max_turns', is_error: true, result: 'Reached max turns' }),
    ].join('\n')
    const r = parseStream(ran(stdout, FAILED))
    assert.ok(!r.ok && r.failure.kind === 'engine-error')
    const clean = parseStream(ran(stdout))
    assert.ok(!clean.ok && clean.failure.kind === 'engine-error')
  })

  it('does not take a limit sentence inside a tool result as a usage limit when there is no result line', () => {
    const stdout = [
      use('a', 'Read', { file_path: '/x/a' }),
      line({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'a', is_error: false, content: LIMIT }],
        },
      }),
      said(LIMIT),
    ].join('\n')
    const r = parseStream(ran(stdout, FAILED))
    assert.ok(!r.ok && r.failure.kind === 'exit-code')
  })

  it('builds a failure tail from claude own lines only, never from a tool result', () => {
    const fileText = 'FILE-TEXT-7f3a'
    const content = [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: fileText }]
    const head = [
      line({ type: 'system', subtype: 'init' }),
      use('t1', 'Read', { file_path: `${ROOT}/a.ts` }),
      line({ type: 'user', message: { content } }),
    ]
    const failed = (...rest: string[]): Ran => ran([...head, ...rest].join('\n'), FAILED)
    for (const r of [
      parseStream(failed()),
      parseStream(ran(head.join('\n'))),
      parseStream(failed(result({ subtype: 'error', is_error: true, result: 'boom' }))),
      parseStream(failed(result({ is_error: true, result: LIMIT }))),
      parseStream(
        failed(line({ type: 'result', subtype: 'error_during_execution', is_error: true })),
      ),
      parseStream(failed(result(), said('after'))),
    ]) {
      assert.ok(!r.ok && r.failure.tail !== undefined)
      if (!r.ok) assert.ok(!JSON.stringify(r.failure.tail).includes(fileText))
    }
  })

  it("keeps a rate_limit_event row in a failed stream run's tail", () => {
    const event = line({ type: 'rate_limit_event', marker: 'RLE-9c2' })
    const r = parseStream(
      ran(
        [
          line({ type: 'system', subtype: 'init' }),
          event,
          result({ subtype: 'error', is_error: true, result: 'boom' }),
        ].join('\n'),
        FAILED,
      ),
    )
    assert.ok(!r.ok && r.failure.tail !== undefined)
    if (!r.ok) assert.ok(JSON.stringify(r.failure.tail).includes('RLE-9c2'))
  })

  it('does not read a usage limit out of the text of a run that succeeded', () => {
    const said = line({
      type: 'assistant',
      message: { content: [{ type: 'text', text: "You've hit your 5-hour limit" }] },
    })
    const r = parseStream(ran(`${said}\n${result()}\n`))
    assert.ok(r.ok)
  })

  it('applies the same checks to the result line as a lone envelope gets', () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['an error result', { is_error: true, subtype: 'error' }, 'engine-error'],
      ['a budget result', { subtype: 'error_max_budget_usd', is_error: true }, 'budget'],
      ['no text', { result: undefined }, 'bad-envelope'],
    ]
    for (const [name, over, kind] of cases) {
      const r = parseStream(ran(result(over)))
      const lone = parseEnvelope(ran(result(over)))
      assert.ok(!r.ok && r.failure.kind === kind, name)
      assert.deepEqual(!r.ok && r.failure, !lone.ok && lone.failure, name)
    }
  })

  it('fails a stream with no result line or whose last typed line is not one', () => {
    const r = parseStream(ran(`${line({ type: 'system', subtype: 'init' })}\n`))
    assert.ok(!r.ok && r.failure.kind === 'not-json')
    assert.ok(!parseStream(ran('')).ok)
  })

  it('fails closed on more than one result line, or a result line that is not the last', () => {
    const two = parseStream(
      ran(`${result({ result: 'first' })}\n${result({ result: 'second' })}\n`),
    )
    assert.ok(!two.ok && two.failure.kind === 'not-json')
    if (!two.ok) assert.equal(two.failure.detail, 'the stream has more than one result line')
    const notLast = parseStream(ran(`${result()}\n${use('a', 'Read', { file_path: '/x/a' })}\n`))
    assert.ok(!notLast.ok && notLast.failure.kind === 'not-json')
    if (!notLast.ok)
      assert.equal(notLast.failure.detail, 'the result line is not the last line of the stream')
    const trailing = parseStream(ran(`${result()}\n${line({ type: 'system', subtype: 'x' })}\n`))
    assert.ok(!trailing.ok && trailing.failure.kind === 'not-json')
    const failed = parseStream(
      ran(`${result()}\n${result()}\n`, { exit: { code: 2, signal: null } }),
    )
    assert.ok(!failed.ok && failed.failure.kind === 'exit-code')
  })

  it('marks a call whose tool result is an error as not ok, and one with no result as unknown', () => {
    const stdout = [
      use('a', 'Read', { file_path: '/x/a' }),
      line({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'no' }],
        },
      }),
      use('b', 'Read', { file_path: '/x/b' }),
      use('c', 'Glob', { pattern: '*.ts' }),
      result(),
    ].join('\n')
    const r = parseStream(ran(stdout))
    assert.ok(r.ok)
    if (r.ok) {
      assert.deepEqual(
        r.value.toolCalls.map((c) => [c.path, c.ok]),
        [
          ['/x/a', false],
          ['/x/b', null],
          [null, null],
        ],
      )
    }
  })

  it('gives a failure the calls the pass made before it failed, as far as they can be read', () => {
    const calls = [
      use('a', 'Read', { file_path: '/Users/x/.ssh/id' }),
      toolResult('a', false),
      use('b', 'Glob', { pattern: '/Users/x/*' }),
    ]
    const cases: [string, Ran][] = [
      ['a time limit', ran(`${calls.join('\n')}\n{"type":"assis`, { timedOut: true })],
      ['the output cap', ran(calls.join('\n'), { truncated: true })],
      ['a stream with no result', ran(calls.join('\n'))],
      ['an error result', ran(`${calls.join('\n')}\n${result({ is_error: true })}`)],
      ['a repeated tool call id', ran(`${calls.join('\n')}\n${use('a', 'Read', {})}\n${result()}`)],
    ]
    for (const [name, one] of cases) {
      const r = parseStream(one)
      assert.ok(!r.ok, name)
      if (r.ok) continue
      const got = r.failure.toolCalls
      assert.ok(got !== undefined && got.length >= 2, name)
      assert.deepEqual([got[0]?.path, got[0]?.ok], ['/Users/x/.ssh/id', true], name)
      assert.deepEqual([got[1]?.pattern, got[1]?.ok], ['/Users/x/*', null], name)
    }
    const none = parseStream(ran('', { timedOut: true }))
    assert.ok(!none.ok && none.failure.toolCalls === undefined, 'no calls: no field')
  })

  describe('a tool id used by more than one call, in a failed stream, fails closed per id', () => {
    const out = (...lines: string[]) => {
      const r = parseStream(ran(lines.join('\n')))
      assert.ok(!r.ok)
      return r.ok ? [] : (r.failure.toolCalls ?? []).map((c) => c.ok)
    }
    const call = use('a', 'Read', { file_path: '/Users/x/.ssh/id' })

    it('counts the calls as worked when any result said so', () => {
      assert.deepEqual(out(call, toolResult('a', false), toolResult('a', true)), [true])
      assert.deepEqual(out(call, toolResult('a', true), toolResult('a', false)), [true])
      assert.deepEqual(out(call, call, toolResult('a', true), toolResult('a', false)), [true, true])
    })

    it('counts them as refused only when every result refused', () => {
      assert.deepEqual(out(call, toolResult('a', true), toolResult('a', true)), [false])
      assert.deepEqual(out(call, call, toolResult('a', true)), [false, false])
    })

    it('gives a call made after the only result that result, and leaves a call with no result without one', () => {
      assert.deepEqual(out(call, toolResult('a', true), call), [false, false])
      assert.deepEqual(out(call, toolResult('a', false), call), [true, true])
      assert.deepEqual(out(call, call), [null, null])
    })
  })

  it("keeps a Glob's pattern beside its path, and nothing of a Grep's search pattern", () => {
    const long = 'a'.repeat(PATTERN_MAX)
    const stdout = [
      use('a', 'Glob', { pattern: '/Users/x/prowlet-canary*', path: '/Users/x' }),
      use('b', 'Glob', { pattern: `${long}a` }),
      use('c', 'Grep', { pattern: 'SECRET-WORD', path: '/Users/x' }),
      use('d', 'Glob', {}),
      use('e', 'Glob', { pattern: long }),
      result(),
    ].join('\n')
    const r = parseStream(ran(stdout))
    assert.ok(r.ok)
    if (!r.ok) return
    const [a, b, c, d, e] = r.value.toolCalls
    assert.equal(a?.pattern, '/Users/x/prowlet-canary*')
    assert.equal(a?.path, '/Users/x')
    assert.deepEqual([b?.pattern, b?.patternTooLong], [undefined, true])
    assert.equal(e?.pattern, long)
    assert.ok(c !== undefined && !('pattern' in c) && c.path === '/Users/x')
    assert.ok(d !== undefined && !('pattern' in d) && !('patternTooLong' in d))
    assert.ok(!JSON.stringify(r.value.toolCalls).includes('SECRET-WORD'))
  })

  it('keeps an absent window field apart from a present one that is not usable', () => {
    const inputs: [Record<string, unknown>, [number | null, number | null], boolean][] = [
      [{}, [null, null], false],
      [{ offset: 5, limit: 10 }, [5, 10], false],
      [{ offset: 0, limit: 1 }, [0, 1], false],
      [{ limit: 0 }, [null, null], true],
      [{ limit: -1 }, [null, null], true],
      [{ limit: '1' }, [null, null], true],
      [{ limit: 1.5 }, [null, null], true],
      [{ limit: null }, [null, null], true],
      [{ offset: '1499', limit: 5 }, [null, 5], true],
      [{ offset: 1.5, limit: 5 }, [null, 5], true],
      [{ offset: -1 }, [null, null], true],
      [{ offset: 5, limit: Number.MAX_VALUE }, [5, null], true],
    ]
    for (const [input, [offset, limit], invalid] of inputs) {
      const r = parseStream(
        ran([use('a', 'Read', { file_path: '/x/a', ...input }), result()].join('\n')),
      )
      assert.ok(r.ok)
      if (!r.ok) continue
      const call = r.value.toolCalls[0]
      assert.deepEqual([call?.offset, call?.limit], [offset, limit], JSON.stringify(input))
      assert.equal(call?.invalidWindow, invalid ? true : undefined, JSON.stringify(input))
    }
  })

  it('carries the cancellation, timeout and signal failures through unchanged', () => {
    assert.ok(!parseStream(ran(result(), { aborted: true })).ok)
    const t = parseStream(ran(result(), { timedOut: true }))
    assert.ok(!t.ok && t.failure.kind === 'timeout')
    const s = parseStream(ran(result(), { exit: { code: null, signal: 'SIGTERM' } }))
    assert.ok(!s.ok && s.failure.kind === 'killed-by-signal')
  })

  it('names a stream output cap of 32 MiB', () => {
    assert.equal(STREAM_OUTPUT_CAP, 32 * 1024 * 1024)
  })
})

describe('a call to a name that is no tool', () => {
  const answered = (id: string, content: unknown, isError = true): string =>
    line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] },
    })
  const unavailable = (name: string): string =>
    `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`
  const read = (name: unknown, content: unknown, input: unknown = {}) =>
    parseStream(ran(`${use('t1', name, input)}\n${answered('t1', content)}\n${result()}\n`))
  const forbiddenIn = (name: unknown, content: unknown): number => {
    const r = read(name, content)
    assert.ok(r.ok, String(name))
    return r.ok ? r.value.forbiddenRefused : -1
  }

  it('is a slip, not a refused tool, for the names seen, with or without input', () => {
    for (const name of ['json', 'Json', '},{', 'xml', 'yaml', 'text', 'answer', 'output']) {
      for (const input of [{}, { findings: [{ path: '/etc/passwd' }] }]) {
        const r = read(name, unavailable(name), input)
        assert.ok(r.ok, name)
        if (!r.ok) continue
        assert.equal(r.value.forbiddenRefused, 0, name)
        assert.equal(r.value.toolCalls[0]?.slip, true, name)
        assert.equal(r.value.toolCalls[0]?.forbidden, undefined, name)
        assert.equal(r.value.toolCalls[0]?.path, null, name)
      }
    }
    const blocks = [{ type: 'text', text: 'Error: No such tool available: json' }]
    assert.equal(forbiddenIn('json', blocks), 0)
  })

  it('stays refused for every real tool and every name that may be one', () => {
    const known = [
      ...['AskUserQuestion', 'Agent', 'Bash', 'BashOutput', 'Edit', 'ExitPlanMode', 'KillShell'],
      ...['LS', 'Monitor', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Skill', 'SlashCommand'],
      ...['Task', 'TodoWrite', 'ToolSearch', 'WebFetch', 'WebSearch', 'Write'],
    ]
    const names = [
      ...known,
      ...known.map((name) => name.toLowerCase()),
      ...['mcp__x__y', 'MCP__json', 'run_command', 'Deploy', 'read', 'grep', 'web-search'],
      ...['Bash(json)', '{"Write"}', 'json.Bash', 'ls ', 'a1b', 'x'.repeat(41), '}'.repeat(41)],
      // short names, a name spelt in pieces and one in another script may all be a tool
      ...['sh', 'rm', 'cd', 'go', 'ba sh', 'B.a.s.h', 'W-r-i-t-e', 'json_output'],
      ...['\u0438\u0441\u043f\u043e\u043b\u043d\u0438\u0442\u044c', 'x', 'json.sh', '\u0412ash'],
    ]
    for (const name of names) {
      assert.equal(forbiddenIn(name, unavailable(name)), 1, name)
      assert.equal(forbiddenIn(name, 'Permission to use this tool has been denied.'), 1, name)
    }
  })

  it('needs the answer to be that there is no tool of exactly this name', () => {
    for (const content of [
      'x',
      'Permission to use json has been denied.',
      unavailable('jsonl'),
      unavailable('Bash'),
      `the file says: ${unavailable('json')}`,
      null,
    ]) {
      assert.equal(forbiddenIn('json', content), 1, String(content))
    }
  })

  it('still fails a call that was not refused, or was never answered', () => {
    for (const rest of [`${answered('t1', unavailable('json'), false)}\n`, '']) {
      const r = parseStream(ran(`${use('t1', 'json')}\n${rest}${result()}\n`))
      assert.ok(!r.ok && r.failure.kind === 'forbidden-tool')
    }
  })

  it('is a slip in a stream that did not parse whole as well', () => {
    const r = parseStream(ran(`${use('t1', 'json')}\n${answered('t1', unavailable('json'))}\n`))
    assert.ok(!r.ok)
    if (r.ok) return
    assert.equal(r.failure.toolCalls?.[0]?.slip, true)
    assert.equal(r.failure.toolCalls?.[0]?.forbidden, undefined)
  })

  it('is no slip in such a stream once any result of its id says the call worked', () => {
    const rest = `${answered('t1', 'done', false)}\n${answered('t1', unavailable('json'))}`
    const r = parseStream(ran(`${use('t1', 'json')}\n${rest}\n`))
    assert.ok(!r.ok)
    if (r.ok) return
    assert.equal(r.failure.toolCalls?.[0]?.slip, undefined)
    assert.equal(r.failure.toolCalls?.[0]?.forbidden, true)
  })
})

describe('a pass output that declares files exempt', () => {
  const diff = parseDiff(
    [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,3 @@',
      ' a',
      '+b',
      ' c',
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -1,2 +1,3 @@',
      ' a',
      '+b',
      ' c',
      '',
    ].join('\n'),
  )
  const coverageOf = (name: string) => {
    const r = parseStream(ran(fixture(name)))
    assert.ok(r.ok)
    return computeCoverage({
      changedPaths: ['src/a.ts', 'src/b.ts'],
      diff,
      toolCalls: r.ok ? r.value.toolCalls : [],
      root: ROOT,
    })
  }

  it('changes nothing in coverage: the file it calls exempt is still not read', () => {
    const declared = parseStream(ran(fixture('exemption')))
    assert.ok(declared.ok && declared.value.text.includes('not_reviewable'))
    const c = coverageOf('exemption')
    assert.deepEqual(c.filesNotRead, ['src/b.ts'])
    assert.deepEqual(c.filesCovered, ['src/a.ts'])
    assert.deepEqual(c.notOpened, [])
  })

  it('gives the same coverage as the same reads without the declaration', () => {
    const declared = parseStream(ran(fixture('exemption')))
    assert.ok(declared.ok)
    const plain = computeCoverage({
      changedPaths: ['src/a.ts', 'src/b.ts'],
      diff,
      toolCalls: declared.ok ? declared.value.toolCalls : [],
      root: ROOT,
    })
    assert.deepEqual(coverageOf('exemption'), plain)
  })

  it('leaves a stream with no Read at all flagged noRead, whatever its answer says', () => {
    const c = coverageOf('no-read')
    assert.equal(c.noRead, true)
    assert.deepEqual(c.filesNotRead, ['src/a.ts', 'src/b.ts'])
  })
})
