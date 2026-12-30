// The small readers of the publish step that are worth a test of their own: the requested teams and
// the viewer's own earlier reviews.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { markerFor } from '../../src/core/marker.js'
import {
  findViewerReviews,
  listAllReviews,
  lookAllReviews,
  readReviewList,
  requestedTeamsOf,
} from '../../src/core/publishFacts.js'
import { APPROVED_TITLE, titleLine } from '../../src/core/reviewText.js'
import { FakeGithub, json } from '../fake-github.js'
import { OWNER, sha } from '../fixtures/github.js'

describe('requestedTeamsOf', () => {
  it('keeps the id of each team and a slug only when it is a plain team name', () => {
    assert.deepEqual(
      requestedTeamsOf([
        { id: 1, slug: 'core-reviewers' },
        { id: 2, slug: 'Platform_2.0' },
        { id: 3, slug: 'two words' },
        { id: 4, slug: 'a`b' },
        { id: 5, slug: '<b>' },
        { id: 6, slug: '-leading-dash' },
        { id: 7, slug: '' },
        { id: 8, slug: 9 },
        { id: 9, slug: null },
        { id: 10 },
      ]),
      [
        { id: 1, slug: 'core-reviewers' },
        { id: 2, slug: 'Platform_2.0' },
        { id: 3, slug: null },
        { id: 4, slug: null },
        { id: 5, slug: null },
        { id: 6, slug: null },
        { id: 7, slug: null },
        { id: 8, slug: null },
        { id: 9, slug: null },
        { id: 10, slug: null },
      ],
    )
  })

  it('cleans a slug like other GitHub text: control characters are gone and it is cut to 100', () => {
    assert.deepEqual(requestedTeamsOf([{ id: 1, slug: 'a'.repeat(150) }]), [
      { id: 1, slug: 'a'.repeat(100) },
    ])
    assert.deepEqual(requestedTeamsOf([{ id: 1, slug: 'core\nteam' }]), [{ id: 1, slug: null }])
  })

  it('skips an entry whose id is not a whole number, and anything that is not a list of objects', () => {
    assert.deepEqual(
      requestedTeamsOf([
        { id: 1.5, slug: 'a' },
        { id: '2', slug: 'b' },
        { id: -3, slug: 'c' },
        { id: Number.NaN, slug: 'd' },
        { id: null, slug: 'e' },
        { slug: 'f' },
        'team',
        null,
        [],
        { id: 0, slug: 'zero' },
      ]),
      [{ id: 0, slug: 'zero' }],
    )
    for (const odd of [undefined, null, 'x', 7, {}, { id: 1 }]) {
      assert.deepEqual(requestedTeamsOf(odd), [], String(odd))
    }
  })
})

describe('findViewerReviews', () => {
  const HEAD = sha(0xa1)
  const REVIEWS = '/repos/acme/api/pulls/1/reviews'
  const review = (over: Record<string, unknown>) => ({
    id: 10,
    state: 'COMMENTED',
    user: { login: OWNER },
    body: `x\n\n${markerFor(HEAD)}`,
    ...over,
  })
  const read = async (list: unknown) => {
    const gh = new FakeGithub()
    gh.on(REVIEWS, () => json(200, list))
    return findViewerReviews(gh, 'acme/api', 1, OWNER, HEAD)
  }

  it('finds a review the viewer already submitted for this head, and says which', async () => {
    const found = await read([review({ id: 31 })])
    assert.equal(found.postedForHead, 31)
    assert.equal(found.submitted, true)
    assert.deepEqual(found.pending, { kind: 'none' })
  })

  it('does not count a review for another head, without a marker, by someone else, or still pending', async () => {
    for (const other of [
      review({ body: `x\n\n${markerFor(sha(0xee))}` }),
      review({ body: 'no marker' }),
      review({ user: { login: 'someone-else' } }),
      review({ state: 'PENDING' }),
    ]) {
      assert.equal((await read([other])).postedForHead, null, JSON.stringify(other))
    }
  })

  it("does not take PRowlet's dismissed approval for this head's review, so the head can be reviewed again", async () => {
    const approval = `${titleLine(APPROVED_TITLE)}\n\n${markerFor(HEAD)}`
    const gone = await read([review({ state: 'DISMISSED', body: approval })])
    assert.deepEqual([gone.postedForHead, gone.approvedForHead, gone.submitted], [null, null, true])
    const held = review({ id: 9 })
    const both = await read([held, review({ state: 'DISMISSED', body: approval })])
    assert.equal(both.postedForHead, null, 'the Comment the approval was added to is over too')
    const next = await read([
      held,
      review({ state: 'DISMISSED', body: approval }),
      review({ id: 11 }),
    ])
    assert.equal(next.postedForHead, 11, 'the review made afterwards is found')
    const request = await read([review({ state: 'DISMISSED' })])
    assert.equal(request.postedForHead, 10, 'any other dismissed review still counts')
  })

  it('finds the review of the asked-for attempt only, and any attempt when none is named', async () => {
    const gh = new FakeGithub()
    gh.on(REVIEWS, () =>
      json(200, [
        review({ id: 31 }),
        review({ id: 32, body: `x\n\n${markerFor(HEAD, 1)}` }),
        review({ id: 33, body: `x\n\n${markerFor(HEAD, 2)}` }),
      ]),
    )
    const idOf = async (again: number | null) =>
      (await findViewerReviews(gh, 'acme/api', 1, OWNER, HEAD, null, again)).postedForHead
    assert.equal(await idOf(0), 31)
    assert.equal(await idOf(1), 32)
    assert.equal(await idOf(2), 33)
    assert.equal(await idOf(3), null)
    assert.equal(await idOf(null), 33)
  })

  it('takes over a pending review of the head whichever attempt wrote it', async () => {
    const gh = new FakeGithub()
    gh.on(REVIEWS, () => json(200, [review({ id: 41, state: 'PENDING' })]))
    const found = await findViewerReviews(gh, 'acme/api', 1, OWNER, HEAD, null, 2)
    assert.deepEqual(found.pending, { kind: 'own', id: 41 })
  })

  it('reports a list it cannot read as unreadable, with nothing posted', async () => {
    const gh = new FakeGithub()
    gh.on(REVIEWS, () => json(500, { message: 'x' }))
    const found = await findViewerReviews(gh, 'acme/api', 1, OWNER, HEAD)
    assert.deepEqual(found.pending, { kind: 'unreadable' })
    assert.equal(found.postedForHead, null)
  })
})

describe('readReviewList', () => {
  const REVIEWS = '/repos/acme/api/pulls/1/reviews'
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: from + i,
      state: 'COMMENTED',
      user: { login: 'quinn' },
    }))
  const next = (n: number) => ({ link: `<https://api.github.com/x?page=${n}>; rel="next"` })

  it('reads on past a full page that has no Link header, and finds a request for changes on the next page', async () => {
    const gh = new FakeGithub().on(REVIEWS, (path) =>
      path.endsWith('page=1')
        ? json(200, page(1, 100))
        : json(200, [{ id: 900, state: 'CHANGES_REQUESTED', user: { login: 'rhea' } }]),
    )
    const list = await readReviewList(gh, 'acme/api', 1)
    assert.equal(list?.complete, true)
    assert.equal(list?.entries.length, 101)
    assert.equal(list?.entries[100]?.state, 'CHANGES_REQUESTED')
    assert.equal(gh.calls.length, 2)
  })

  it('costs two requests and is complete at exactly 100 reviews with no Link header', async () => {
    const gh = new FakeGithub().on(REVIEWS, (path) =>
      path.endsWith('page=1') ? json(200, page(1, 100)) : json(200, []),
    )
    const list = await readReviewList(gh, 'acme/api', 1)
    assert.equal(list?.complete, true)
    assert.equal(list?.entries.length, 100)
    assert.equal(gh.calls.length, 2)
  })

  it('reads on past a full page whose next link is unquoted', async () => {
    const gh = new FakeGithub().on(REVIEWS, (path) =>
      path.endsWith('page=1')
        ? json(200, page(1, 100), { link: '<https://api.github.com/x?page=2>; rel=next' })
        : json(200, page(101, 2)),
    )
    const list = await readReviewList(gh, 'acme/api', 1)
    assert.equal(list?.complete, true)
    assert.equal(list?.entries.length, 102)
  })

  it('is incomplete when the fifth page is full and has no next link', async () => {
    const gh = new FakeGithub().on(REVIEWS, (path) => {
      const n = Number(/page=(\d+)/.exec(path)?.[1])
      return json(200, page(n * 100, 100))
    })
    const list = await readReviewList(gh, 'acme/api', 1)
    assert.equal(list?.complete, false)
    assert.equal(list?.atPageCap, true)
    assert.equal(gh.calls.length, 5)
  })

  it('follows a next link even from a short page, and is complete at the page that has none', async () => {
    const gh = new FakeGithub().on(REVIEWS, (path) =>
      path.endsWith('page=1') ? json(200, page(1, 40), next(2)) : json(200, page(41, 5)),
    )
    const list = await readReviewList(gh, 'acme/api', 1)
    assert.equal(list?.complete, true)
    assert.equal(list?.entries.length, 45)
  })

  it('is incomplete when the fifth page still has a next link, even a short one', async () => {
    const gh = new FakeGithub().on(REVIEWS, (path) => {
      const n = Number(/page=(\d+)/.exec(path)?.[1])
      return json(200, page(n * 100, n === 5 ? 3 : 100), next(n + 1))
    })
    const list = await readReviewList(gh, 'acme/api', 1)
    assert.equal(list?.complete, false)
    assert.equal(list?.atPageCap, true)
    assert.equal(gh.calls.length, 5)
  })

  it('is incomplete when the next link cannot be followed', async () => {
    const gh = new FakeGithub().on(
      REVIEWS,
      json(200, page(1, 3), { link: '<https://api.github.com/x>; rel="next"' }),
    )
    const list = await readReviewList(gh, 'acme/api', 1)
    assert.equal(list?.complete, false)
    assert.notEqual(list?.atPageCap, true, 'cut, but not at the page cap')
    assert.equal(list?.entries.length, 3)
  })

  it('lookAllReviews tells a list past the page cap (cut) from one cut for another reason (partial)', async () => {
    const capped = new FakeGithub().on(REVIEWS, (path) => {
      const n = Number(/page=(\d+)/.exec(path)?.[1])
      return json(200, page(n * 100, 100))
    })
    assert.equal(await lookAllReviews(capped, 'acme/api', 1), 'cut')
    const broken = new FakeGithub().on(
      REVIEWS,
      json(200, page(1, 3), { link: '<https://api.github.com/x>; rel="next"' }),
    )
    assert.equal(await lookAllReviews(broken, 'acme/api', 1), 'partial')
    assert.equal(await listAllReviews(broken, 'acme/api', 1), null)
  })
})
