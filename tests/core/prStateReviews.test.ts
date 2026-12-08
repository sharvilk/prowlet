// Whose request for changes still stands: one opinion per reviewer, the latest that approves, requests changes
// or was dismissed; a comment review changes nothing. Then the same through the state reader's review read.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { readPrState } from '../../src/core/prStateReader.js'
import { othersRequestChanges, standingChangeRequests } from '../../src/core/prStateReviews.js'
import { json } from '../fake-github.js'
import { NUMBER, REPO, ok, scenario } from '../fixtures/prState.js'

const review = (login: string | null, state: string) => ({ login, state })

describe('standing change requests', () => {
  it('a reviewer whose latest review requests changes stands', () => {
    assert.deepEqual(standingChangeRequests([review('Quinn', 'CHANGES_REQUESTED')]), ['quinn'])
  })

  it('a later approval by the same reviewer clears it, an earlier one does not', () => {
    assert.deepEqual(
      standingChangeRequests([review('quinn', 'CHANGES_REQUESTED'), review('quinn', 'APPROVED')]),
      [],
    )
    assert.deepEqual(
      standingChangeRequests([review('quinn', 'APPROVED'), review('quinn', 'CHANGES_REQUESTED')]),
      ['quinn'],
    )
  })

  it('a dismissed review clears it', () => {
    assert.deepEqual(standingChangeRequests([review('quinn', 'DISMISSED')]), [])
    assert.deepEqual(
      standingChangeRequests([review('quinn', 'CHANGES_REQUESTED'), review('quinn', 'DISMISSED')]),
      [],
    )
  })

  it('a comment or pending review after it changes nothing: the request stands', () => {
    assert.deepEqual(
      standingChangeRequests([
        review('quinn', 'CHANGES_REQUESTED'),
        review('quinn', 'COMMENTED'),
        review('quinn', 'PENDING'),
      ]),
      ['quinn'],
    )
  })

  it('each reviewer is judged on their own, and an unnamed reviewer is kept under the empty login', () => {
    assert.deepEqual(
      standingChangeRequests([
        review('quinn', 'CHANGES_REQUESTED'),
        review('robin', 'APPROVED'),
        review(null, 'CHANGES_REQUESTED'),
        review('quinn', 'APPROVED'),
      ]),
      [''],
    )
  })
})

describe('whose request counts', () => {
  const who = { author: 'sam-author', viewer: 'riley-owner' }

  it('the author’s and the owner’s do not, in any letter case', () => {
    assert.equal(othersRequestChanges(['sam-author'], who), false)
    assert.equal(othersRequestChanges(['riley-owner'], who), false)
    assert.equal(othersRequestChanges(['sam-author'], { ...who, author: 'Sam-Author' }), false)
  })

  it('another reviewer’s, a bot’s and an unnamed one’s do', () => {
    assert.equal(othersRequestChanges(['quinn'], who), true)
    assert.equal(othersRequestChanges(['review-bot[bot]'], who), true)
    assert.equal(othersRequestChanges([''], who), true)
    assert.equal(othersRequestChanges(['sam-author', 'quinn'], who), true)
  })

  it('an unknown viewer or author excludes no one; none standing is false', () => {
    assert.equal(othersRequestChanges(['riley-owner'], { author: null, viewer: null }), true)
    assert.equal(othersRequestChanges([], who), false)
  })
})

describe('the state reader’s review read', () => {
  const read = (reviews: ReturnType<typeof ok>): ReturnType<typeof readPrState> =>
    readPrState(scenario({ reviews }), REPO, NUMBER)
  const entry = (login: string, state: string) => ({
    id: 1,
    user: { login },
    state,
    body: '',
    submitted_at: '2026-12-01T10:00:00Z',
  })

  it('says who has a request standing', async () => {
    const state = await read(
      ok([
        entry('Quinn', 'CHANGES_REQUESTED'),
        entry('robin', 'CHANGES_REQUESTED'),
        entry('robin', 'APPROVED'),
      ]),
    )
    assert.deepEqual(state.changeRequestedBy, ['quinn'])
  })

  it('is empty when nobody asked for changes', async () => {
    assert.deepEqual((await read(ok([entry('quinn', 'APPROVED')]))).changeRequestedBy, [])
  })

  it('is null, never empty, when the reviews could not be read', async () => {
    assert.equal((await read(json(500, { message: 'boom' }))).changeRequestedBy, null)
    assert.equal((await read(ok({ not: 'a list' }))).changeRequestedBy, null)
  })
})
