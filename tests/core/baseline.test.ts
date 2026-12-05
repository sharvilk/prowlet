import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isBaseline } from '../../src/core/baseline.js'
import type { BaselineEvidence } from '../../src/core/baseline.js'

const START = Date.parse('2026-11-25T09:00:00Z')
const evidence = (over: Partial<BaselineEvidence> = {}): BaselineEvidence => ({
  previouslyBaseline: false,
  listed: false,
  requestAt: null,
  pullCreatedAt: '2026-11-25T09:30:00Z',
  firstStartAt: START,
  listingDelayed: false,
  listingCoversRepo: false,
  ...over,
})

describe('the backlog, decided by time', () => {
  it('keeps a pull request in the backlog once it was there', () => {
    assert.equal(
      isBaseline(evidence({ previouslyBaseline: true, requestAt: '2026-11-25T10:00:00Z' })),
      true,
    )
  })

  it('believes the request time GitHub gave over the creation time and a complete listing', () => {
    assert.equal(isBaseline(evidence({ requestAt: '2026-11-25T08:59:59Z' })), true)
    assert.equal(isBaseline(evidence({ requestAt: '2026-11-25T09:00:01Z' })), false)
    // not listed, and dated after the first start: new
    assert.equal(isBaseline(evidence({ requestAt: '2026-11-25T10:00:00Z' })), false)
  })

  it('keeps a request the first search listed in the backlog whatever a later notification says', () => {
    assert.equal(isBaseline(evidence({ listed: true, requestAt: '2026-11-25T10:00:00Z' })), true)
  })

  it('treats a listed request GitHub dated after the first start as new when the first search only succeeded later', () => {
    const late = { listed: true, listingDelayed: true }
    assert.equal(isBaseline(evidence({ ...late, requestAt: '2026-11-25T10:00:00Z' })), false)
    // dated before the first start, or not dated at all: still what was open then
    assert.equal(isBaseline(evidence({ ...late, requestAt: '2026-11-25T08:00:00Z' })), true)
    assert.equal(isBaseline(evidence(late)), true)
  })

  it('lists what the first search found as backlog when nothing dates the request', () => {
    assert.equal(isBaseline(evidence({ listed: true })), true)
  })

  it('treats an unlisted pull request as new when a complete first search covered its repository', () => {
    const old = { pullCreatedAt: '2026-11-20T00:00:00Z' }
    assert.equal(isBaseline(evidence({ ...old, listingCoversRepo: true })), false)
  })

  it('falls back to when the pull request was opened, when no complete listing says otherwise', () => {
    assert.equal(isBaseline(evidence({ pullCreatedAt: '2026-11-20T00:00:00Z' })), true)
    assert.equal(isBaseline(evidence({ pullCreatedAt: '2026-11-25T09:00:01Z' })), false)
  })
})
