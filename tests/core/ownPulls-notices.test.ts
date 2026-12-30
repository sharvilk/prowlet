// The words on a pull request of the owner's own: nobody else reviews it, so no sentence sends them to review it, a
// notice with nothing to do is not left to them, and each dialog says what a review of it does on GitHub.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { engineReason, failureSentence } from '../../src/core/history.js'
import { shortReason } from '../../src/core/menubar-model.js'
import { isIdleOwnNotice, ownWording } from '../../src/core/ownWords.js'
import { OWNER } from '../fixtures/github.js'
import { blocker, build, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const SENDS_THEM = /for you to review|review it yourself|your own review|the author|needs your/i

const own = (over: Setup = {}): Setup => ({
  author: OWNER,
  pull: { author: OWNER },
  outcome: outcomeOf({ kept: [blocker()] }),
  ...over,
})
const merged = { author: OWNER, merged: true, state: 'closed' as const }

const CANNOT = [
  'too-big',
  'prompt-too-large',
  'scan-overflow',
  'sanitize-failed',
  'unreadable-tree',
  'review-md-hit',
  'outside-read',
  'budget',
] as const

describe('a failure on your own pull request', () => {
  for (const kind of CANNOT) {
    it(`${kind}: says PRowlet could not review it, and never to review it yourself`, () => {
      const said = failureSentence(engineReason(kind), true)
      assert.ok(said.startsWith('PRowlet could not review it: '), said)
      assert.doesNotMatch(said, SENDS_THEM)
    })
  }

  it('keeps the words for anybody else’s', () => {
    assert.match(failureSentence(engineReason('too-big')), /review it yourself$/)
  })

  it('leaves a failure that may pass next time as it is', () => {
    assert.equal(failureSentence(engineReason('timeout'), true), 'the review ran out of time')
  })

  it('has a short menu bar line that asks nothing of you', () => {
    assert.equal(shortReason(failureSentence(engineReason('too-big'), true)), 'Could not review it')
  })

  it('cuts the clause from a publisher’s sentence', () => {
    assert.equal(
      ownWording('The review could not be written, so it needs your own review.'),
      'The review could not be written.',
    )
  })
})

describe('a review of your own pull request that a warning kept from being posted', () => {
  it('is explained once, by the warning, not a second time by the reason', async () => {
    const step = await build(
      own({ ownPulls: 'post', outcome: outcomeOf({ forbiddenRefused: 1 }) }),
    ).step()
    const said = step.notification?.summary ?? ''
    assert.equal(said.match(/tried a tool call it was not allowed/g)?.length, 1, said)
    assert.match(said, /^PRowlet posted nothing on your own pull request\. /)
  })
})

describe('a pull request of yours that merged while PRowlet was reading it', () => {
  it('says "Fix first", as the posted review does, and the menu bar knows the opening', async () => {
    const t = build(own({ ownPulls: 'private', pull: merged }))
    const step = await t.step()
    assert.equal(
      step.notification?.summary,
      'Merged while PRowlet was reading it. Fix first: 1 fix.',
    )
    assert.equal(step.note, 'nothing posted; it is your own pull request')
  })

  it('says it in the notice of the posted Comment too', async () => {
    const t = build(own({ ownPulls: 'post', pull: merged }))
    const step = await t.step()
    assert.match(step.notification?.summary ?? '', /posted\. Fix first: 1 fix\./)
  })

  it('"Fix first" has a short menu bar line', () => {
    assert.equal(shortReason('Fix first: 1 finding.'), 'Fix before merging')
  })
})

describe('a notice that only says nothing was posted', () => {
  const row = (summary: string | null, kind = 'needs_you') => ({ kind, summary })

  it('leaves the owner nothing to do, and one with a finding or a warning does', () => {
    assert.ok(isIdleOwnNotice(row('PRowlet posted nothing on your own pull request.')))
    assert.ok(!isIdleOwnNotice(row('Fix before merging: 1 finding.')))
    assert.ok(
      !isIdleOwnNotice(
        row(
          'PRowlet posted nothing on your own pull request. The safety scan found a match in this pull request.',
        ),
      ),
    )
  })
})
