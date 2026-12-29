// What the pull request page shows of the newest review, from what was stored: findings with the lenses that found
// them, one row per recorded pass with its result, time and cost, and the draft waiting for the owner. A value that
// was never stored is absent, not guessed.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DETAIL_FINDINGS, PASS_ORDER, pullDetail, waitingDraft } from '../../src/core/pullDetail.js'
import type { KeptFinding, NewReviewRecord, StoredOutcome } from '../../src/core/watch-ports.js'
import type { StoredPassUsage } from '../../src/core/watch-types.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const HEAD = 'a'.repeat(40)

const finding = (over: Partial<KeptFinding> = {}): KeptFinding => ({
  id: 'f1',
  severity: 'major',
  category: 'correctness',
  file: 'src/uploader.ts',
  line: 57,
  endLine: null,
  text: 'The retry runs after the upload\nA failed upload is retried once the file is gone.',
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

const record = (over: Partial<NewReviewRecord> = {}): NewReviewRecord => ({
  jobId: 7,
  repo: 'acme/api',
  number: 412,
  headSha: HEAD,
  baseSha: 'c'.repeat(40),
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  findingsText: '',
  findings: [finding()],
  draftText: 'body',
  coverage: {
    readInFull: ['src/uploader.ts'],
    diffOnly: ['docs/a.md'],
    deleted: [],
    binary: [],
  },
  lenses: [
    { lens: 'correctness', ran: true, findings: 1, why: null },
    { lens: 'security', ran: false, findings: null, why: 'no risk files' },
  ],
  postedKind: 'draft',
  reviewId: 5150,
  model: 'claude-x',
  costUsd: 1.5,
  costPartial: false,
  inputTokens: 1,
  outputTokens: 12_345,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  createdAt: T0,
  ...over,
})

const pass = (name: string, over: Partial<StoredPassUsage> = {}): StoredPassUsage => ({
  jobId: 7,
  attempt: 1,
  pass: name,
  at: T0,
  outcome: 'done',
  repo: 'acme/api',
  number: 412,
  inputTokens: 1,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0.25,
  turns: 1,
  durationMs: 41_000,
  apiDurationMs: 40_000,
  models: [],
  ...over,
})

describe('pullDetail', () => {
  it('is null when no review was kept', () => {
    assert.equal(pullDetail({ record: null, usage: [] }), null)
  })

  it('splits a finding into title and explanation and names the lenses that found it', () => {
    const detail = pullDetail({
      record: record({
        findings: [
          finding({ id: 'a', lens: 'correctness' }),
          finding({ id: 'b', lens: 'security', sameAs: 'a' }),
          finding({ id: 'c', lens: 'intent', text: 'Only a title' }),
        ],
      }),
      usage: [],
    })
    const [a, b, c] = detail?.findings ?? []
    assert.equal(a?.title, 'The retry runs after the upload')
    assert.equal(a?.body, 'A failed upload is retried once the file is gone.')
    assert.deepEqual(a?.foundBy, ['correctness', 'security'])
    assert.deepEqual(b?.foundBy, ['security', 'correctness'])
    assert.deepEqual([c?.title, c?.body, c?.foundBy], ['Only a title', '', ['intent']])
    assert.equal('excerpt' in (a ?? {}), false, 'no code excerpt is kept, so none is invented')
  })

  it('keeps a refuted finding marked, and the tie-break reason when one settled it', () => {
    const detail = pullDetail({
      record: record({
        findings: [
          finding({ kept: false, verdict: 'refuted' }),
          finding({ id: 'g', tiebreak: { severity: 'nit', reason: 'cosmetic' } }),
        ],
      }),
      usage: [],
    })
    assert.equal(detail?.findings[0]?.kept, false)
    assert.deepEqual(detail?.findings[1]?.tiebreak, { severity: 'nit', reason: 'cosmetic' })
  })

  it('cuts the findings and says so', () => {
    const many = Array.from({ length: DETAIL_FINDINGS + 3 }, (_, i) => finding({ id: `f${i}` }))
    const detail = pullDetail({ record: record({ findings: many }), usage: [] })
    assert.equal(detail?.findings.length, DETAIL_FINDINGS)
    assert.equal(detail?.findingsCut, true)
  })

  it('builds one row per recorded pass of the newest attempt, in the order a review runs them', () => {
    const detail = pullDetail({
      record: record(),
      usage: [
        pass('verifier'),
        pass('trace', { durationMs: 41_000 }),
        pass('correctness', { durationMs: 20_000, costUsd: 0.5 }),
        pass('correctness', { durationMs: 32_000, costUsd: 0.25 }),
        pass('trace', { attempt: 1, jobId: 99 }),
        pass('trace', { attempt: 0 }),
      ],
    })
    assert.equal(detail?.attempt, 1)
    assert.deepEqual(
      detail?.passes.map((p) => [p.pass, p.ran, p.result, p.durationMs, p.costUsd]),
      [
        ['trace', true, null, 41_000, 0.25],
        ['correctness', true, '1 found', 52_000, 0.75],
        ['security', false, 'not run: no risk files', null, null],
        ['verifier', true, 'kept 1, dropped 0', 41_000, 0.25],
      ],
    )
    assert.equal(detail?.totalMs, 41_000 + 52_000 + 41_000)
  })

  it('says beside what a lens found that one of its lists did not finish or could not be read', () => {
    const lenses = [
      { lens: 'top-up', ran: true, findings: 2, why: '1 list did not finish or could not be read' },
    ]
    const detail = pullDetail({ record: record({ lenses }), usage: [pass('top-up')] })
    assert.equal(detail?.passes[0]?.result, '2 found; 1 list did not finish or could not be read')
  })

  it('does not call a pass that began and brought nothing usable "not run"', () => {
    const lenses = [
      { lens: 'trace', ran: false, findings: null, why: 'did not finish' },
      { lens: 'scrutiny', ran: false, findings: null, why: 'no risk files' },
    ]
    const detail = pullDetail({ record: record({ lenses }), usage: [pass('trace')] })
    assert.deepEqual(
      detail?.passes.map((p) => [p.pass, p.result]),
      [
        ['trace', 'did not finish'],
        ['scrutiny', 'not run: no risk files'],
      ],
    )
  })

  it('takes only the newest attempt of the job', () => {
    const detail = pullDetail({
      record: record(),
      usage: [pass('trace', { attempt: 1 }), pass('correctness', { attempt: 2 })],
    })
    assert.equal(detail?.attempt, 2)
    assert.deepEqual(
      detail?.passes.map((p) => p.pass),
      ['correctness', 'security'],
    )
  })

  it('leaves out what was not stored: a result for the trace, a cost no pass reported, the attempt without rows', () => {
    const detail = pullDetail({
      record: record({ costUsd: null }),
      usage: [pass('trace', { costUsd: null, durationMs: null })],
    })
    assert.deepEqual(detail?.passes[0], {
      pass: 'trace',
      ran: true,
      result: null,
      durationMs: null,
      costUsd: null,
    })
    assert.equal(detail?.totalMs, null)
    assert.equal(detail?.costUsd, null)
    assert.equal(pullDetail({ record: record(), usage: [] })?.attempt, null)
  })

  it('words the cross-exam and the tie-break from the findings they changed', () => {
    const detail = pullDetail({
      record: record({
        findings: [
          finding({ id: 'a' }),
          finding({ id: 'b', sameAs: 'a', tiebreak: { severity: 'minor', reason: 'r' } }),
        ],
      }),
      usage: [pass('cross'), pass('tiebreak')],
    })
    assert.deepEqual(
      detail?.passes.map((p) => [p.pass, p.result]),
      [
        ['security', 'not run: no risk files'],
        ['cross', 'linked 1 as repeats of another finding'],
        ['tiebreak', 'settled 1'],
      ],
    )
  })

  it('names the files only the reading pass opened', () => {
    const detail = pullDetail({
      record: record({
        coverage: {
          readInFull: ['src/a.ts'],
          diffOnly: ['docs/a.md', 'tests/a.test.ts'],
          openedOnly: ['docs/a.md'],
          deleted: [],
          binary: [],
        },
      }),
      usage: [],
    })
    assert.deepEqual(detail?.filesDiffOnly, ['docs/a.md', 'tests/a.test.ts'])
    assert.deepEqual(detail?.filesOpenedOnly, ['docs/a.md'])
    const plain = pullDetail({ record: record(), usage: [] })
    assert.deepEqual(plain?.filesOpenedOnly, [])
  })

  it('lists a big review’s passes in order and what it left out', () => {
    const big = {
      groups: 2,
      notReached: Array.from({ length: 60 }, (_, i) => `a${i}.ts`),
      notReachedCount: 60,
      skimmed: ['tests/fixtures/d.json'],
      skimmedCount: 1,
    }
    const made = record()
    const detail = pullDetail({
      record: { ...made, coverage: { ...made.coverage, big } },
      usage: [],
    })
    assert.equal(detail?.big?.notReached.length, 40)
    assert.equal(detail?.big?.notReachedCount, 60)
    // A record made before the shape was kept says nothing of it.
    assert.equal(detail?.big?.planned, undefined)
    const shaped = (byFolder: boolean): string | undefined =>
      pullDetail({
        record: {
          ...made,
          coverage: { ...made.coverage, big: { ...big, shape: 'removal', byFolder } },
        },
        usage: [],
      })?.big?.planned
    assert.equal(shaped(false), 'planned as mostly a removal')
    assert.equal(shaped(true), 'no plan could be made, so it was grouped by folder')
    assert.equal(pullDetail({ record: made, usage: [] })?.big, null)
    const order = ['diagnosis', 'trace', 'lighter', 'skimmed', 'across', 'cross'] as const
    assert.deepEqual(
      order.map((pass) => PASS_ORDER.indexOf(pass)),
      order.map((pass) => PASS_ORDER.indexOf(pass)).sort((a, b) => a - b),
    )
    assert.ok(order.every((pass) => PASS_ORDER.includes(pass)))
  })

  it('lists the files read, cut at a limit', () => {
    const detail = pullDetail({
      record: record({
        coverage: {
          readInFull: Array.from({ length: 60 }, (_, i) => `a${i}.ts`),
          diffOnly: [],
          deleted: [],
          binary: [],
        },
      }),
      usage: [],
    })
    assert.equal(detail?.filesInFull.length, 40)
    assert.equal(detail?.filesCut, true)
  })
})

const outcome = (over: Partial<StoredOutcome>): StoredOutcome => ({
  jobId: 1,
  repo: 'acme/api',
  number: 412,
  kind: 'draft',
  reviewId: 5150,
  postedHead: HEAD,
  repositoryId: '5001',
  baseRef: 'main',
  baseEnded: false,
  outcomeAt: T0,
  approvalSettled: false,
  ...over,
})

describe('waitingDraft', () => {
  it('is the newest outcome when it is a private draft with a review id', () => {
    assert.deepEqual(waitingDraft([outcome({})]), {
      reviewId: 5150,
      headSha: HEAD,
      jobId: 1,
    })
    assert.deepEqual(waitingDraft([outcome({ kind: 'needs_you' })]), {
      reviewId: 5150,
      headSha: HEAD,
      jobId: 1,
    })
  })

  it('is null for no outcome, a posted or approved one, one with no review id, and a draft that a newer outcome replaced', () => {
    assert.equal(waitingDraft([]), null)
    assert.equal(waitingDraft([outcome({ kind: 'posted' })]), null)
    assert.equal(waitingDraft([outcome({ kind: 'approved' })]), null)
    assert.equal(waitingDraft([outcome({ kind: 'needs_you', reviewId: null })]), null)
    assert.equal(
      waitingDraft([
        outcome({ jobId: 1 }),
        outcome({ jobId: 2, kind: 'posted', outcomeAt: T0 + 1 }),
      ]),
      null,
    )
  })
})

describe('a finding with a diagram', () => {
  const diagram = 'a \\/ b\n  \\_ c'
  const withDiagram = (over: Partial<KeptFinding> = {}): KeptFinding =>
    finding({
      text: `The retry runs after the upload\nA retry runs once the file is gone\\.\n${diagram}`,
      diagram,
      ...over,
    })

  it('undoes the escaping in the title and the explanation and leaves the diagram as it was kept', () => {
    const detail = pullDetail({ record: record({ findings: [withDiagram()] }), usage: [] })
    const card = detail?.findings[0]
    assert.equal(card?.body, `A retry runs once the file is gone.\n${diagram}`)
  })

  it('keeps a diagram under a finding that has no explanation', () => {
    const only = withDiagram({ text: `Only a title\n\n${diagram}` })
    const card = pullDetail({ record: record({ findings: [only] }), usage: [] })?.findings[0]
    assert.equal(card?.title, 'Only a title')
    assert.equal(card?.body, diagram)
  })

  it('reads a record made before the field as it did', () => {
    const old = withDiagram()
    delete old.diagram
    const card = pullDetail({ record: record({ findings: [old] }), usage: [] })?.findings[0]
    assert.equal(card?.body.includes('\\'), false)
  })
})
