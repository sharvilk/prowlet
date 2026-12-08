import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  REVIEW_REQUESTED_QUERY,
  getPull,
  getDefaultBranch,
  getTeamIds,
  getViewerLogin,
  listNotificationsSince,
  probeNotifications,
  searchReviewRequests,
} from '../../src/core/github-api.js'
import { GithubError, TokenUnavailableError } from '../../src/core/github-errors.js'
import type { FailureKind } from '../../src/core/watch-types.js'
import { FakeGithub, json } from '../fake-github.js'
import { pullJson, searchJson, teamsJson, threadJson, viewerJson } from '../fixtures/github.js'

async function kindOf(promise: Promise<unknown>): Promise<GithubError> {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof GithubError, `a typed error, got ${String(error)}`)
    return error
  }
  assert.fail('expected a failure')
}

describe('the requests', () => {
  it('asks for review requests with the documented search qualifiers', async () => {
    assert.equal(REVIEW_REQUESTED_QUERY, 'is:pr is:open archived:false review-requested:@me')
    const gh = new FakeGithub().on('/search/issues', json(200, searchJson([{ number: 1 }])))
    await searchReviewRequests(gh, 2)
    assert.equal(
      gh.calls[0]?.path,
      `/search/issues?q=${encodeURIComponent(REVIEW_REQUESTED_QUERY)}&per_page=100&page=2`,
    )
  })

  it('probes notifications with all=true and one item, sending the ETag it holds', async () => {
    const gh = new FakeGithub().on('/notifications', (_p, o) =>
      o.etag === 'W/"a"'
        ? json(304, null)
        : json(200, [], { etag: 'W/"b"', 'x-poll-interval': '90' }),
    )
    assert.deepEqual(await probeNotifications(gh, 'W/"a"'), {
      changed: false,
      etag: 'W/"a"',
      pollSeconds: 60,
      serverTime: null,
    })
    assert.deepEqual(await probeNotifications(gh, null), {
      changed: true,
      etag: 'W/"b"',
      pollSeconds: 90,
      serverTime: null,
    })
    const dated = new FakeGithub().on(
      '/notifications',
      json(200, [], { date: 'Wed, 25 Nov 2026 09:00:05 GMT' }),
    )
    assert.equal(
      (await probeNotifications(dated, null)).serverTime,
      Date.parse('2026-11-25T09:00:05Z'),
    )
    assert.deepEqual(gh.paths(), [
      '/notifications?all=true&per_page=1',
      '/notifications?all=true&per_page=1',
    ])
    assert.equal(gh.calls[1]?.options.etag, undefined)
  })

  it('fetches what changed since a time, page by page, and says when it stopped early', async () => {
    const gh = new FakeGithub().on('/notifications', (p) => {
      const page = Number(/page=(\d+)/.exec(p)?.[1])
      return json(200, [threadJson({ number: page })], {
        link: `<https://api.github.com/notifications?page=${page + 1}>; rel="next"`,
      })
    })
    const result = await listNotificationsSince(gh, '2026-11-25T09:00:00.000Z')
    assert.equal(result.threads.length, 10)
    assert.equal(result.more, true)
    assert.ok(
      gh.calls[0]?.path.startsWith(
        '/notifications?all=true&since=2026-11-25T09%3A00%3A00.000Z&per_page=100&page=1',
      ),
    )
    await listNotificationsSince(gh, '2026-11-25T09:00:00.000Z', '2026-11-25T09:30:00.000Z')
    assert.ok(
      gh
        .paths()
        .some((p) =>
          p.includes(
            '&since=2026-11-25T09%3A00%3A00.000Z&before=2026-11-25T09%3A30%3A00.000Z&per_page=100',
          ),
        ),
    )
    const short = new FakeGithub().on('/notifications', json(200, [threadJson()]))
    assert.equal((await listNotificationsSince(short, 'x')).more, false)
  })

  it('treats a next link it cannot follow as the end of the list', async () => {
    const broken = { link: '<https://api.github.com/x>; rel="next"' }
    const teams = new FakeGithub().on('/user/teams', json(200, teamsJson([5]), broken))
    assert.deepEqual(await getTeamIds(teams), [5])
    assert.equal(teams.calls.length, 1)
    const notes = new FakeGithub().on('/notifications', json(200, [threadJson()], broken))
    const result = await listNotificationsSince(notes, 'x')
    assert.equal(result.more, false)
    assert.equal(result.threads.length, 1)
    assert.equal(notes.calls.length, 1)
  })

  it('reads the viewer, the teams and a pull request', async () => {
    const gh = new FakeGithub()
      .on('/user', json(200, viewerJson('riley')))
      .on('/user/teams', json(200, teamsJson([5])))
      .on('/repos/acme/api/pulls/3', json(200, pullJson({ number: 3 })))
    assert.equal(await getViewerLogin(gh), 'riley')
    assert.deepEqual(await getTeamIds(gh), [5])
    assert.equal((await getPull(gh, 'acme/api', 3))?.number, 3)
  })

  it('gives null for a pull request that is gone, and for teams the token may not list', async () => {
    const gh = new FakeGithub()
      .on('/repos/acme/api/pulls/', json(404, { message: 'Not Found' }))
      .on('/user/teams', json(403, { message: 'nope' }))
    assert.equal(await getPull(gh, 'acme/api', 3), null)
    assert.equal(await getTeamIds(gh), null)
  })
})

describe('the default branch', () => {
  it('is read from the repository endpoint', async () => {
    const gh = new FakeGithub().on('/repos/acme/api$', json(200, { default_branch: 'trunk' }))
    assert.equal(await getDefaultBranch(gh, 'acme/api'), 'trunk')
    assert.deepEqual(gh.paths(), ['/repos/acme/api'])
  })

  it('fails closed on a missing or odd name', async () => {
    for (const body of [
      {},
      { default_branch: '' },
      { default_branch: 'a' + String.fromCharCode(10) + 'b' },
    ]) {
      const gh = new FakeGithub().on('/repos/acme/api$', json(200, body))
      await assert.rejects(getDefaultBranch(gh, 'acme/api'), /unexpected/)
    }
  })
})

describe('turning a status into a typed failure', () => {
  const cases: [string, number, Record<string, string>, unknown, FailureKind][] = [
    ['a rejected token', 401, {}, { message: 'Bad credentials' }, 'auth'],
    ['Retry-After', 429, { 'retry-after': '30' }, {}, 'rate_limited'],
    [
      'an exhausted limit',
      403,
      {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1000',
        date: new Date(940_000).toUTCString(),
      },
      {},
      'rate_limited',
    ],
    [
      'a secondary limit with no header',
      403,
      {},
      { message: 'You have exceeded a secondary rate limit.' },
      'rate_limited',
    ],
    [
      'a plain 403',
      403,
      {},
      { message: 'Resource not accessible by personal access token' },
      'forbidden',
    ],
    [
      'a SAML 403',
      403,
      { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso' },
      { message: 'Resource protected by organization SAML enforcement.' },
      'forbidden',
    ],
    ['a 404', 404, {}, { message: 'Not Found' }, 'forbidden'],
    ['a 422', 422, {}, { message: 'Validation Failed' }, 'bad_request'],
    ['a 500', 500, {}, {}, 'server'],
    ['a 503', 503, {}, {}, 'server'],
    ['an odd status', 418, {}, {}, 'bad_response'],
    ['a 304 nobody asked for', 304, {}, null, 'bad_response'],
  ]
  for (const [name, status, headers, body, kind] of cases) {
    it(`${name} is ${kind}`, async () => {
      const gh = new FakeGithub().on('/user', json(status, body, headers))
      assert.equal((await kindOf(getViewerLogin(gh))).kind, kind)
    })
  }

  it('says how long GitHub asked to wait', async () => {
    const retry = new FakeGithub().on('/user', json(429, {}, { 'retry-after': '30' }))
    assert.equal((await kindOf(getViewerLogin(retry))).retryAfterMs, 30_000)
    const reset = new FakeGithub().on(
      '/user',
      json(
        403,
        {},
        {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': '1000',
          date: new Date(940_000).toUTCString(),
        },
      ),
    )
    assert.equal((await kindOf(getViewerLogin(reset))).retryAfterMs, 60_000)
  })

  it('turns a network failure and a missing token into typed failures', async () => {
    const down = new FakeGithub().on('/user', () => {
      throw new TypeError('fetch failed')
    })
    assert.equal((await kindOf(getViewerLogin(down))).kind, 'network')
    const signedOut = new FakeGithub().on('/user', () => {
      throw new TokenUnavailableError('gh is signed out')
    })
    const error = await kindOf(getViewerLogin(signedOut))
    assert.equal(error.kind, 'token_unavailable')
    assert.equal(error.message, 'gh is signed out')
  })

  it('names a token refused for a pinned account as account_unavailable, with its own sentence', async () => {
    const gh = new FakeGithub().on('/user', () => {
      throw new TokenUnavailableError('sign in as that account', { account: true })
    })
    const error = await kindOf(getViewerLogin(gh))
    assert.equal(error.kind, 'account_unavailable')
    assert.equal(error.message, 'sign in as that account')
  })

  it('fails closed when a good status carries nonsense', async () => {
    const gh = new FakeGithub().on('/user', json(200, undefined))
    assert.equal((await kindOf(getViewerLogin(gh))).kind, 'bad_response')
  })

  it('shortens and cleans a GitHub message before showing it', async () => {
    const gh = new FakeGithub().on('/user', json(403, { message: `bad\n${'x'.repeat(500)}` }))
    const error = await kindOf(getViewerLogin(gh))
    assert.ok(error.message.length < 260)
    assert.equal(error.message.includes('\n'), false)
  })
})
