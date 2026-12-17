// Whose request for changes still stands: one opinion per reviewer, the latest that approves, requests changes
// or was dismissed; a comment review changes nothing. Then the same through the state reader's review read.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { readPrState } from '../../src/core/prStateReader.js'
import {
  UNNAMED_REVIEWER,
  othersRequestChanges,
  standingChangeRequests,
} from '../../src/core/prStateReviews.js'
import { json } from '../fake-github.js'
import { NUMBER, REPO, ok, scenario } from '../fixtures/prState.js'

const review = (login: string | null, state: string, id: number | null = null) => ({
  login,
  state,
  id,
})

/** Only who stands, when the test is about who. */
const standingLogins = (reviews: Parameters<typeof standingChangeRequests>[0]): string[] =>
  standingChangeRequests(reviews).map((request) => request.login)

/** Whose request counts, for requests that carry no review id unless a test gives one. */
const others = (
  logins: readonly string[],
  excluded: { author: string | null; viewer: string | null; ownIds?: readonly number[] },
): boolean =>
  othersRequestChanges(
    logins.map((login) => ({ login, reviewId: null })),
    { ownIds: [], ...excluded },
  )

const loginsOf = (list: { login: string }[] | null): string[] | null =>
  list === null ? null : list.map((request) => request.login)

describe('standing change requests', () => {
  it('a reviewer whose latest review requests changes stands', () => {
    assert.deepEqual(standingLogins([review('Quinn', 'CHANGES_REQUESTED')]), ['quinn'])
  })

  it('a later approval by the same reviewer clears it, an earlier one does not', () => {
    assert.deepEqual(
      standingLogins([review('quinn', 'CHANGES_REQUESTED'), review('quinn', 'APPROVED')]),
      [],
    )
    assert.deepEqual(
      standingLogins([review('quinn', 'APPROVED'), review('quinn', 'CHANGES_REQUESTED')]),
      ['quinn'],
    )
  })

  it('a dismissed review clears it', () => {
    assert.deepEqual(standingLogins([review('quinn', 'DISMISSED')]), [])
    assert.deepEqual(
      standingLogins([review('quinn', 'CHANGES_REQUESTED'), review('quinn', 'DISMISSED')]),
      [],
    )
  })

  it('a comment or pending review after it changes nothing: the request stands', () => {
    assert.deepEqual(
      standingLogins([
        review('quinn', 'CHANGES_REQUESTED'),
        review('quinn', 'COMMENTED'),
        review('quinn', 'PENDING'),
      ]),
      ['quinn'],
    )
  })

  it('each reviewer is judged on their own, and an unnamed reviewer is kept apart from the named', () => {
    assert.deepEqual(
      standingLogins([
        review('quinn', 'CHANGES_REQUESTED', 1),
        review('robin', 'APPROVED', 2),
        review(null, 'CHANGES_REQUESTED', 3),
        review('quinn', 'APPROVED', 4),
      ]),
      [`${UNNAMED_REVIEWER}3`],
    )
  })

  it('two unnamed reviewers are two reviewers: one’s approval never clears the other’s request', () => {
    assert.deepEqual(
      standingLogins([review(null, 'CHANGES_REQUESTED', 1), review(null, 'APPROVED', 2)]),
      [`${UNNAMED_REVIEWER}1`],
    )
    // only that same review being dismissed clears it
    assert.deepEqual(
      standingLogins([
        review(null, 'CHANGES_REQUESTED', 1),
        review(null, 'APPROVED', 2),
        review(null, 'DISMISSED', 1),
      ]),
      [],
    )
  })

  it('reviews are folded in id order: the later id wins, whatever order the list came in', () => {
    assert.deepEqual(
      standingLogins([review('quinn', 'APPROVED', 9), review('quinn', 'CHANGES_REQUESTED', 4)]),
      [],
    )
    assert.deepEqual(
      standingLogins([review('quinn', 'CHANGES_REQUESTED', 9), review('quinn', 'APPROVED', 4)]),
      ['quinn'],
    )
  })

  it('with an id missing the list order stands', () => {
    assert.deepEqual(
      standingLogins([review('quinn', 'APPROVED', 9), review('quinn', 'CHANGES_REQUESTED')]),
      ['quinn'],
    )
  })
})

describe('whose request counts', () => {
  const who = { author: 'sam-author', viewer: 'riley-owner' }

  it('the author’s does not, in any letter case', () => {
    assert.equal(others(['sam-author'], who), false)
    assert.equal(others(['sam-author'], { ...who, author: 'Sam-Author' }), false)
  })

  it('the owner’s own request holds, unless its review id is one of PRowlet’s own', () => {
    assert.equal(others(['riley-owner'], who), true, 'no id: it cannot be shown to be PRowlet’s')
    const mine = (reviewId: number | null, ownIds: number[]): boolean =>
      othersRequestChanges([{ login: 'riley-owner', reviewId }], { ...who, ownIds })
    assert.equal(mine(41, []), true, 'an id the ledger does not hold is the owner’s own')
    assert.equal(mine(41, [40, 42]), true)
    assert.equal(mine(41, [41]), false, 'PRowlet’s own request does not count as another’s')
    assert.equal(
      othersRequestChanges([{ login: 'Riley-Owner', reviewId: 41 }], { ...who, ownIds: [41] }),
      false,
      'in any letter case',
    )
    assert.equal(mine(null, [41]), true)
  })

  it('another reviewer’s, a bot’s and an unnamed one’s do', () => {
    assert.equal(others(['quinn'], who), true)
    assert.equal(others(['review-bot[bot]'], who), true)
    assert.equal(others([`${UNNAMED_REVIEWER}5`], who), true)
    assert.equal(others(['sam-author', 'quinn'], who), true)
  })

  it('an unknown viewer or author excludes no one; none standing is false', () => {
    assert.equal(others(['riley-owner'], { author: null, viewer: null }), true)
    assert.equal(others([], who), false)
  })
})

describe('the state reader’s review read', () => {
  const read = (reviews: ReturnType<typeof ok>): ReturnType<typeof readPrState> =>
    readPrState(scenario({ reviews }), REPO, NUMBER)
  const entry = (login: string, state: string, id = 1) => ({
    id,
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
    assert.deepEqual(loginsOf(state.changeRequestedBy), ['quinn'])
  })

  it('is empty when nobody asked for changes', async () => {
    assert.deepEqual(loginsOf((await read(ok([entry('quinn', 'APPROVED')]))).changeRequestedBy), [])
  })

  it('is null, never empty, when the reviews could not be read', async () => {
    assert.equal((await read(json(500, { message: 'boom' }))).changeRequestedBy, null)
    assert.equal((await read(ok({ not: 'a list' }))).changeRequestedBy, null)
  })

  it('the later review wins even when both carry the same submission time', async () => {
    const state = await read(
      ok([entry('quinn', 'CHANGES_REQUESTED', 1), entry('quinn', 'APPROVED', 2)]),
    )
    assert.deepEqual(loginsOf(state.changeRequestedBy), [])
    const reversed = await read(
      ok([entry('quinn', 'APPROVED', 2), entry('quinn', 'CHANGES_REQUESTED', 1)]),
    )
    assert.deepEqual(loginsOf(reversed.changeRequestedBy), [])
  })

  describe('the page limit', () => {
    const fullPage = (page: number) =>
      Array.from({ length: 100 }, (_, i) => entry('robin', 'COMMENTED', page * 1000 + i))
    const pages = (count: number, last: unknown[] | null) => (path: string) => {
      const page = Number(/&page=(\d+)/.exec(path)?.[1])
      const more = { link: `<https://api.github.com/x?page=${page + 1}>; rel="next"` }
      if (page < count) return json(200, fullPage(page), more)
      return ok(page === count && last !== null ? last : [])
    }

    it('five full pages are an incomplete list: nothing is claimed about who stands', async () => {
      const gh = scenario({
        reviews: pages(6, [entry('quinn', 'CHANGES_REQUESTED', 99_999)]),
      })
      const state = await readPrState(gh, REPO, NUMBER)
      assert.equal(state.changeRequestedBy, null)
      assert.equal(gh.paths().filter((p) => p.includes('/reviews')).length, 5)
    })

    it('four full pages and a short one read normally', async () => {
      const state = await readPrState(
        scenario({ reviews: pages(5, [entry('quinn', 'CHANGES_REQUESTED', 99_999)]) }),
        REPO,
        NUMBER,
      )
      assert.deepEqual(loginsOf(state.changeRequestedBy), ['quinn'])
    })
  })

  it('a 5xx on the review list is tried once more when a sleep is given', async () => {
    let calls = 0
    const gh = scenario({
      reviews: () => (calls++ === 0 ? json(502, { message: 'bad gateway' }) : ok([])),
    })
    const waits: number[] = []
    const state = await readPrState(gh, REPO, NUMBER, (ms) => {
      waits.push(ms)
      return Promise.resolve()
    })
    assert.deepEqual(loginsOf(state.changeRequestedBy), [])
    assert.equal(waits.length, 1)
  })
})
