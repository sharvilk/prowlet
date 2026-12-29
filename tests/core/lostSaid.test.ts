// What a review says when a finding is known to be lost: no check reads as having found nothing, no wording says a
// pass did not finish where it did, and nothing approves on a trace or a list that lost one.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { notApprovedSentence, publicNotApprovedSentence } from '../../src/core/approvalGates.js'
import type { LensRecord, PanelResult } from '../../src/core/panelResult.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { writtenReview } from '../helpers/reviewBody.js'
import { HEAD, build } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { namesOf, panelOf, review } from '../topUpRig.js'
import type { Rig } from '../topUpRig.js'

const lost = {
  id: 'f1',
  severity: 'blocker',
  category: 'security',
  title: 'Refund paid twice',
  body: 'b',
  path: 'src/f01.ts',
  line: 'two',
}

async function published(setup: Setup, rig: Rig) {
  const { result } = await review(
    namesOf(3),
    (asked) => ({ reads: asked.map(({ path }) => ({ path })) }),
    rig,
  )
  const panel = { ...panelOf(result), head: HEAD }
  const built = build({ ...setup, outcome: { panel, diff: result.ok ? result.diff : '' } })
  return { panel, step: await built.step(), w: built.w }
}

const traceLoses: Rig = {
  options: { trace: true, topup: 'for_approval' },
  trace: () => ({ findings: [lost] }),
}

describe('a finding the extra reading lost', () => {
  for (const footerStyle of ['full', 'names'] as const) {
    it(`leaves no check reading as nothing found (${footerStyle})`, () => {
      const body = writtenReview({
        lensesRan: ['correctness', 'trace'],
        footerStyle,
        unreadAnswers: [{ reading: 'extra', count: 1 }],
      })
      assert.match(body, /nothing else found/)
      assert.doesNotMatch(body, /nothing found/)
    })
  }
})

describe('a lost finding that no check of the footer can carry', () => {
  it('leaves no other check reading as nothing found', () => {
    const body = writtenReview({
      lensesRan: ['correctness'],
      unreadAnswers: [{ reading: 'second', count: 1 }],
    })
    assert.match(body, /bugs: nothing else found/)
  })
})

describe('a pass that finished and was not read whole', () => {
  it('is not said only to have not finished, in a large review', () => {
    const whole = /did not finish or could not be read whole/
    assert.match(publicNotApprovedSentence('big_pass_failed', []), whole)
    assert.match(notApprovedSentence('big_pass_failed', []), whole)
  })

  it('has one account of an unusable second reading, in the lead, About and the notice', () => {
    const body = writtenReview({
      notApproved: 'light_read',
      unreadAnswers: [{ reading: 'second' }],
    })
    assert.match(body, /Not approved: the second, deeper reading's answer could not be used\./)
    assert.match(body, /^The second reading's answer could not be used/m)
    assert.doesNotMatch(body, /did not finish/)
  })

  it('says the same to the owner', async () => {
    let call = 0
    const { panel, step } = await published(
      { publish: 'post', approve: true },
      {
        options: { trace: true, wouldApprove: async () => true },
        trace: () => (call++ === 0 ? {} : { fail: 'garbage' }),
      },
    )
    assert.equal(panel.deepTrace, 'failed')
    const summary = step.notification?.summary ?? ''
    assert.match(summary, /the second, deeper reading's answer could not be used/)
    assert.doesNotMatch(summary, /did not finish/)
  })
})

describe('a trace that lost a finding, where nothing asks whether to read again', () => {
  it('is not approved', async () => {
    const { panel, w } = await published({ publish: 'post', approve: true }, traceLoses)
    assert.equal(panel.deepTrace, undefined)
    assert.deepEqual(w.approved(), [])
  })
})

describe('a list that could not be used beside others that answered', () => {
  it('is kept on the record and holds the approval where nothing asks to read again', async () => {
    let lists = 0
    const { result } = await review(
      namesOf(40),
      (asked) =>
        lists++ === 0 ? { fail: 'garbage' } : { reads: asked.map(({ path }) => ({ path })) },
      { options: { topup: 'always' } },
    )
    const panel = { ...panelOf(result), head: HEAD }
    assert.ok(lists > 1)
    const record = panel.lenses.find((lens) => lens.lens === 'top-up')
    assert.ok(record?.ran === true)
    assert.equal(record.unusable, 'not-json')
    const verdict = panelVerdict(panel)
    assert.ok(verdict.ok)
    assert.equal(verdict.verdict.lightRead, true)
  })
})

describe('the verdict of a trace or a list that was not read whole', () => {
  const base = async (): Promise<PanelResult> =>
    panelOf((await review(namesOf(1), () => ({}))).result)
  const figures = { findings: 0, costUsd: 0, readCalls: 0 }
  const leftOut = { count: 1, reason: 'bad-line' as const }
  const unusable = 'not-json' as const

  for (const lens of ['trace', 'top-up'] as const) {
    const records: [string, LensRecord][] = [
      ['lost a finding', { lens, ran: true, ...figures, leftOut }],
      [
        'had an answer that could not be used',
        { lens, ran: false, why: 'did not finish', unusable },
      ],
      ['had one such answer among others', { lens, ran: true, ...figures, unusable }],
    ]
    for (const [name, record] of records) {
      for (const deepTrace of [undefined, 'done', 'failed', 'not_run'] as const) {
        it(`${lens} ${name}, second reading ${deepTrace ?? 'not asked for'}`, async () => {
          const panel = await base()
          const verdict = panelVerdict({
            ...panel,
            head: HEAD,
            lenses: [record],
            ...(deepTrace === undefined ? {} : { deepTrace }),
          })
          assert.ok(verdict.ok)
          assert.equal(verdict.verdict.lightRead === true, deepTrace !== 'done')
          assert.equal(verdict.verdict.unfinishedRead === true, deepTrace === 'failed')
        })
      }
    }
  }
})

describe('the title and the lead where a finding is lost', () => {
  const extra = [{ reading: 'extra' as const, count: 1 }]

  it('claim no more than what was read', () => {
    const body = writtenReview({ lensesRan: ['correctness'], unreadAnswers: extra })
    assert.match(body, /Nothing else to fix/)
    assert.match(body, /nothing else in what was read has to change/)
  })

  it('are as ever where a clean reading followed', () => {
    const body = writtenReview({
      lensesRan: ['correctness'],
      unreadAnswers: [{ reading: 'extra', count: 1, readAgain: true }],
    })
    assert.match(body, /✅ Nothing to fix/)
    assert.match(body, /nothing in them has to change/)
  })
})

describe('a repository that only leaves drafts, where the only finding was lost', () => {
  it('tells its owner that a finding could not be read', async () => {
    const { step } = await published({ publish: 'draft' }, traceLoses)
    assert.match(step.notification?.summary ?? '', /1 finding could not be read/)
  })
})
