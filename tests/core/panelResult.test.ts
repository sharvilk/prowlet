import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { computeCoverage } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { NO_SIGNALS } from '../../src/core/findings.js'
import {
  GATE_REASONS,
  decideGate,
  inconsistencies,
  makePanelResult,
} from '../../src/core/panelResult.js'
import type { GateInput, GateReason } from '../../src/core/panelResult.js'
import { SMALL_DIFF } from '../findingFixtures.js'

const quiet: GateInput = {
  diffOverCap: false,
  diffTruncated: false,
  fileListMismatch: false,
  changedFiles: 2,
  noRead: false,
  nothingToRead: false,
  coverageGap: false,
  forbiddenRefused: 0,
  blocking: [],
  splitGroup: false,
}

describe('decideGate', () => {
  const table: [string, Partial<GateInput>, 'PASS' | 'REVISE' | 'STOP', GateReason[]][] = [
    ['nothing wrong', {}, 'PASS', []],
    ['the diff is over the cap', { diffOverCap: true }, 'STOP', ['diff_over_cap']],
    ['the diff is truncated', { diffTruncated: true }, 'STOP', ['diff_truncated']],
    ['the file list does not match', { fileListMismatch: true }, 'STOP', ['file_list_mismatch']],
    ['no Read with files changed', { noRead: true }, 'STOP', ['no_read_call']],
    ['no Read and nothing changed', { noRead: true, changedFiles: 0 }, 'STOP', ['nothing_to_read']],
    ['nothing changed at all', { changedFiles: 0 }, 'STOP', ['nothing_to_read']],
    ['nothing to read', { nothingToRead: true, noRead: true }, 'STOP', ['nothing_to_read']],
    ['a coverage gap', { coverageGap: true }, 'STOP', ['coverage_gap']],
    ['a refused forbidden-tool call', { forbiddenRefused: 1 }, 'STOP', ['forbidden_tool_attempt']],
    [
      'a split on a kept finding',
      { blocking: [{ split: true }] },
      'STOP',
      ['severity_split', 'surviving_finding'],
    ],
    ['two lenses split on a group', { splitGroup: true }, 'STOP', ['severity_split']],
    ['a surviving finding', { blocking: [{ split: false }] }, 'REVISE', ['surviving_finding']],
    [
      'a surviving finding and a gap',
      { blocking: [{ split: false }], coverageGap: true },
      'STOP',
      ['coverage_gap', 'surviving_finding'],
    ],
    [
      'everything at once: only the checks before any pass count',
      {
        diffOverCap: true,
        diffTruncated: true,
        fileListMismatch: true,
        noRead: true,
        coverageGap: true,
        forbiddenRefused: 2,
        blocking: [{ split: true }],
      },
      'STOP',
      ['diff_over_cap', 'diff_truncated', 'file_list_mismatch'],
    ],
    [
      'every STOP line after a pass ran',
      {
        noRead: true,
        coverageGap: true,
        forbiddenRefused: 1,
        blocking: [{ split: true }],
      },
      'STOP',
      [
        'no_read_call',
        'coverage_gap',
        'severity_split',
        'forbidden_tool_attempt',
        'surviving_finding',
      ],
    ],
  ]
  for (const [name, over, gate, reasons] of table) {
    it(`${name}: ${gate}`, () => {
      assert.deepEqual(decideGate({ ...quiet, ...over }), { gate, reasons })
    })
  }

  it('lists only reasons from the closed list', () => {
    assert.deepEqual([...GATE_REASONS].sort(), [
      'coverage_gap',
      'diff_over_cap',
      'diff_truncated',
      'file_list_mismatch',
      'forbidden_tool_attempt',
      'no_read_call',
      'nothing_to_read',
      'severity_split',
      'surviving_finding',
    ])
  })
})

describe('makePanelResult', () => {
  const diff = parseDiff(SMALL_DIFF)
  const parts = (calls: Parameters<typeof computeCoverage>[0]['toolCalls']) => ({
    diffOverCap: false,
    diffTruncated: false,
    fileListMismatch: false,
    changedFiles: 2,
    head: 'd'.repeat(40),
    blocking: [],
    nits: [],
    dropped: [],
    groups: [],
    coverage: computeCoverage({
      changedPaths: ['src/a.ts', 'src/b.ts'],
      diff,
      toolCalls: calls,
      root: '/r',
    }),
    riskFiles: [],
    lenses: [],
    unsureOnSerious: 0,
    verifierUnread: 0,
    forbiddenRefused: 0,
    passRecords: [],
    passes: 2,
    costUsd: 0,
    signals: NO_SIGNALS,
  })
  const read = (path: string) => ({
    tool: 'Read',
    path: `/r/${path}`,
    offset: null,
    limit: null,
    ok: true,
  })

  it('works the gate out from the parts, so a result cannot state a gate of its own', () => {
    const full = makePanelResult(parts([read('src/a.ts'), read('src/b.ts')]))
    assert.deepEqual([full.gate, full.reasons], ['PASS', []])
    const gap = makePanelResult(parts([read('src/a.ts')]))
    assert.deepEqual([gap.gate, gap.reasons], ['STOP', ['coverage_gap']])
    const none = makePanelResult(parts([]))
    assert.deepEqual(none.reasons, ['no_read_call', 'coverage_gap'])
  })

  it('reports a record that cannot be right', () => {
    const good = makePanelResult(parts([read('src/a.ts'), read('src/b.ts')]))
    assert.deepEqual(inconsistencies(good), [])
    assert.ok(inconsistencies({ ...good, reasons: ['coverage_gap'] }).length > 0)
    assert.ok(inconsistencies({ ...good, gate: 'STOP' }).length > 0)
    assert.ok(inconsistencies({ ...good, passes: 1 }).length > 0)
    assert.ok(inconsistencies({ ...good, forbiddenRefused: 1 }).length > 0)
  })
})
