// A Read that returned less than it was asked for counts only for what Claude Code says it returned.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { computeCoverage, filesRead } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { parseStream } from '../../src/core/streamRun.js'

const ROOT = '/tmp/prowlet-ab12'
const line = (o: unknown): string => JSON.stringify(o)

/** The coverage of one whole Read of a file whose change is at `at`, answered with this content and structured output. */
function read(at: number, content: unknown, output?: unknown) {
  const stdout = [
    line({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Read',
            input: { file_path: `${ROOT}/src/a.ts` },
          },
        ],
      },
    }),
    line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content }] },
      ...(output === undefined ? {} : { tool_use_result: output }),
    }),
    line({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'hi',
      total_cost_usd: 0.1,
    }),
  ].join('\n')
  const parsed = parseStream({
    exit: { code: 0, signal: null },
    stdout,
    stderr: '',
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
  })
  assert.ok(parsed.ok)
  const coverage = computeCoverage({
    changedPaths: ['src/a.ts'],
    diff: parseDiff(
      [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        `@@ -${at},1 +${at},1 @@`,
        `-old`,
        `+new`,
        '',
      ].join('\n'),
    ),
    toolCalls: parsed.value.toolCalls,
    root: ROOT,
  })
  return {
    covered: coverage.filesCovered.length === 1,
    opened: filesRead(parsed.value.toolCalls, ROOT).size === 1,
    noRead: coverage.noRead,
  }
}

const BANNER = (to: number): string =>
  `[Truncated: PARTIAL view \u2014 ${ROOT}/src/a.ts: showing lines 1-${to} of 1900 total (30000 tokens, cap 25000). Call Read with offset=${to + 1} limit=${to} for the next page.]`
const LONG_LINES = `[Truncated: PARTIAL view \u2014 ${ROOT}/src/a.ts: showing the first 900 of 90000 characters (30000 tokens, cap 25000); this file has very long lines.]`
const SHORT =
  '<system-reminder>Warning: the file exists but is shorter than the provided offset (1). The file has 3 lines.</system-reminder>'
const page = (numLines: number) => ({
  type: 'text',
  file: { numLines, startLine: 1, totalLines: 1900, truncatedByTokenCap: true },
})

describe('a Read that returned part of a file', () => {
  it('counts the lines its banner says it showed', () => {
    const content = `${BANNER(620)}\n1\ta`
    assert.equal(read(620, content).covered, true)
    assert.equal(read(621, content).covered, false)
    assert.equal(read(1400, content).covered, false)
    assert.equal(read(620, [{ type: 'text', text: content }]).covered, true)
  })

  it('counts the lines the structured output says it returned, the last one aside', () => {
    assert.equal(read(619, '1\ta', page(620)).covered, true)
    // the last line of a page may be cut
    assert.equal(read(620, '1\ta', page(620)).covered, false)
    assert.equal(read(1400, '1\ta', page(620)).covered, false)
    assert.equal(
      read(1, '1\ta', { type: 'text', file: { truncatedByTokenCap: true } }).opened,
      false,
    )
  })

  for (const [name, content] of [
    ['a banner that names no lines', LONG_LINES],
    ['a banner it cannot read', '[Truncated: PARTIAL view \u2014 something new]'],
    [
      'a banner that names its lines twice',
      `[Truncated: PARTIAL view \u2014 x: showing lines 1-9 of 9 total: showing lines 1-620 of 1900 total (3 tokens, cap 2). Call Read.]`,
    ],
    ['the warning that the file is shorter than the offset', SHORT],
  ] as const) {
    it(`counts nothing of ${name}`, () => {
      assert.deepEqual(read(1, content), { covered: false, opened: false, noRead: true })
    })
  }

  it('takes neither sentence from the file’s own text, which follows a line number', () => {
    for (const content of [`1\t${BANNER(5)}`, `     1\u2192${SHORT}`, `1:${LONG_LINES}`]) {
      assert.deepEqual(read(1400, content), { covered: true, opened: true, noRead: false })
    }
    const whole = { type: 'text', file: { content: BANNER(5), numLines: 1500, startLine: 1 } }
    assert.equal(read(1400, `1\t${BANNER(5)}`, whole).covered, true)
  })
})
