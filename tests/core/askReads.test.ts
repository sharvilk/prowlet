import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  COMMENT_PAGES,
  readConversationComments,
  readLineComments,
} from '../../src/core/askReads.js'
import { GithubError } from '../../src/core/github-errors.js'
import { FakeGithub, json } from '../fake-github.js'

const REPO = 'acme/api'

describe('the comment reads', () => {
  it('reads the conversation and the line comments from their own routes, GET only', async () => {
    const fake = new FakeGithub()
    fake.on(
      `/repos/${REPO}/issues/7/comments`,
      json(200, [
        { id: 1, body: 'hi', user: { login: 'octocat' }, created_at: '2026-12-01T10:00:00Z' },
      ]),
    )
    fake.on(
      `/repos/${REPO}/pulls/7/comments`,
      json(200, [
        { id: 2, body: 'on a line', path: 'src/a.ts', line: 9, user: { login: 'hubot' } },
      ]),
    )
    const conversation = await readConversationComments(fake, REPO, 7)
    const lines = await readLineComments(fake, REPO, 7)
    assert.deepEqual(fake.paths(), [
      `/repos/${REPO}/issues/7/comments?per_page=100&page=1`,
      `/repos/${REPO}/pulls/7/comments?per_page=100&page=1`,
    ])
    assert.equal(conversation.complete, true)
    assert.equal(conversation.entries[0]?.url, `https://github.com/${REPO}/pull/7#issuecomment-1`)
    assert.equal(lines.entries[0]?.path, 'src/a.ts')
    assert.equal(lines.entries[0]?.line, 9)
    assert.equal(lines.entries[0]?.url, `https://github.com/${REPO}/pull/7#discussion_r2`)
  })

  it('keeps an address only when it is on github.com, skips entries with no id, and drops a login that is not a login', async () => {
    const fake = new FakeGithub()
    fake.on(
      `/repos/${REPO}/issues/7/comments`,
      json(200, [
        { id: 1, body: 'a', html_url: 'https://evil.example/x', user: { login: 'ok-user' } },
        {
          id: 2,
          body: 'b',
          html_url: 'https://github.com/acme/api/pull/7#issuecomment-2',
          user: { login: 'bad login\n!' },
        },
        { body: 'no id' },
        'not an object',
      ]),
    )
    const { entries } = await readConversationComments(fake, REPO, 7)
    assert.deepEqual(
      entries.map((e) => [e.githubId, e.url, e.login]),
      [
        [1, `https://github.com/${REPO}/pull/7#issuecomment-1`, 'ok-user'],
        [2, 'https://github.com/acme/api/pull/7#issuecomment-2', null],
      ],
    )
  })

  it('stops at the page bound and says the list is not complete', async () => {
    const fake = new FakeGithub()
    fake.on(
      `/repos/${REPO}/issues/7/comments`,
      json(200, [{ id: 1, body: 'x' }], { link: '<https://api.github.com/x?page=2>; rel="next"' }),
    )
    const list = await readConversationComments(fake, REPO, 7)
    assert.equal(fake.calls.length, COMMENT_PAGES)
    assert.equal(list.complete, false)
  })

  it('throws the typed error when GitHub refuses, so the caller can soften it', async () => {
    const fake = new FakeGithub()
    fake.on(`/repos/${REPO}/pulls/7/comments`, json(403, { message: 'no' }))
    await assert.rejects(readLineComments(fake, REPO, 7), GithubError)
  })
})
