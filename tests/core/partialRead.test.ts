// A Read that returned less than it was asked for counts only for what Claude Code says it returned.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { computeCoverage, filesRead } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { parseStream } from '../../src/core/streamRun.js'
import { topUpTargets } from '../../src/core/topUp.js'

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

  it('takes the smaller number when the banner and the structured output differ', () => {
    for (const [banner, lines] of [
      [620, 901],
      [900, 621],
    ] as const) {
      const content = `${BANNER(banner)}\n1\ta`
      assert.equal(read(620, content, page(lines)).covered, true)
      assert.equal(read(621, content, page(lines)).covered, false)
    }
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

/**
 * What Claude Code 2.1.331 wrote for a Read of a notebook with `offset: 200, limit: 50`, shortened and with invented
 * content: the offset and limit are ignored, cells come back, and large outputs and all metadata are left out.
 */
const CELL =
  '<cell id="a">total = compute()\nprint(total)\n</cell id="a">\n\nOutputs are too large to include.'
const NOTEBOOK = {
  type: 'notebook',
  file: {
    filePath: `${ROOT}/report.ipynb`,
    cells: [{ cellType: 'code', source: 'total = compute()\nprint(total)\n', cell_id: 'a' }],
  },
}

/** A Read of `name`, answered with `output`, and the coverage of a change to it at `at` (none: a rename). */
function readFile(name: string, output: unknown, at: number | null) {
  const stdout = [
    line({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Read',
            input: { file_path: `${ROOT}/${name}`, offset: 200, limit: 50 },
          },
        ],
      },
    }),
    line({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: CELL }] },
        ],
      },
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
  const header =
    at === null
      ? [
          `diff --git a/old-${name} b/${name}`,
          'similarity index 100%',
          `rename from old-${name}`,
          `rename to ${name}`,
        ]
      : [
          `diff --git a/${name} b/${name}`,
          `--- a/${name}`,
          `+++ b/${name}`,
          `@@ -${at},1 +${at},1 @@`,
          '-old',
          '+new',
        ]
  const coverage = computeCoverage({
    changedPaths: [name],
    diff: parseDiff([...header, ''].join('\n')),
    toolCalls: parsed.value.toolCalls,
    root: ROOT,
  })
  return {
    covered: coverage.filesCovered.length === 1,
    partial: coverage.filesPartial.length === 1,
    opened: filesRead(parsed.value.toolCalls, ROOT).size === 1,
    noRead: coverage.noRead,
    asked: topUpTargets(coverage).map((target) => target.path),
  }
}

const OPENED_ONLY = { covered: false, partial: true, opened: true, noRead: false }

describe('a Read that did not return the lines of the file', () => {
  it('counts none of them for a structured result that is not text', () => {
    for (const output of [
      NOTEBOOK,
      { type: 'other', file: { numLines: 900 } },
      { type: 'file_unchanged' },
      { type: 'parts' },
      {},
      'words',
    ]) {
      assert.deepEqual(readFile('a.ts', output, 210), { ...OPENED_ONLY, asked: ['a.ts'] })
    }
  })

  it('counts none for a notebook or a PDF by its name, and does not ask for it again', () => {
    for (const name of ['report.ipynb', 'paper.PDF']) {
      for (const output of [NOTEBOOK, undefined, { type: 'text', file: { numLines: 50 } }]) {
        assert.deepEqual(readFile(name, output, 210), { ...OPENED_ONLY, asked: [] })
      }
    }
  })

  it('still covers a rename that changed no line', () => {
    const moved = readFile('report.ipynb', NOTEBOOK, null)
    assert.deepEqual([moved.covered, moved.opened, moved.asked], [true, true, []])
  })
})

describe('the number of lines a Read says it returned', () => {
  const said = (numLines: unknown, totalLines = 1900) => ({
    type: 'text',
    file: { numLines, startLine: 1, totalLines },
  })

  it('bounds what counts when it is smaller, with no word of a cut', () => {
    assert.equal(read(752, '1\ta', said(752)).covered, true)
    assert.equal(read(753, '1\ta', said(752)).covered, false)
  })

  it('takes nothing from a whole file, an empty one or one over 2000 short lines', () => {
    assert.equal(read(1500, '1\ta', said(1500, 1500)).covered, true)
    assert.equal(read(2000, '1\ta', said(2000, 9000)).covered, true)
    // an empty file and a rename: no changed line, so opening it is all it takes
    for (const numLines of [0, 1]) {
      const empty = readFile('empty.ts', said(numLines, numLines), null)
      assert.deepEqual([empty.covered, empty.opened, empty.noRead], [true, true, false])
    }
  })

  it('counts no line when the number is missing or is not one', () => {
    for (const numLines of [undefined, -1, 2.5, '900', 0]) {
      assert.deepEqual(read(1, '1\ta', said(numLines)), {
        covered: false,
        opened: true,
        noRead: false,
      })
    }
    assert.equal(read(1, '1\ta', { type: 'text' }).covered, false)
  })
})
