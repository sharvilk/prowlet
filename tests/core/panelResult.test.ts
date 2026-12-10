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
  diffTruncated: false,
  fileListMismatch: false,
  changedFiles: 2,
  nothingToRead: false,
  forbiddenRefused: 0,
  blocking: [],
  splitGroup: false,
}

describe('decideGate', () => {
  const table: [string, Partial<GateInput>, 'PASS' | 'REVISE' | 'STOP', GateReason[]][] = [
    ['nothing wrong', {}, 'PASS', []],
    ['the diff is truncated', { diffTruncated: true }, 'STOP', ['diff_truncated']],
    ['the file list does not match', { fileListMismatch: true }, 'STOP', ['file_list_mismatch']],
    ['nothing changed at all', { changedFiles: 0 }, 'STOP', ['nothing_to_read']],
    ['nothing to read', { nothingToRead: true }, 'STOP', ['nothing_to_read']],
    ['a refused forbidden-tool call', { forbiddenRefused: 1 }, 'STOP', ['forbidden_tool_attempt']],
    [
      'a split on a kept finding counts at its higher severity and does not stop',
      { blocking: [{ split: true }] },
      'REVISE',
      ['severity_split', 'surviving_finding'],
    ],
    [
      'two lenses split on a group with a surviving member',
      { splitGroup: true, blocking: [{ split: false }] },
      'REVISE',
      ['severity_split', 'surviving_finding'],
    ],
    ['a split group with nothing above a nit left lists nothing', { splitGroup: true }, 'PASS', []],
    ['a surviving finding', { blocking: [{ split: false }] }, 'REVISE', ['surviving_finding']],
    [
      'everything at once: only the checks before any pass count',
      {
        diffTruncated: true,
        fileListMismatch: true,
        forbiddenRefused: 2,
        blocking: [{ split: true }],
      },
      'STOP',
      ['diff_truncated', 'file_list_mismatch'],
    ],
    [
      'every STOP line after a pass ran',
      {
        forbiddenRefused: 1,
        blocking: [{ split: true }],
      },
      'STOP',
      ['forbidden_tool_attempt', 'severity_split', 'surviving_finding'],
    ],
  ]
  for (const [name, over, gate, reasons] of table) {
    it(`${name}: ${gate}`, () => {
      assert.deepEqual(decideGate({ ...quiet, ...over }), { gate, reasons })
    })
  }

  it('lists only reasons from the closed list', () => {
    assert.deepEqual([...GATE_REASONS].sort(), [
      'diff_truncated',
      'file_list_mismatch',
      'forbidden_tool_attempt',
      'nothing_to_read',
      'severity_split',
      'surviving_finding',
    ])
  })
})

describe('makePanelResult', () => {
  const diff = parseDiff(SMALL_DIFF)
  const parts = (calls: Parameters<typeof computeCoverage>[0]['toolCalls']) => ({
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
    // What was or was not opened is reported in `coverage`; it never changes the gate.
    const gap = makePanelResult(parts([read('src/a.ts')]))
    assert.deepEqual([gap.gate, gap.reasons], ['PASS', []])
    assert.deepEqual(gap.coverage.filesNotRead, ['src/b.ts'])
    const none = makePanelResult(parts([]))
    assert.deepEqual([none.gate, none.reasons], ['PASS', []])
    assert.equal(none.coverage.noRead, true)
  })

  it('reports a record that cannot be right', () => {
    const good = makePanelResult(parts([read('src/a.ts'), read('src/b.ts')]))
    assert.deepEqual(inconsistencies(good), [])
    assert.ok(inconsistencies({ ...good, reasons: ['severity_split'] }).length > 0)
    const splitBlocking = {
      ...good,
      groups: [
        {
          id: 'G1',
          path: 'src/a.ts',
          members: ['F1', 'F2'],
          status: 'blocking' as const,
          split: true,
        },
      ],
    }
    assert.ok(inconsistencies(splitBlocking).includes('PASS with a severity split'))
    assert.deepEqual(
      inconsistencies({
        ...splitBlocking,
        groups: [{ ...splitBlocking.groups[0]!, status: 'clear' }],
      }),
      [],
      'a split with nothing above a nit is no reason',
    )
    assert.ok(inconsistencies({ ...good, gate: 'STOP' }).length > 0)
    assert.ok(inconsistencies({ ...good, passes: 1 }).length > 0)
    assert.ok(inconsistencies({ ...good, forbiddenRefused: 1 }).length > 0)
  })
})
