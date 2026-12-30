// A trace or a list of the top-up whose answer is not read whole: what the record, the history line, the pull request
// page and the posted review say of it, and that nothing such a list read proves a file read.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { unfinishedNote } from '../../src/core/command-turn.js'
import { lensWhy, unreadAnswers } from '../../src/core/lensLine.js'
import type { LensRecord } from '../../src/core/panelResult.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import { writtenReview } from '../helpers/reviewBody.js'
import { HEAD, build, outcomeOf } from '../publishStepRig.js'
import { nameOf, namesOf, panelOf, review } from '../topUpRig.js'

const lost = { count: 2, reason: 'bad-line' } as const
const figures = { findings: 1, costUsd: 0.1, readCalls: 3 }

const records: LensRecord[] = [
  { lens: 'trace', ran: false, why: 'did not finish', unusable: 'not-an-object' },
  { lens: 'deep-trace', ran: false, why: 'did not finish', leftOut: lost },
  { lens: 'top-up', ran: true, ...figures, unfinished: 1, leftOut: { ...lost, count: 1 } },
  { lens: 'followup', ran: false, why: 'did not finish' },
]

const good = { id: 'f1', severity: 'minor', category: 'correctness', title: 't', body: 'b' }
const bad = { ...good, id: 'f2', line: 'two' }

describe('what is kept of why an answer was not read', () => {
  it('is reason words and counts', () => {
    assert.deepEqual(records.map(lensWhy), [
      'its answer could not be used (it was not in the agreed form)',
      '2 findings could not be read (a line that is not in the change)',
      '1 list did not finish or could not be read; 1 finding could not be read (a line that is not in the change)',
      'did not finish',
    ])
  })

  it('is said on the history line, each pass by name', () => {
    assert.equal(
      unfinishedNote(records),
      "; the trace reading's answer could not be used (it was not in the agreed form), so this review went on without it" +
        '; 2 findings of the deeper second reading could not be read (a line that is not in the change), so this review does not approve' +
        '; 1 finding of the top-up reading could not be read (a line that is not in the change)' +
        '; the follow-up reading did not finish, so every earlier finding stayed open',
    )
  })

  it('is read back on the pull request page without saying a pass did not run', () => {
    const lenses = [
      { lens: 'trace', ran: false, findings: null, why: lensWhy(records[0]!) },
      {
        lens: 'top-up',
        ran: true,
        findings: 1,
        why: '1 finding could not be read (a line that is not in the change)',
      },
    ]
    const detail = pullDetail({
      record: {
        jobId: 1,
        repo: 'acme/shop_api',
        number: 3,
        headSha: HEAD,
        baseSha: HEAD,
        gate: 'REVISE',
        reasons: [],
        findingsText: '',
        findings: [],
        draftText: '',
        coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
        lenses,
        postedKind: 'comment',
        reviewId: 1,
        model: null,
        costUsd: null,
        costPartial: false,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        createdAt: 1,
      },
      usage: [],
    })
    assert.deepEqual(
      detail?.passes.map((pass) => pass.result),
      ['its answer could not be used (it was not in the agreed form)'],
    )
  })

  it('is said in the folded part of a review, never with the reason word', () => {
    const body = writtenReview({
      footerStyle: 'full',
      unreadAnswers: unreadAnswers(records),
    })
    assert.match(
      body,
      /^The first reading's answer could not be used, so this review rests on the other passes\.$/m,
    )
    assert.match(body, /^2 of the second reading's findings could not be read\.$/m)
    assert.match(body, /^1 of the extra reading's findings could not be read\.$/m)
    assert.doesNotMatch(body, /not-an-object|bad-line/)
  })

  it('reaches the posted review through the publish step', async () => {
    const run = outcomeOf()
    run.panel.lenses.push(records[0]!)
    const t = build({ publish: 'post', outcome: run, footerStyle: 'full' })
    await t.step()
    assert.match(t.w.commented()[0]?.body ?? '', /^The first reading's answer could not be used/m)
  })
})

describe('a list of the top-up that lost a finding', () => {
  it('keeps what it could read, and leaves the files it opened unread', async () => {
    const { result } = await review(
      namesOf(4),
      (asked) => ({
        reads: asked.map(({ path }) => ({ path })),
        findings: [
          { ...good, path: nameOf(1), line: 2 },
          { ...bad, path: nameOf(1) },
        ],
      }),
      { options: { topup: 'always' } },
    )
    const panel = panelOf(result)
    const record = panel.lenses.find((lens) => lens.lens === 'top-up')
    assert.ok(record?.ran === true)
    assert.equal(record.leftOut?.reason, 'bad-line')
    assert.ok((record.leftOut?.count ?? 0) >= 1)
    assert.equal(panel.blocking.length, 1)
    assert.equal(panel.coverage.filesNotRead.length, 4, 'no file counts as read')
  })
})
