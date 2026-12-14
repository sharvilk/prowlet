// Every reader of a review's findings treats one an owner's note set aside as set aside: the page and the owner's
// notice do not count it as posted or fold it into a standing finding, the lists never name it as the top finding, and
// the chat and the terminal screen say a note set it aside.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { topFindingOf, previewOf } from '../../src/core/listsView.js'
import { postedView } from '../../src/core/postedFindings.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type { KeptFinding } from '../../src/core/watch-ports.js'

const kept = (id: string, over: Partial<KeptFinding> = {}): KeptFinding => ({
  id,
  severity: 'major',
  category: 'correctness',
  file: 'src/a.ts',
  line: 10,
  endLine: null,
  text: `Title ${id}\nBody of ${id}.`,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

describe('the posted view of a record with a finding a note set aside', () => {
  const standing = kept('F1', { severity: 'minor', line: 20 })
  const aside = kept('F2', { severity: 'blocker', noteAside: 'm-3f9a1c20', sameAs: 'F1' })

  it('does not count it and gives it its own role, never folding it into a standing finding', () => {
    const view = postedView([standing, aside], 'comment')
    assert.deepEqual(view.counts, { minor: 1 })
    assert.equal(view.total, 1)
    assert.equal(view.byId.get('F2')?.role, 'set-aside')
    assert.equal(view.byId.get('F1')?.role, 'listed')
    assert.deepEqual(view.byId.get('F1')?.alsoAt, [])
    assert.equal(view.byId.get('F1')?.severity, 'minor', 'it did not raise the standing one')
  })

  it('keeps the dismissed role for a finding that is both dismissed and set aside', () => {
    const both = kept('F3', { noteAside: 'm-3f9a1c20', dismissed: true })
    assert.equal(postedView([both], 'comment').byId.get('F3')?.role, 'dismissed')
  })

  it('is the same through the page detail', () => {
    const detail = pullDetail({
      record: {
        jobId: 1,
        repo: 'acme/api',
        number: 1,
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        gate: 'PASS',
        reasons: [],
        findingsText: '',
        findings: [standing, aside],
        draftText: '',
        coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
        lenses: [],
        postedKind: 'comment',
        reviewId: 1,
        model: null,
        costUsd: null,
        costPartial: false,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        createdAt: 1,
      } as unknown as Parameters<typeof pullDetail>[0]['record'],
      usage: [],
    })
    assert.ok(detail)
    assert.deepEqual(detail.counts, { minor: 1 })
    assert.equal(detail.findings.find((f) => f.id === 'F2')?.posted, 'set-aside')
    assert.equal(detail.findings.find((f) => f.id === 'F2')?.setAsideByNote, 'm-3f9a1c20')
    assert.equal(detail.findings.find((f) => f.id === 'F1')?.setAsideByNote, null)
  })
})

describe('the lists', () => {
  it('never name a finding a note set aside as the top finding or in a preview', () => {
    const findings = [
      kept('F1', { severity: 'blocker', noteAside: 'm-3f9a1c20' }),
      kept('F2', { severity: 'minor', line: 30 }),
    ]
    const record = { jobId: 1, findings }
    assert.equal(topFindingOf(record)?.severity, 'minor')
    assert.deepEqual(
      previewOf(record, 1).findings.map((f) => f.severity),
      ['minor'],
    )
    assert.equal(topFindingOf({ jobId: 1, findings: [findings[0] as KeptFinding] }), null)
  })
})
