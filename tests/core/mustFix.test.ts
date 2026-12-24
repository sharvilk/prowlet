// "Must this be fixed before merging?": what the refuter is asked, what is read from its answer, and what the panel and
// the review record keep of it. No answer is never "it can follow".

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildReviewRecord } from '../../src/core/keptReview.js'
import { parseVerdicts } from '../../src/core/passOutput.js'
import { MUST_FIX_LIMIT, MUST_FIX_QUESTION, disprovePrompt } from '../../src/core/prompts.js'
import { finding } from '../findingFixtures.js'
import { AGREED, confirming, panelWith, reporting } from '../mustFixRig.js'
import { JOB } from '../publishStepRig.js'

const times = (text: string, part: string): number => text.split(part).length - 1

describe('the question put to the refuter', () => {
  const prompt = disprovePrompt({ title: 't', body: '', commitMessages: [], diff: '' }, [
    finding('F1'),
  ])

  it('is there once, before the verdict instructions, and the answer format carries it', () => {
    assert.equal(times(prompt, MUST_FIX_QUESTION), 1)
    assert.ok(
      prompt.indexOf(MUST_FIX_QUESTION) < prompt.indexOf('For each finding give a verdict.'),
    )
    assert.match(prompt, /"must_fix":false,"must_fix_kind":"none","must_fix_why":"one sentence"/)
    assert.match(prompt, /or answer "unsure" also decide "must_fix"/)
  })
})

describe('reading the answer', () => {
  const read = (more: Record<string, unknown>, verdict = 'confirmed') => {
    const parsed = parseVerdicts(
      JSON.stringify({
        verdicts: [{ id: 'F1', verdict, rests_on: 'code', reason: 'src/a.ts:1', ...more }],
      }),
      [finding('F1')],
    )
    assert.ok(parsed.ok, JSON.stringify(parsed))
    return parsed.value.verdicts[0]?.mustFix
  }

  it('takes a boolean and its sentence, whatever else the answer holds', () => {
    assert.deepEqual(read({ must_fix: true, must_fix_why: 'Old links stay valid.', extra: 1 }), {
      must: true,
      why: 'Old links stay valid.',
    })
    assert.deepEqual(read({ must_fix: false }), { must: false, why: '' })
    assert.equal(read({ must_fix: false }, 'unsure')?.must, false)
  })

  it('is no answer when must_fix is missing, not a boolean, or on a refutation', () => {
    for (const value of [undefined, 'false', 'no', 0, null, {}]) {
      assert.equal(read({ must_fix: value, must_fix_why: 'x' }), undefined, String(value))
    }
    assert.equal(read({ must_fix: false }, 'refuted'), undefined)
  })

  it('drops an odd sentence and keeps the review', () => {
    assert.deepEqual(read({ must_fix: true, must_fix_why: 'x'.repeat(MUST_FIX_LIMIT + 1) }), {
      must: true,
      why: '',
    })
    assert.equal(read({ must_fix: true, must_fix_why: 7 })?.why, '')
  })

  it('cleans the sentence: no markup, secret or home path gets through', () => {
    const why =
      read({
        must_fix: true,
        must_fix_why: `<img src=x>\nsee /Users/someone/notes and ghp_${'a'.repeat(36)}`,
      })?.why ?? ''
    assert.doesNotMatch(why, /<img|\n|someone|ghp_aaaa/)
  })
})

describe('what the panel keeps', () => {
  const run = async (verify: string, severity = 'minor') => {
    const { panel } = await panelWith({ correctness: reporting(severity), cross: AGREED, verify })
    return panel
  }

  it('keeps the answer on the finding it was given for, and in the record', async () => {
    const panel = await run(confirming({ must_fix: false, must_fix_why: 'It can follow.' }))
    assert.deepEqual(panel.blocking[0]?.mustFix, { must: false, why: 'It can follow.' })
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    assert.deepEqual(record.findings[0]?.mustFix, { must: false, why: 'It can follow.' })
  })

  it('records a finding above a nit with no answer as not answered', async () => {
    const panel = await run(confirming({}))
    assert.equal(panel.blocking[0]?.mustFix, undefined)
    const record = buildReviewRecord({ job: JOB, panel, passUsage: [], step: {}, now: 1 })
    assert.equal(record.findings[0]?.mustFix, null)
  })

  it('takes no "it can follow" from a pass that did not open the file', async () => {
    const panel = await run(confirming({ must_fix: false }, false))
    assert.equal(panel.blocking[0]?.mustFix, undefined)
  })

  it('takes "fix it first" whether or not the file was opened', async () => {
    const panel = await run(confirming({ must_fix: true }, false))
    assert.equal(panel.blocking[0]?.mustFix?.must, true)
  })

  it('takes no answer from a finder, and none past the number the refuter is given', async () => {
    const { panel } = await panelWith(
      { correctness: reporting('minor'), cross: AGREED, verify: confirming({ must_fix: false }) },
      { maxVerifiedFindings: 0 },
    )
    assert.equal(panel.blocking[0]?.mustFix, undefined)
  })
})
