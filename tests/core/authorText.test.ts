// The findings copied for the author: only what the author would be told, written as the posted review writes it.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { AUTHOR_TEXT_CHARS } from '../../src/core/authorText.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import type { KeptFinding, NewReviewRecord } from '../../src/core/watch-ports.js'

const HEAD = 'a'.repeat(40)

const finding = (id: string, over: Partial<KeptFinding> = {}): KeptFinding => ({
  id,
  severity: 'major',
  category: 'correctness',
  file: 'src/uploader.ts',
  line: 57,
  endLine: null,
  text: `Title ${id}\nBody of ${id}.`,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

const record = (findings: KeptFinding[], over: Partial<NewReviewRecord> = {}): NewReviewRecord => ({
  jobId: 7,
  repo: 'acme/api',
  number: 1,
  headSha: HEAD,
  baseSha: 'c'.repeat(40),
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  findingsText: '',
  findings,
  draftText: null,
  coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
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
  ...over,
})

const textOf = (findings: KeptFinding[], over: Partial<NewReviewRecord> = {}): string | null =>
  pullDetail({ record: record(findings, over), usage: [] })?.forAuthor ?? null

describe('the findings copied for the author', () => {
  it('writes severity, place, title and explanation, worst first', () => {
    const text = textOf([
      finding('m', { severity: 'minor', file: 'b.ts', line: 3 }),
      finding('j', { severity: 'major', endLine: 60 }),
    ])
    assert.equal(
      text,
      [
        '**Major: Title j** (`src/uploader.ts:57-60`)\n\nBody of j.',
        '**Minor: Title m** (`b.ts:3`)\n\nBody of m.',
      ].join('\n\n'),
    )
  })

  it('leaves nits, refuted and dismissed findings out', () => {
    const text = textOf([
      finding('n', { severity: 'nit' }),
      finding('r', { kept: false, verdict: 'refuted' }),
      finding('d', { dismissed: true }),
      finding('k'),
    ])
    assert.ok(text?.includes('Title k'))
    for (const id of ['n', 'r', 'd']) assert.ok(!text?.includes(`Title ${id}`), id)
  })

  it('writes an unsure finding as a question', () => {
    const text = textOf([finding('q', { kept: false, verdict: 'unsure' })])
    assert.ok(text?.startsWith('**Question (major): Title q** (`src/uploader.ts:57`)'), text ?? '')
    assert.ok(text?.includes('Could you confirm whether it is a problem?'))
  })

  it('names a file with no line by its path alone', () => {
    assert.ok(textOf([finding('w', { line: null })])?.includes('(`src/uploader.ts`)'))
  })

  it('cleans it as a posted review is: no tag or backtick in a place, no HTML comment opening', () => {
    const text = textOf([finding('x', { file: 'a`b<c>.ts', text: 'T <!-- hide\nBody <!-- more' })])
    assert.ok(text?.includes("(`a'b&lt;c>.ts:57`)"), text ?? '')
    assert.ok(!text?.includes('<!--'), text ?? '')
  })

  it('is there only when nothing was posted to the author, and only when something is left to tell', () => {
    assert.ok(textOf([finding('k')], { postedKind: 'draft' }) !== null)
    assert.equal(textOf([finding('k')], { postedKind: 'comment' }), null)
    assert.equal(textOf([finding('k')], { postedKind: 'approval' }), null)
    assert.equal(textOf([finding('n', { severity: 'nit' })]), null)
    assert.equal(textOf([]), null)
  })

  it('stops at its size and says how many findings it left out', () => {
    const big = 'x'.repeat(3500)
    const many = Array.from({ length: 30 }, (_, i) => finding(`f${i}`, { text: `T${i}\n${big}` }))
    const text = textOf(many) ?? ''
    assert.ok(text.length <= AUTHOR_TEXT_CHARS + 200, String(text.length))
    assert.match(text, /\n\n\d+ more findings are not copied here\.$/)
  })
})
