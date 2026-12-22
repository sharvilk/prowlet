import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PanelReviewResult } from '../../src/core/panel.js'
import {
  decideSince,
  joinReviews,
  patchesByPath,
  scopeSentence,
  sinceFrom,
} from '../../src/core/sinceLast.js'
import { NO_USAGE } from '../../src/core/usage.js'
import type { StoredReviewRecord } from '../../src/core/watch-ports.js'
import { panelReview } from '../panelFixtures.js'

/** One file's patch as git writes it; `blob` is the new blob id, which a moved base changes. */
function patch(path: string, line: string, blob = 'bbbbbbb'): string {
  return [
    `diff --git a/${path} b/${path}`,
    `index aaaaaaa..${blob} 100644`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,2 +1,2 @@',
    ' keep',
    `-old`,
    `+${line}`,
    '',
  ].join('\n')
}

const FILES = ['a.ts', 'b.ts', 'c.ts']
const diffOf = (lines: Record<string, string>, blob?: string): string =>
  Object.entries(lines)
    .map(([path, line]) => patch(path, line, blob))
    .join('')

describe('patchesByPath', () => {
  it('cuts a diff into one patch per file and leaves the index line out of the comparison', () => {
    const patches = patchesByPath(diffOf({ 'a.ts': 'one', 'b.ts': 'two' }))
    assert.deepEqual([...patches.keys()], ['a.ts', 'b.ts'])
    assert.ok(patches.get('a.ts')?.raw.includes('index aaaaaaa..bbbbbbb'))
    assert.ok(!patches.get('a.ts')?.compared.includes('index '))
  })

  it('gives the same comparison for a patch whose blob changed with the base', () => {
    const one = patchesByPath(diffOf({ 'a.ts': 'one' }, 'bbbbbbb')).get('a.ts')
    const two = patchesByPath(diffOf({ 'a.ts': 'one' }, 'ccccccc')).get('a.ts')
    assert.equal(one?.compared, two?.compared)
  })

  it('keeps a file named in two sections as one patch, and an empty diff as none', () => {
    const twice = patch('a.ts', 'x') + patch('a.ts', 'y')
    assert.equal(patchesByPath(twice).size, 1)
    assert.equal(patchesByPath('').size, 0)
  })

  it('does not treat a hunk line that reads like a header as a file', () => {
    const odd = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,2 @@',
      '+diff --git a/x b/x',
      ' keep',
      '',
    ].join('\n')
    assert.equal(patchesByPath(odd).size, 1)
  })
})

describe('decideSince', () => {
  const base = { sameBase: true, findingFiles: [] as string[], changedFiles: FILES }
  const before = diffOf({ 'a.ts': '1', 'b.ts': '2', 'c.ts': '3' })

  it('says unchanged when every patch and the base are the same', () => {
    assert.deepEqual(decideSince({ ...base, before, after: before }), { kind: 'unchanged' })
  })

  it('says unchanged when only the blob ids moved but the base commit is the same', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': '2', 'c.ts': '3' }, 'ddddddd')
    assert.deepEqual(decideSince({ ...base, before, after }), { kind: 'unchanged' })
  })

  it('is not unchanged when the base moved, even with the same patches: the findings files are read', () => {
    const decision = decideSince({
      ...base,
      sameBase: false,
      findingFiles: ['b.ts'],
      before,
      after: before,
    })
    assert.equal(decision.kind, 'delta')
    assert.deepEqual(decision.kind === 'delta' && decision.files, ['b.ts'])
  })

  it('reads the files whose patch changed and the files the findings are about', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': 'changed', 'c.ts': '3' })
    const decision = decideSince({ ...base, findingFiles: ['a.ts'], before, after })
    assert.equal(decision.kind, 'delta')
    if (decision.kind !== 'delta') return
    assert.deepEqual(decision.files, ['a.ts', 'b.ts'])
    assert.ok(decision.diff.includes('diff --git a/a.ts b/a.ts'))
    assert.ok(decision.diff.includes('+changed'))
    assert.ok(!decision.diff.includes('diff --git a/c.ts'))
    assert.ok(decision.diff.endsWith('\n'))
  })

  it('counts a file new since the earlier review as changed', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': '2', 'c.ts': '3', 'd.ts': '4' })
    const decision = decideSince({
      ...base,
      changedFiles: [...FILES, 'd.ts'],
      findingFiles: ['a.ts'],
      before,
      after,
    })
    assert.equal(decision.kind === 'delta' && decision.files.join(','), 'a.ts,d.ts')
  })

  it('is not unchanged when a file left the pull request', () => {
    const after = diffOf({ 'a.ts': '1', 'b.ts': '2' })
    const decision = decideSince({
      ...base,
      changedFiles: ['a.ts', 'b.ts'],
      findingFiles: ['a.ts'],
      before,
      after,
    })
    assert.deepEqual(decision, {
      kind: 'delta',
      files: ['a.ts'],
      diff: decision.kind === 'delta' ? decision.diff : '',
    })
  })

  it('falls back to a full review when every file changed, or none is left to read', () => {
    const everything = diffOf({ 'a.ts': 'x', 'b.ts': 'y', 'c.ts': 'z' })
    assert.deepEqual(decideSince({ ...base, before, after: everything }), { kind: 'full' })
    assert.deepEqual(
      decideSince({ ...base, sameBase: false, before, after: before, findingFiles: [] }),
      { kind: 'full' },
    )
  })

  it('falls back to a full review for a listed file the diff text does not show', () => {
    const after = diffOf({ 'a.ts': 'x' })
    const decision = decideSince({
      ...base,
      changedFiles: ['a.ts', 'ghost.ts', 'c.ts'],
      findingFiles: ['ghost.ts'],
      before,
      after,
    })
    assert.deepEqual(decision, { kind: 'full' })
  })

  it('compares paths in one form, so a finding path with another Unicode form still matches', () => {
    const composed = 'caf\u00e9.ts'
    const decomposed = 'cafe\u0301.ts'
    const first = diffOf({ [composed]: '1', 'b.ts': '2', 'c.ts': '3' })
    const second = diffOf({ [composed]: '1', 'b.ts': 'new', 'c.ts': '3' })
    const decision = decideSince({
      sameBase: true,
      before: first,
      after: second,
      findingFiles: [decomposed],
      changedFiles: [composed, 'b.ts', 'c.ts'],
    })
    assert.equal(decision.kind === 'delta' && decision.files.length, 2)
  })
})

describe('sinceFrom', () => {
  const record = (over: Partial<StoredReviewRecord> = {}): StoredReviewRecord => ({
    jobId: 1,
    repo: 'acme/api',
    number: 1,
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    gate: 'REVISE',
    reasons: ['surviving_finding'],
    findingsText: '',
    findings: [],
    draftText: null,
    coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
    lenses: [],
    postedKind: 'comment',
    reviewId: null,
    model: null,
    costUsd: null,
    costPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: 0,
    ...over,
  })
  const input = (over: Partial<Parameters<typeof sinceFrom>[0]> = {}) => ({
    mode: 'reuse' as const,
    job: { headSha: 'c'.repeat(40), asked: 0 },
    record: record(),
    held: [{ path: 'a.ts' }, { path: 'a.ts' }, { path: 'b.ts' }],
    ...over,
  })

  it('names the earlier head, its base and each finding file once', () => {
    assert.deepEqual(sinceFrom(input()), {
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      files: ['a.ts', 'b.ts'],
    })
  })

  it('names nothing in "full" mode', () => {
    assert.equal(sinceFrom(input({ mode: 'full' })), undefined)
  })

  it('names nothing without a record, without findings held, or for a head the owner asked for again', () => {
    assert.equal(sinceFrom(input({ record: null })), undefined)
    assert.equal(sinceFrom(input({ held: [] })), undefined)
    assert.equal(sinceFrom(input({ job: { headSha: 'c'.repeat(40), asked: 1 } })), undefined)
    assert.equal(sinceFrom(input({ job: { headSha: 'a'.repeat(40), asked: 0 } })), undefined)
  })

  it('names nothing when the record is not a REVISE, was handed over, is unreadable or has odd ids', () => {
    for (const over of [
      { gate: 'PASS' as const },
      { gate: 'STOP' as const },
      { findingsUnreadable: true as const },
      {
        coverage: {
          readInFull: [],
          diffOnly: [],
          deleted: [],
          binary: [],
          handedOver: true as const,
        },
      },
      { headSha: 'main' },
      { baseSha: 'B'.repeat(40) },
    ]) {
      assert.equal(sinceFrom(input({ record: record(over) })), undefined, JSON.stringify(over))
    }
  })
})

describe('scopeSentence', () => {
  it('says what a partial review read, and nothing for a full one', () => {
    assert.match(scopeSentence('delta'), /only the files changed since the last review/)
    assert.match(scopeSentence('unchanged'), /no review was run/)
    assert.equal(scopeSentence(undefined), '')
  })
})

describe('joinReviews', () => {
  const usage = (n: number) =>
    Array.from({ length: n }, () => ({ pass: 'correctness' as const, usage: NO_USAGE }))
  const reviewOf = (cost: number, passes: number): PanelReviewResult => {
    const run = panelReview({})
    assert.ok(run.ok)
    const records = Array.from({ length: passes }, () => run.panel.passRecords[0]).filter(
      (one) => one !== undefined,
    )
    return {
      ...run,
      panel: { ...run.panel, costUsd: cost, passRecords: records, passes: records.length },
      passUsage: usage(passes),
    }
  }

  it('adds up what both reviews spent and keeps the second review as the result', () => {
    const first = reviewOf(0.25, 3)
    const second = reviewOf(0.5, 4)
    const joined = joinReviews(first, second)
    assert.ok(joined.ok && second.ok)
    assert.equal(joined.panel.costUsd, 0.75)
    assert.equal(joined.panel.passes, joined.panel.passRecords.length)
    assert.equal(joined.passUsage?.length, 7)
    assert.equal(joined.panel.gate, second.panel.gate)
  })

  it('keeps what the first review spent on the failure of the second', () => {
    const first = reviewOf(0.25, 3)
    const failed: PanelReviewResult = {
      ok: false,
      stage: 'correctness',
      failure: { kind: 'timeout', detail: 'slow', spentUsd: 0.1 },
      passUsage: usage(1),
    }
    const joined = joinReviews(first, failed)
    assert.ok(!joined.ok)
    assert.equal(joined.failure.spentUsd, 0.35)
    assert.equal(joined.passUsage?.length, 4)
  })
})
