import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  cleanText,
  nextPage,
  parseNotifications,
  parsePull,
  parsePullUrl,
  parseSearch,
  parseTeams,
  parseViewerLogin,
  repoKey,
} from '../../src/core/github-parse.js'
import { GithubError } from '../../src/core/github-errors.js'
import { pullJson, searchJson, sha, teamsJson, threadJson, viewerJson } from '../fixtures/github.js'

const badResponse = (error: unknown): boolean =>
  error instanceof GithubError && error.kind === 'bad_response'

describe('parsing a pull request', () => {
  it('reads the fields the watcher needs and ignores the rest', () => {
    const pull = parsePull(pullJson({ labels: ['bug'], users: ['a', 'b'], teams: [7] }))
    assert.deepEqual(pull, {
      repo: 'acme/api',
      number: 1,
      title: 'Add the retry helper',
      state: 'open',
      merged: false,
      draft: false,
      author: { login: 'sam-author', isBot: false },
      labels: ['bug'],
      requestedUsers: ['a', 'b'],
      requestedTeamIds: [7],
      createdAt: '2026-11-25T09:30:00Z',
      headSha: sha(0xa1),
      baseSha: sha(0xb1),
      baseRef: 'main',
      repositoryId: '5001',
    })
  })

  it('reads the repository id tolerantly: a missing or odd one is null, never a failed read', () => {
    const odd = (id: unknown): string | null => {
      const copy = structuredClone(pullJson()) as { base: { repo: Record<string, unknown> } }
      copy.base.repo['id'] = id
      return parsePull(copy).repositoryId
    }
    assert.equal(odd(77), '77')
    for (const bad of [undefined, null, 0, -4, 1.5, '77', Number.MAX_SAFE_INTEGER + 2, {}]) {
      assert.equal(odd(bad), null, String(bad))
    }
  })

  it('fails closed on every missing or wrongly shaped field', () => {
    const good = pullJson() as Record<string, unknown>
    const cases: [string, (p: Record<string, unknown>) => void][] = [
      ['no state', (p) => delete p['state']],
      ['unknown state', (p) => (p['state'] = 'draft')],
      ['no draft flag', (p) => delete p['draft']],
      ['no user', (p) => delete p['user']],
      ['no requested_reviewers', (p) => delete p['requested_reviewers']],
      ['requested_teams not a list', (p) => (p['requested_teams'] = {})],
      ['a team with no id', (p) => (p['requested_teams'] = [{ slug: 'x' }])],
      ['a short head sha', (p) => (p['head'] = { ...(p['head'] as object), sha: 'abc' })],
      [
        'a non-hex base sha',
        (p) => (p['base'] = { ...(p['base'] as object), sha: 'z'.repeat(40) }),
      ],
      ['no creation time', (p) => delete p['created_at']],
      ['no base repository', (p) => (p['base'] = { sha: sha(0xb1), ref: 'main' })],
      ['no number', (p) => delete p['number']],
      ['an empty title', (p) => (p['title'] = '')],
    ]
    for (const [name, mutate] of cases) {
      const copy = structuredClone(good)
      mutate(copy)
      assert.throws(() => parsePull(copy), badResponse, name)
    }
    for (const junk of [null, 'text', 5, [], undefined]) {
      assert.throws(() => parsePull(junk), badResponse)
    }
  })

  it('marks bots by type or by a [bot] login, and cleans a title written by someone else', () => {
    assert.equal(parsePull(pullJson({ author: 'x', authorType: 'Bot' })).author.isBot, true)
    assert.equal(parsePull(pullJson({ author: 'x[bot]' })).author.isBot, true)
    const title = parsePull(pullJson({ title: `a\u0000b\nc\u001b[31m${'x'.repeat(600)}` })).title
    assert.equal(title.length, 500)
    assert.equal(title.startsWith('a b c [31mx'), true)
  })

  it('keys the pull request on the repository GitHub says it is in, in lower case', () => {
    const pull = pullJson({ repo: 'Acme/API-Renamed' })
    assert.equal(parsePull(pull).repo, 'acme/api-renamed')
    const copy = structuredClone(pull) as { base: { repo: unknown } }
    copy.base.repo = { full_name: 'no-slash' }
    assert.throws(() => parsePull(copy), badResponse)
  })

  it('accepts a 64-character commit id', () => {
    assert.equal(parsePull(pullJson({ head: 'a'.repeat(64) })).headSha.length, 64)
  })
})

describe('parsing notifications', () => {
  it('reads a pull request thread, and gives no reference for any other kind or URL', () => {
    const { threads } = parseNotifications([
      threadJson({ number: 3 }),
      threadJson({ number: 4, type: 'Issue' }),
      threadJson({ number: 5, url: 'https://example.com/repos/acme/api/pulls/5' }),
      threadJson({ number: 6, url: 'https://api.github.com/repos/acme/api/pulls/6/../../../x' }),
      threadJson({ number: 7, url: 'https://api.github.com/repos/acme/api/issues/7' }),
    ])
    assert.deepEqual(
      threads.map((t) => t.pull),
      [{ repo: 'acme/api', number: 3 }, null, null, null, null],
    )
    assert.equal(threads[0]?.reason, 'review_requested')
  })

  it('fails closed on an envelope that is not a list', () => {
    assert.throws(() => parseNotifications({}), badResponse)
    assert.throws(() => parseNotifications('text'), badResponse)
  })

  it('skips and counts a malformed element and keeps the others', () => {
    const { threads, malformed } = parseNotifications([
      { id: '1' },
      threadJson({ number: 2 }),
      threadJson({ number: 3, updatedAt: 'not a time' }),
      'junk',
      threadJson({ number: 4 }),
    ])
    assert.equal(malformed, 3)
    assert.deepEqual(
      threads.map((t) => t.pull?.number),
      [2, 4],
    )
  })
})

describe('parsing a search result', () => {
  it('reads pull requests only, lower-casing the repository', () => {
    const page = parseSearch(
      searchJson(
        [
          { repo: 'Acme/API', number: 2 },
          { number: 3, issue: true },
        ],
        { total: 9 },
      ),
    )
    assert.deepEqual(
      page.hits.map((h) => `${h.repo}#${h.number}`),
      ['acme/api#2'],
    )
    assert.equal(page.totalCount, 9)
    assert.equal(page.incomplete, false)
  })

  it('fails closed on an envelope that is not a search result', () => {
    assert.throws(() => parseSearch({ items: [] }), badResponse)
    assert.throws(() => parseSearch({ total_count: 1, incomplete_results: false }), badResponse)
  })

  it('skips and counts a malformed hit and keeps the others', () => {
    const broken = searchJson([{ number: 1 }, { number: 2 }]) as {
      items: Record<string, unknown>[]
    }
    broken.items[0]!['repository_url'] = 'https://api.github.com/not-a-repo'
    const page = parseSearch(broken)
    assert.equal(page.malformed, 1)
    assert.deepEqual(
      page.hits.map((h) => h.number),
      [2],
    )
  })
})

describe('parsing identity', () => {
  it('reads the login and the team ids', () => {
    assert.equal(parseViewerLogin(viewerJson('riley')), 'riley')
    assert.deepEqual(parseTeams(teamsJson([1, 2])), [1, 2])
    assert.throws(() => parseViewerLogin({}), badResponse)
    assert.throws(() => parseTeams([{ id: 'x' }]), badResponse)
  })
})

describe('small helpers', () => {
  it('validates repository names', () => {
    assert.equal(repoKey('Acme', 'API'), 'acme/api')
    for (const [owner, name] of [
      ['', 'x'],
      ['a b', 'x'],
      ['acme', '..'],
      ['acme', 'a/b'],
      ['-acme', 'x'],
      ['acme_corp', 'x'],
      ['_acme', 'x'],
      ['acme', ''],
    ] as const) {
      assert.equal(repoKey(owner, name), null, `${owner}/${name}`)
    }
  })

  it('parses only well-formed pull request URLs', () => {
    assert.deepEqual(parsePullUrl('https://api.github.com/repos/acme/api/pulls/12'), {
      repo: 'acme/api',
      number: 12,
    })
    assert.equal(parsePullUrl('https://api.github.com/repos/acme/api/pulls/0'), null)
    assert.equal(parsePullUrl('http://api.github.com/repos/acme/api/pulls/12'), null)
    assert.equal(parsePullUrl('https://api.github.com/repos/acme/api/pulls/12?x=1'), null)
  })

  it('finds the next page in a Link header', () => {
    const link =
      '<https://api.github.com/notifications?all=true&page=2>; rel="next", <https://api.github.com/notifications?all=true&page=5>; rel="last"'
    assert.equal(nextPage(link), 2)
    assert.equal(nextPage('<https://api.github.com/x?page=1>; rel="prev"'), null)
    assert.equal(nextPage(undefined), null)
  })

  it('replaces control characters and cuts long text', () => {
    assert.equal(cleanText('a\tb\u007fc', 10), 'a b c')
    assert.equal(cleanText('abcdef', 3), 'abc')
  })
})
