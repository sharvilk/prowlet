import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { GithubError } from '../../src/core/github-errors.js'
import { ANSWER_PAGES, MAX_FIRST_LINE, readReviewThreads } from '../../src/core/threadReads.js'
import type { GithubHttp, HttpResponse } from '../../src/core/watch-ports.js'
import type { FailureKind } from '../../src/core/watch-types.js'
import { FakeGithub, json } from '../fake-github.js'
import { lineComment } from '../fixtures/reviewThreads.js'

const ROUTE = '/repos/acme/refunds/pulls/7/comments'
const open = (): AbortSignal => new AbortController().signal
const read = (http: GithubHttp, signal = open()) =>
  readReviewThreads(http, 'acme/refunds', 7, signal)

const next = { link: '<https://api.github.com/x?page=2>; rel="next"' }

async function comments(http: GithubHttp) {
  const answer = await read(http)
  assert.ok(answer.known)
  return answer
}

describe('the read of the threads', () => {
  it('asks for the newest comments first, with the stop signal, and one request is enough for a short list', async () => {
    const fake = new FakeGithub().on(ROUTE, json(200, [lineComment(1)]))
    const signal = open()
    const answer = await read(fake, signal)
    assert.deepEqual(fake.paths(), [`${ROUTE}?sort=created&direction=desc&per_page=100&page=1`])
    assert.equal(fake.calls[0]?.options.signal, signal)
    assert.ok(answer.known && answer.complete)
  })

  it('keeps the first line of a comment that starts a thread, cut, and nothing of a reply', async () => {
    const fake = new FakeGithub().on(
      ROUTE,
      json(200, [
        lineComment(1, { body: `**minor: ${'x'.repeat(5000)}**\nsecond line` }),
        lineComment(2, { body: '**minor: title**\r\nmore' }),
        lineComment(3, { in_reply_to_id: 1, body: 'we do this on purpose, the password is x' }),
      ]),
    )
    const { comments: got } = await comments(fake)
    assert.equal(got[0]?.firstLine.length, MAX_FIRST_LINE)
    assert.equal(got[1]?.firstLine, '**minor: title**')
    assert.deepEqual([got[2]?.replyTo, got[2]?.firstLine], [1, ''])
    assert.ok(!JSON.stringify(got[2]).includes('purpose'))
  })

  it('takes a deleted account, an outdated comment, a bot and what is not a comment', async () => {
    const fake = new FakeGithub().on(
      ROUTE,
      json(200, [
        lineComment(1, { user: null }),
        lineComment(2, { line: null, original_line: 4 }),
        lineComment(3, { user: { login: 'acme-ci[bot]', type: 'Bot' } }),
        lineComment(4, { user: { login: 'not a login' }, path: 'x'.repeat(2000) }),
        { body: 'no id' },
        'text',
      ]),
    )
    const { comments: got } = await comments(fake)
    assert.deepEqual(
      got.map((c) => [c.id, c.login, c.isBot, c.path]),
      [
        [1, null, false, 'src/refund.ts'],
        [2, 'riley', false, 'src/refund.ts'],
        [3, 'acme-ci[bot]', true, 'src/refund.ts'],
        [4, null, false, null],
      ],
    )
  })

  it('reads at most the page bound of a list of 5,000, and says it is not complete', async () => {
    const page = Array.from({ length: 100 }, (_, i) => lineComment(i + 1))
    const fake = new FakeGithub().on(ROUTE, json(200, [...page, ...page], next))
    const answer = await comments(fake)
    assert.equal(fake.calls.length, ANSWER_PAGES)
    assert.equal(answer.complete, false)
    assert.equal(answer.comments.length, ANSWER_PAGES * 100)
  })

  it('reads the next page when there is one, and says a list is incomplete at a link it cannot follow', async () => {
    const fake = new FakeGithub()
      .on(ROUTE, json(200, [lineComment(2)], next))
      .on(`${ROUTE}?sort=created&direction=desc&per_page=100&page=2`, json(200, [lineComment(1)]))
    const two = await comments(fake)
    assert.deepEqual(
      two.comments.map((c) => c.id),
      [2, 1],
    )
    assert.equal(two.complete, true)
    const bad = new FakeGithub().on(ROUTE, json(200, [], { link: '<x>; rel="next"' }))
    assert.equal((await comments(bad)).complete, false)
  })

  const failures: [string, HttpResponse, FailureKind][] = [
    ['a refused token', json(401, {}), 'auth'],
    ['no permission', json(403, { message: 'no' }), 'forbidden'],
    ['a rate limit', json(403, {}, { 'retry-after': '60' }), 'rate_limited'],
    ['not found', json(404, {}), 'forbidden'],
    ['a server error', json(502, {}), 'server'],
    ['a refused request', json(422, {}), 'bad_request'],
    ['a body that is not a list', json(200, { message: 'x' }), 'bad_response'],
  ]
  for (const [what, reply, why] of failures) {
    it(`is not known after ${what}, on the first page or a later one`, async () => {
      const first = new FakeGithub().on(ROUTE, reply)
      assert.deepEqual(await read(first), { known: false, why })
      const later = new FakeGithub()
        .on(ROUTE, json(200, [lineComment(1)], next))
        .on(`${ROUTE}?sort=created&direction=desc&per_page=100&page=2`, reply)
      assert.deepEqual(await read(later), { known: false, why })
    })
  }

  it('is not known when the network fails or the request reserve refuses', async () => {
    const down: GithubHttp = { get: () => Promise.reject(new Error('socket')) }
    assert.deepEqual(await read(down), { known: false, why: 'network' })
    const reserved: GithubHttp = {
      get: () => Promise.reject(new GithubError('rate_limited', 'kept back', { reserved: true })),
    }
    assert.deepEqual(await read(reserved), { known: false, why: 'rate_limited' })
  })

  it('sends nothing once the time is over, before the first page or between pages', async () => {
    const stopped = new AbortController()
    stopped.abort()
    const none = new FakeGithub().on(ROUTE, json(200, []))
    assert.deepEqual(await read(none, stopped.signal), { known: false, why: 'network' })
    assert.equal(none.calls.length, 0)
    const during = new AbortController()
    const fake = new FakeGithub().on(ROUTE, () => {
      during.abort()
      return json(200, [lineComment(1)], next)
    })
    assert.deepEqual(await read(fake, during.signal), { known: false, why: 'network' })
    assert.equal(fake.calls.length, 1)
  })
})
