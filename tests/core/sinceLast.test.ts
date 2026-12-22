import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { FailureKind } from '../../src/core/engineTypes.js'
import type { PanelReviewResult } from '../../src/core/panel.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import {
  decideSince,
  joinReviews,
  needsFullReview,
  patchesByPath,
  scopeSentence,
  sinceFrom,
  wouldApproveUnder,
} from '../../src/core/sinceLast.js'
import { NO_USAGE } from '../../src/core/usage.js'
import type { StoredReviewRecord } from '../../src/core/watch-ports.js'
import { finding } from '../findingFixtures.js'
import { panelReview } from '../panelFixtures.js'

// Full-length blob ids, as `git diff --full-index` prints them.
const OLD_A = '1'.repeat(40)
const OLD_B = '9'.repeat(40)
const NEW_A = 'abcdef0123456789abcdef0123456789abcdef01'
const NEW_B = '3'.repeat(40)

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

  describe('a file with no hunk, such as a binary', () => {
    const binary = (index: string): string =>
      [
        'diff --git a/img.png b/img.png',
        index,
        'Binary files a/img.png and b/img.png differ',
        '',
      ].join('\n')

    it('compares its new blob and mode, so a swapped file is a different patch', () => {
      const one = patchesByPath(binary(`index ${OLD_A}..${NEW_A} 100644`)).get('img.png')
      const two = patchesByPath(binary(`index ${OLD_A}..${NEW_B} 100644`)).get('img.png')
      const mode = patchesByPath(binary(`index ${OLD_A}..${NEW_A} 100755`)).get('img.png')
      assert.notDeepEqual(one?.blobs, two?.blobs)
      assert.notEqual(one?.compared, mode?.compared)
    })

    it('does not compare the old blob, which a moved base changes', () => {
      const one = patchesByPath(binary(`index ${OLD_A}..${NEW_A} 100644`)).get('img.png')
      const moved = patchesByPath(binary(`index ${OLD_B}..${NEW_A} 100644`)).get('img.png')
      assert.equal(one?.compared, moved?.compared)
    })

    it('compares the full-length new blob ids for equality', () => {
      const run = (a: string, b: string) =>
        decideSince({
          before: binary(`index ${OLD_A}..${a} 100644`),
          after: binary(`index ${OLD_A}..${b} 100644`),
          sameBase: true,
          findingFiles: [],
          changedFiles: ['img.png'],
        }).kind
      assert.equal(run(NEW_A, NEW_A), 'unchanged')
      assert.equal(
        run(NEW_A, NEW_A.slice(0, 39) + '2'),
        'full',
        'two blobs that share their first 39 characters',
      )
      assert.equal(
        run(NEW_A, NEW_A.slice(0, 7)),
        'full',
        'a shorter id is a different id, not an abbreviation of the same blob',
      )
    })

    it('cuts a delta from the shown diff, not from the compared diffs', () => {
      const before = patch('a.ts', '1', OLD_A) + patch('z.ts', '2', OLD_A)
      const after = patch('a.ts', '1', OLD_A) + patch('z.ts', '3', NEW_A)
      const shown = patch('a.ts', '1') + patch('z.ts', '3')
      const decided = decideSince({
        before,
        after,
        shown,
        sameBase: true,
        findingFiles: [],
        changedFiles: ['a.ts', 'z.ts', 'y.ts'],
      })
      assert.equal(decided.kind, 'delta')
      const text = decided.kind === 'delta' ? decided.diff : ''
      assert.ok(text.includes('diff --git a/z.ts'))
      assert.ok(
        !text.includes(NEW_A),
        'the compared diffs carry the long ids; the shown one does not',
      )
    })

    it('makes decideSince list a pull request whose only change is the swapped binary', () => {
      const text = patch('a.ts', '1')
      const input = {
        sameBase: true,
        findingFiles: [] as string[],
        changedFiles: ['a.ts', 'img.png', 'z.ts'],
      }
      const before = text + patch('z.ts', '2') + binary(`index ${OLD_A}..${NEW_A} 100644`)
      const after = text + patch('z.ts', '2') + binary(`index ${OLD_A}..${NEW_B} 100644`)
      const decided = decideSince({ ...input, before, after })
      assert.equal(decided.kind, 'delta')
      assert.deepEqual(decided.kind === 'delta' ? decided.files : [], ['img.png'])
      assert.deepEqual(decideSince({ ...input, before, after: before }), { kind: 'unchanged' })
    })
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

  it('marks the result as one that follows a reduced review', () => {
    const joined = joinReviews(reviewOf(0.25, 3), reviewOf(0.5, 4))
    assert.equal(joined.afterReduced, true)
  })

  it('returns a first review that refused a forbidden tool call unchanged', () => {
    const stopped = panelReview({ forbiddenRefused: 1 })
    assert.ok(stopped.ok)
    const first = { ...stopped, panel: { ...stopped.panel, scope: 'delta' as const } }
    assert.equal(joinReviews(first, reviewOf(0.5, 4)), first)
  })

  it('keeps what a first review that failed spent, on the full review that follows', () => {
    const failed: PanelReviewResult = {
      ok: false,
      stage: 'correctness',
      failure: { kind: 'timeout', detail: 'slow', spentUsd: 0.1 },
      passUsage: usage(1),
    }
    const joined = joinReviews(failed, reviewOf(0.5, 4))
    assert.ok(joined.ok)
    assert.equal(joined.panel.costUsd, 0.6)
    assert.equal(joined.passUsage?.length, 5)
  })
})

describe('needsFullReview', () => {
  const gated = (gate: 'PASS' | 'REVISE' | 'STOP'): PanelReviewResult => {
    const run = panelReview({})
    assert.ok(run.ok)
    return { ...run, panel: { ...run.panel, gate } }
  }
  const failed = (kind: FailureKind): PanelReviewResult => ({
    ok: false,
    stage: 'correctness',
    failure: { kind, detail: 'x' },
  })

  it('follows a PASS with a full one, always', () => {
    assert.equal(needsFullReview(gated('PASS')), true)
    assert.equal(
      needsFullReview(gated('PASS'), () => false),
      true,
    )
  })

  it('lets a STOP stand, whatever approval would do', () => {
    assert.equal(needsFullReview(gated('STOP')), false)
    assert.equal(
      needsFullReview(gated('STOP'), () => true),
      false,
    )
  })

  it('follows a REVISE with a full review only when approval would accept it', () => {
    assert.equal(needsFullReview(gated('REVISE')), false)
    assert.equal(
      needsFullReview(gated('REVISE'), () => false),
      false,
    )
    assert.equal(
      needsFullReview(gated('REVISE'), () => true),
      true,
    )
  })

  it('follows a failure with a full review, except a stop, the tripwires, the service limits and the size limits', () => {
    assert.equal(needsFullReview(failed('timeout')), true)
    assert.equal(needsFullReview(failed('not-json')), true)
    for (const kind of [
      'aborted',
      'outside-read',
      'forbidden-tool',
      'usage-limit',
      'throttle',
      'admin-pause',
      'budget',
      'prompt-too-large',
    ] as const) {
      assert.equal(needsFullReview(failed(kind)), false, kind)
    }
  })
})

describe('wouldApproveUnder', () => {
  const outlook = {
    approve: true,
    publish: 'post' as const,
    ownerSwitch: true,
    foldDuplicates: false,
    approvalMode: 'balanced' as const,
    loweredHoldsApproval: true,
    refutedHoldsApproval: 'lens' as const,
  }
  const minorsOnly = (): PanelResult => {
    const run = panelReview({ kept: [finding('m1', { severity: 'minor' })] })
    assert.ok(run.ok)
    return run.panel
  }

  it('accepts a minors-only review when the repository posts, approves and the owner switch is on', () => {
    assert.equal(wouldApproveUnder(outlook)(minorsOnly()), true)
  })

  it('says no when the owner switch is off', () => {
    assert.equal(wouldApproveUnder({ ...outlook, ownerSwitch: false })(minorsOnly()), false)
  })

  it('says no when the repository drafts, not posts', () => {
    assert.equal(wouldApproveUnder({ ...outlook, publish: 'draft' })(minorsOnly()), false)
  })
})
