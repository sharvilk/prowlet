import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildReviewRecord, cleanForRecord } from '../../src/core/keptReview.js'
import { finding } from '../findingFixtures.js'
import { panelRun } from '../panelFixtures.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { NO_USAGE } from '../../src/core/usage.js'
import type { RunUsage } from '../../src/core/usage.js'

const TOKEN = `ghp_${'aB3dE6gH9'.repeat(4)}`
const HOME = '/Users/alice/work/app/secret.ts'
const ZERO_WIDTH = '​'

const job: ReviewJob = {
  jobId: 9,
  repo: { owner: 'Acme', name: 'Api' },
  number: 4,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 't',
  author: 'sam',
  via: 'user',
  asked: 0,
  defaultBranch: 'main',
}
const usage = (model: string, cost: number): RunUsage => ({
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 30,
  cacheWriteTokens: 40,
  costUsd: cost,
  turns: 1,
  durationMs: 1,
  apiDurationMs: 1,
  models: [
    {
      model,
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 40,
      costUsd: cost,
    },
  ],
})

describe('the record of a finished review', () => {
  it('holds the review’s own facts', () => {
    const { panel } = panelRun({
      kept: [finding('f1'), finding('n1', { severity: 'nit', path: 'src/b.ts', line: null })],
      dropped: [finding('d1')],
      read: ['src/a.ts'],
    })
    const rec = buildReviewRecord({
      job,
      panel,
      passUsage: [
        { usage: usage('claude-opus-5-5', 0.25) },
        { usage: usage('claude-sonnet-5-5', 0.5) },
      ],
      step: {
        outcome: { kind: 'draft', reviewId: 77, postedHead: job.headSha, repositoryId: '1' },
        draftText: 'body',
      },
      now: 123,
    })
    assert.deepEqual(
      [rec.jobId, rec.repo, rec.number, rec.headSha, rec.baseSha, rec.gate, rec.createdAt],
      [9, 'acme/api', 4, job.headSha, job.baseSha, panel.gate, 123],
    )
    assert.deepEqual(
      rec.findings.map((f) => [f.id, f.kept]),
      [
        ['f1', true],
        ['n1', true],
        ['d1', false],
      ],
    )
    assert.match(rec.findingsText, /\[major\] src\/a\.ts:11\ntitle f1\nbody f1/)
    assert.match(rec.findingsText, /\[major\] src\/a\.ts:11 \(refuted by the verifier\)/)
    assert.deepEqual([rec.postedKind, rec.reviewId, rec.draftText], ['draft', 77, 'body'])
    assert.deepEqual(rec.coverage.readInFull, ['src/a.ts'])
    assert.ok(rec.lenses.length >= 2)
    assert.equal(rec.model, 'claude-opus-5-5, claude-sonnet-5-5')
    assert.deepEqual([rec.costUsd, rec.inputTokens, rec.outputTokens], [0.75, 20, 40])
    assert.equal(rec.costPartial, false)
  })

  it('keeps how a big pull request was read, with the paths cut and counted', () => {
    const { panel } = panelRun({ kept: [finding('f1')] })
    panel.big = {
      lines: [],
      hold: 'big_not_reached',
      shape: 'removal',
      byFolder: false,
      nothingLooked: false,
      inPart: [],
      unread: [],
      partial: 1,
      outOfMoney: true,
      groups: 3,
      notReached: Array.from({ length: 250 }, (_, i) => `a${i}.ts`),
      skimmed: ['tests/fixtures/d.json'],
    }
    const { big } = buildReviewRecord({ job, panel, passUsage: [], step: {}, now: 1 }).coverage
    assert.deepEqual(
      [big?.groups, big?.notReached.length, big?.notReachedCount, big?.skimmed],
      [3, 200, 250, ['tests/fixtures/d.json']],
    )
    assert.deepEqual([big?.shape, big?.byFolder], ['removal', false])
  })

  it('lists a file of a big review once: not reached, read in part, or read', () => {
    const { panel } = panelRun({ kept: [], read: ['src/a.ts', 'src/half.ts'] })
    panel.coverage = {
      ...panel.coverage,
      filesCovered: ['src/a.ts', 'src/half.ts'],
      filesPartial: [],
      filesNotRead: ['src/far.ts', 'src/cut.ts'],
    }
    panel.big = {
      lines: [],
      hold: 'big_not_reached',
      shape: 'removal',
      byFolder: false,
      nothingLooked: false,
      inPart: ['src/half.ts', 'src/cut.ts'],
      unread: [],
      partial: 1,
      outOfMoney: true,
      groups: 1,
      notReached: ['src/far.ts'],
      skimmed: [],
    }
    const { coverage } = buildReviewRecord({ job, panel, passUsage: [], step: {}, now: 1 })
    assert.deepEqual(coverage.readInFull, ['src/a.ts'])
    assert.deepEqual(coverage.diffOnly, [])
    assert.deepEqual(coverage.big?.notReached, ['src/far.ts'])
    assert.deepEqual(
      [coverage.big.inPart, coverage.big.inPartCount],
      [['src/half.ts', 'src/cut.ts'], 2],
    )
  })

  it('keeps a diagram apart, marks a dismissed finding, and keeps the fold setting it was written with', () => {
    const { panel } = panelRun({ kept: [finding('f1', { diagram: 'a \\/ b' })] })
    const first = panel.blocking[0]
    assert.ok(first)
    panel.dismissed = [{ finding: { ...first, id: 'g1' }, held: 'blocking', at: 5 }]
    const rec = buildReviewRecord({
      job,
      panel,
      passUsage: [],
      step: {},
      foldDuplicates: false,
      now: 1,
    })
    assert.equal(rec.findings[0]?.diagram, 'a \\/ b')
    assert.equal(rec.findings[0]?.text.endsWith('\na \\/ b'), true)
    assert.deepEqual(
      rec.findings.map((f) => [f.id, f.dismissed ?? false]),
      [
        ['f1', false],
        ['g1', true],
      ],
    )
    assert.equal(rec.coverage.foldDuplicates, false)
    const plain = buildReviewRecord({ job, panel, passUsage: [], step: {}, now: 1 })
    assert.equal('foldDuplicates' in plain.coverage, false)
  })

  it('keeps the tie-break’s severity and cleaned reason with the finding it settled, and notes it in the text', () => {
    const { panel } = panelRun({ lowered: [finding('f1')] })
    const settled = panel.nits[0]
    assert.ok(settled)
    settled.tiebreak = { severity: 'nit', reason: `opened src/a.ts:11 ${HOME} ${TOKEN}` }
    const rec = buildReviewRecord({ job, panel, passUsage: [], step: {}, now: 1 })
    const kept = rec.findings[0]?.tiebreak
    assert.equal(kept?.severity, 'nit')
    assert.ok(
      kept !== undefined && !kept.reason.includes(TOKEN) && !kept.reason.includes('/Users/alice'),
    )
    assert.ok(
      rec.findingsText.includes('(the tie-break settled this issue as nit: opened src/a.ts:11'),
    )
    const plain = buildReviewRecord({
      job,
      panel: panelRun({ lowered: [finding('f1')] }).panel,
      passUsage: [],
      step: {},
      now: 1,
    })
    assert.equal(plain.findings[0]?.tiebreak, undefined)
    assert.ok(!plain.findingsText.includes('tie-break'))
  })

  it('writes whether a nit was lowered on every nit, and nothing on a finding above a nit', () => {
    const lowered = panelRun({ lowered: [finding('f1')] }).panel
    const record = buildReviewRecord({ job, panel: lowered, passUsage: [], step: {}, now: 1 })
    assert.equal(record.findings[0]?.lowered, true)
    const plain = panelRun({ kept: [finding('n1', { severity: 'nit' })] }).panel
    const kept = buildReviewRecord({ job, panel: plain, passUsage: [], step: {}, now: 1 })
    assert.equal(kept.findings[0]?.lowered, false)
    const major = panelRun({ kept: [finding('b1', { severity: 'major' })] }).panel
    const big = buildReviewRecord({ job, panel: major, passUsage: [], step: {}, now: 1 })
    assert.equal('lowered' in (big.findings[0] ?? {}), false)
  })

  it('says nothing was posted when no outcome and no body exist, and maps each outcome kind', () => {
    const { panel } = panelRun()
    const build = (step: Parameters<typeof buildReviewRecord>[0]['step']) =>
      buildReviewRecord({ job, panel, passUsage: [], step, now: 1 })
    const outcome = (
      kind: 'approved' | 'posted' | 'draft' | 'needs_you',
      reviewId: number | null,
    ) => ({
      outcome: { kind, reviewId, postedHead: job.headSha, repositoryId: '1' },
    })
    assert.equal(build({}).postedKind, 'nothing')
    assert.equal(build(outcome('approved', 1)).postedKind, 'approval')
    assert.equal(build(outcome('posted', 1)).postedKind, 'comment')
    assert.equal(build(outcome('draft', 1)).postedKind, 'draft')
    assert.equal(build(outcome('needs_you', 1)).postedKind, 'draft')
    assert.equal(build(outcome('needs_you', null)).postedKind, 'nothing')
    const none = build({})
    assert.deepEqual([none.model, none.inputTokens, none.draftText], [null, null, null])
    assert.equal(none.costUsd, null, 'never the panel’s budget share')
    assert.equal(none.costPartial, false)
  })

  it('marks a review handed to the owner (an outcome or a notice that it needs them) and no other', () => {
    const { panel } = panelRun()
    const build = (step: Parameters<typeof buildReviewRecord>[0]['step']) =>
      buildReviewRecord({ job, panel, passUsage: [], step, now: 1 }).coverage.handedOver
    const outcome = (kind: 'approved' | 'posted' | 'draft' | 'needs_you') => ({
      outcome: { kind, reviewId: null, postedHead: job.headSha, repositoryId: '1' },
    })
    assert.equal(build(outcome('needs_you')), true)
    // text that matched the safety scan makes a posted review no evidence either
    assert.equal(build({ ...outcome('posted'), scanHeld: true }), true)
    assert.equal(
      build({ notification: { kind: 'needs_you' } }),
      true,
      'no outcome, only the notice',
    )
    for (const kind of ['approved', 'posted', 'draft'] as const) {
      assert.equal(build(outcome(kind)), undefined, kind)
    }
    assert.equal(build({}), undefined)
    assert.equal(build({ notification: { kind: 'posted' } }), undefined)
    assert.equal(
      build({ ...outcome('posted'), notification: { kind: 'needs_you' } }),
      undefined,
      'the outcome says what happened',
    )
  })

  it('keeps the keys its own follow-up answered fixed, and only those', () => {
    const entry = (key: string, status: 'fixed' | 'still' | 'unsure') => ({
      key,
      title: 't',
      path: 'p',
      severity: 'major' as const,
      status,
      cited: status === 'fixed' ? 'src/a.ts:1' : '',
    })
    const withEntries = (entries: ReturnType<typeof entry>[]) =>
      buildReviewRecord({
        job,
        panel: panelRun({ earlier: { entries } }).panel,
        passUsage: [],
        step: {},
        now: 1,
      }).coverage.answeredFixed
    assert.deepEqual(
      withEntries([entry('k1', 'fixed'), entry('k2', 'still'), entry('k3', 'unsure')]),
      ['k1'],
    )
    assert.equal(withEntries([entry('k2', 'still')]), undefined)
    assert.equal(withEntries([]), undefined)
  })

  it('stores no raw token, home path or hidden character, in a finding, the coverage or the draft', () => {
    const { panel } = panelRun({
      kept: [
        finding('f1', {
          title: `leaks ${TOKEN}`,
          body: `see ${HOME} and a${ZERO_WIDTH}b`,
          path: 'src/a.ts',
        }),
      ],
    })
    const rec = buildReviewRecord({
      job,
      panel,
      passUsage: [],
      step: { draftText: `Draft with ${TOKEN} in ${HOME}${ZERO_WIDTH}` },
      now: 1,
    })
    const everything = JSON.stringify(rec)
    for (const raw of [TOKEN, HOME, '/Users/alice', ZERO_WIDTH]) {
      assert.ok(!everything.includes(raw), `${raw.slice(0, 8)} must not be stored`)
    }
    assert.match(rec.findingsText, /REDACTED/)
    assert.match(rec.draftText ?? '', /REDACTED/)
    assert.match(rec.findingsText, /ab/, 'the hidden character is removed, the text kept')
  })

  it('cleans hidden characters first, so a token split by one cannot slip past', () => {
    const split = `${TOKEN.slice(0, 6)}${ZERO_WIDTH}${TOKEN.slice(6)}`
    assert.ok(!cleanForRecord(split).includes(TOKEN.slice(6)))
  })

  it('keeps the selector of a review\u2019s own sign at the start of a title line, and nowhere else', () => {
    const own =
      '### \u{1F6E0}\u{FE0F} One fix before this merges\n\u{21A9}\u{FE0F} Approval taken back.'
    assert.equal(cleanForRecord(own), own)
    const elsewhere =
      'a \u{1F6E0}\u{FE0F} b\n\u{1F6E0}\u{FE0F}b\n### x\u{FE0F} y\n\u{1F6E0}\u{FE0F}\u{FE0F} z'
    assert.equal(cleanForRecord(elsewhere), 'a \u{1F6E0} b\n\u{1F6E0}b\n### x y\n\u{1F6E0} z')
  })

  it('marks a cost some pass did not report as partial', () => {
    const { panel } = panelRun()
    const rec = buildReviewRecord({
      job,
      panel,
      passUsage: [{ usage: usage('claude-opus-5-5', 0.25) }, { usage: NO_USAGE }],
      step: {},
      now: 1,
    })
    assert.deepEqual([rec.costUsd, rec.costPartial], [0.25, true])
  })

  it('cleans the paths too: coverage (read, partial, not opened) and a finding’s id and path', () => {
    const dirty = (name: string) => `${name}${ZERO_WIDTH}/${TOKEN} ${HOME}`
    const { panel: base } = panelRun({ kept: [finding('f1')] })
    const panel = {
      ...base,
      blocking: base.blocking.map((f) => ({ ...f, id: dirty('id'), path: dirty('src') })),
      coverage: {
        ...base.coverage,
        filesCovered: [dirty('covered')],
        filesPartial: [dirty('partial')],
        filesNotRead: [dirty('unread')],
        notOpened: [
          { path: dirty('gone'), reason: 'deleted' as const },
          { path: dirty('bin'), reason: 'binary' as const },
        ],
      },
    }
    const rec = buildReviewRecord({ job, panel, passUsage: [], step: {}, now: 1 })
    const everything = JSON.stringify(rec)
    for (const raw of [TOKEN, '/Users/alice', ZERO_WIDTH]) {
      assert.ok(!everything.includes(raw), `${raw.slice(0, 8)} must not be stored`)
    }
    assert.equal(rec.coverage.readInFull.length, 1)
    assert.equal(rec.coverage.diffOnly.length, 2)
    assert.equal(rec.coverage.deleted.length + rec.coverage.binary.length, 2)
  })

  it('keeps where the scan hit, with the path cleaned like any stored text, and nothing when it did not stop the review', () => {
    const { panel } = panelRun({ kept: [finding('f1')] })
    const scan = {
      total: 7,
      signals: [
        {
          source: 'added-line' as const,
          code: 'bom-inside',
          path: `${HOME}${ZERO_WIDTH}`,
          line: 38,
          cp: 0xfeff,
        },
        { source: 'body' as const, code: 'ignore-prior', line: 2 },
      ],
    }
    const rec = buildReviewRecord({ job, panel, passUsage: [], step: { scan }, now: 1 })
    assert.equal(rec.coverage.scan?.total, 7)
    assert.deepEqual(rec.coverage.scan?.signals[1], {
      source: 'body',
      code: 'ignore-prior',
      line: 2,
    })
    const first = rec.coverage.scan?.signals[0]
    assert.deepEqual([first?.line, first?.cp], [38, 0xfeff])
    assert.ok(
      first?.path !== undefined &&
        !first.path.includes('/Users/alice') &&
        !first.path.includes(ZERO_WIDTH),
    )
    const none = buildReviewRecord({ job, panel, passUsage: [], step: {}, now: 1 })
    assert.equal('scan' in none.coverage, false)
  })
})
