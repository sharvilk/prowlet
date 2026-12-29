// A review whose text had values replaced with markers goes on like any other: it posts, writes its private draft,
// and may approve. The public text carries one neutral line, and only when it shows a marker; the owner's notice
// names the kinds and counts over every pass.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { NO_SIGNALS } from '../../src/core/findings.js'
import { redactionClause } from '../../src/core/publishStep.js'
import { finding } from '../findingFixtures.js'
import { blocker, build, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { REDACTED_NOTE } from '../../src/core/reviewText.js'

const SIGNALS = { ...NO_SIGNALS, secrets: 2, redactionKinds: { secret: 2 } }
const redacted = (kept: ReturnType<typeof blocker>[] = []) => outcomeOf({ kept, signals: SIGNALS })

const POST: Setup = { publish: 'post' }
const APPROVE: Setup = { publish: 'post', approve: true }

const SHOWN = (id: string) =>
  finding(id, { severity: 'major', body: 'the value is REDACTED-secret here' })
const SHOWN_NIT = (id: string) =>
  finding(id, { severity: 'nit', body: 'the value is REDACTED-secret here' })

const KIND_WORDS = /secret ×|home-path|\b2 values\b|×/

describe('a redacted review posts with markers', () => {
  it('a Comment carries the neutral line once, and the owner is told the kinds', async () => {
    const t = build({ ...POST, outcome: redacted([SHOWN('s1')]) })
    const step = await t.step()
    const body = t.w.commented()[0]?.body ?? ''
    assert.equal(body.split(REDACTED_NOTE).length - 1, 1, body)
    assert.ok(!KIND_WORDS.test(body), body)
    assert.equal(step.notification?.kind, 'posted')
    assert.equal(
      step.notification?.summary,
      '2 values that looked like secrets were replaced with markers (secret ×2).',
    )
  })

  it('an approval carries the line and the owner notice has the clause', async () => {
    const t = build({ ...APPROVE, nitDetail: 'short', outcome: redacted([SHOWN_NIT('n1')]) })
    const step = await t.step()
    assert.equal(t.w.approved().length, 1)
    assert.ok(t.w.approved()[0]?.body.includes(REDACTED_NOTE))
    assert.equal(step.notification?.kind, 'approved')
    assert.equal(
      step.notification?.summary,
      '2 values that looked like secrets were replaced with markers (secret ×2).',
    )
  })

  it('a clean review with nothing else to say is still approved', async () => {
    const t = build({ ...APPROVE, outcome: redacted() })
    const step = await t.step()
    assert.equal(step.outcome?.kind, 'approved')
  })

  it('a repository that drafts gets the draft, with the line, and the clause in its notice', async () => {
    const t = build({ outcome: redacted([SHOWN('s1')]) })
    const step = await t.step()
    assert.equal(t.w.created().length, 1)
    assert.ok(t.w.created()[0]?.body.includes(REDACTED_NOTE))
    assert.equal(step.notification?.kind, 'draft_ready')
    assert.ok(step.notification?.summary?.includes('replaced with markers (secret ×2)'))
  })

  it('a count with no marker in the posted text posts no line, and the owner still hears the clause', async () => {
    const t = build({ ...POST, outcome: redacted([blocker()]) })
    const step = await t.step()
    const posted = t.w.commented()[0]
    assert.ok(posted !== undefined)
    assert.ok(!posted.body.includes(REDACTED_NOTE), posted.body)
    assert.ok(!/REDACTED-[a-z]/.test(posted.body), posted.body)
    assert.equal(step.notification?.kind, 'posted')
    assert.ok(step.notification?.summary?.includes('replaced with markers (secret ×2)'))
  })

  it('a marker that shows only in an inline comment still posts the line', async () => {
    const t = build({ ...POST, outcome: redacted([SHOWN('s1')]) })
    await t.step()
    const posted = t.w.commented()[0]
    assert.ok(posted !== undefined)
    assert.ok(posted.comments.some((c) => c.body.includes('REDACTED-secret')))
    assert.ok(posted.body.includes(REDACTED_NOTE))
  })

  it('a review with nothing replaced has neither the line nor the clause', async () => {
    const t = build({ ...POST, outcome: outcomeOf({ kept: [blocker()] }) })
    const step = await t.step()
    assert.ok(!(t.w.commented()[0]?.body ?? '').includes(REDACTED_NOTE))
    assert.ok(!step.notification?.summary)
  })
})

describe('the owner clause', () => {
  it('words secrets, paths and a mix, and says when the kinds are unknown', () => {
    assert.equal(redactionClause(0, {}), '')
    assert.equal(
      redactionClause(1, { 'github-token': 1 }),
      '1 value that looked like a secret was replaced with markers (github-token ×1).',
    )
    assert.equal(
      redactionClause(2, { 'home-path': 2 }),
      '2 local paths were replaced with markers (home-path ×2).',
    )
    assert.equal(
      redactionClause(3, { secret: 2, 'home-path': 1 }),
      '3 values that looked like secrets or local paths were replaced with markers (home-path ×1, secret ×2).',
    )
    assert.equal(
      redactionClause(2, {}),
      '2 values that looked like secrets were replaced with markers (kinds unknown).',
    )
  })
})
