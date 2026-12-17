// The scan's places as the page and the terminal read them from the review record: kept for a review the scan stopped,
// read again as untrusted, and absent on a record made before they were kept.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { findingsViewOf } from '../../src/core/findingDismissals.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type { KeptCoverage, StoredReviewRecord } from '../../src/core/watch-ports.js'

const base: KeptCoverage = { readInFull: [], diffOnly: [], deleted: [], binary: [] }
const record = (coverage: KeptCoverage): StoredReviewRecord =>
  ({
    jobId: 7,
    repo: 'acme/api',
    number: 1,
    headSha: 'a'.repeat(40),
    baseSha: 'c'.repeat(40),
    gate: 'PASS',
    reasons: [],
    findingsText: '',
    findings: [],
    draftText: null,
    coverage,
    lenses: [],
    postedKind: 'nothing',
    reviewId: null,
    model: null,
    costUsd: null,
    costPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: 1,
  }) as unknown as StoredReviewRecord

const SCAN = {
  total: 4,
  signals: [
    { source: 'added-line' as const, code: 'bom-inside', path: 'a.ts', line: 38, cp: 0xfeff },
  ],
}

describe('the places of the scan on the page', () => {
  it('reach the detail from the record, and are null for a record that kept none', () => {
    assert.deepEqual(pullDetail({ record: record({ ...base, scan: SCAN }), usage: [] })?.scan, SCAN)
    assert.equal(pullDetail({ record: record(base), usage: [] })?.scan, null)
  })

  it('are read again as untrusted: a path is one line and capped, an unknown code is dropped', () => {
    const scan = {
      total: 2,
      signals: [
        { source: 'added-line' as const, code: 'bom-inside', path: `a\nb${'x'.repeat(500)}` },
        { source: 'added-line' as const, code: 'nope', path: 'c.ts' },
      ],
    }
    const read = pullDetail({ record: record({ ...base, scan }), usage: [] })?.scan
    assert.equal(read?.signals.length, 1)
    const path = read?.signals[0]?.path ?? ''
    assert.ok(!path.includes('\n') && path.length <= 300, path.length.toString())
  })
})

describe('the places of the scan on the terminal', () => {
  it('give the findings view one line saying what stopped it and where', () => {
    const view = findingsViewOf(record({ ...base, scan: SCAN }), {}, [])
    assert.equal(
      view?.stop,
      'An invisible character (U+FEFF, byte order mark) is in a.ts, line 38.',
    )
  })

  it('give it none for a record that kept no places', () => {
    const view = findingsViewOf(record(base), {}, [])
    assert.equal(view !== null && 'stop' in view, false)
  })
})
