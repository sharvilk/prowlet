import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { headWatch } from '../../src/core/headWatch.js'
import type { GithubHttp } from '../../src/core/watch-ports.js'
import { FakeGithub, json } from '../fake-github.js'
import { sha } from '../fixtures/github.js'

const PATH = '/repos/acme/api/pulls/7'
const OLD = sha(0xa1)
const NEW = sha(0xc1)

const watchOf = (http: GithubHttp, signal?: AbortSignal) =>
  headWatch({
    http,
    owner: 'acme',
    name: 'api',
    number: 7,
    head: OLD,
    ...(signal === undefined ? {} : { signal }),
  })

describe('headWatch', () => {
  it('says nothing moved while the head is the one under review', async () => {
    const gh = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: OLD } }))
    assert.equal(await watchOf(gh)(), null)
  })

  it('names the new head, lower-cased, when the pull request has another one', async () => {
    const gh = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: NEW.toUpperCase() } }))
    assert.equal(await watchOf(gh)(), NEW)
  })

  it('compares heads without regard to case', async () => {
    const gh = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: OLD } }))
    const upper = headWatch({
      http: gh,
      owner: 'acme',
      name: 'api',
      number: 7,
      head: OLD.toUpperCase(),
    })
    assert.equal(await upper(), null)
  })

  it('sends the ETag it was given and counts a 304 as not moved', async () => {
    const gh = new FakeGithub().on(`${PATH}$`, (_path, options) =>
      options.etag === 'W/"x"'
        ? json(304, null)
        : json(200, { head: { sha: OLD } }, { etag: 'W/"x"' }),
    )
    const ask = watchOf(gh)
    assert.equal(await ask(), null)
    assert.equal(await ask(), null)
    assert.deepEqual(
      gh.calls.map((call) => call.options.etag),
      [undefined, 'W/"x"'],
    )
    assert.equal(gh.calls.length, 2)
  })

  it('makes one request to one path per question, never anything else', async () => {
    const gh = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: OLD } }))
    const ask = watchOf(gh)
    await ask()
    await ask()
    assert.deepEqual(gh.paths(), [PATH, PATH])
  })

  it('never says moved on a read that failed or an answer that is not a commit id', async () => {
    const answers = [
      json(500, { head: { sha: NEW } }),
      json(404, { head: { sha: NEW } }),
      json(304, { head: { sha: NEW } }),
      json(202, { head: { sha: NEW } }),
      json(500, { message: 'oops' }),
      json(404, { message: 'gone' }),
      json(403, { message: 'rate' }),
      json(200, null),
      json(200, 'text'),
      json(200, {}),
      json(200, { head: null }),
      json(200, { head: { sha: 7 } }),
      json(200, { head: { sha: 'not-a-commit' } }),
      json(200, { head: { sha: NEW.slice(0, 7) } }),
    ]
    for (const answer of answers) {
      const gh = new FakeGithub().on(`${PATH}$`, answer)
      assert.equal(await watchOf(gh)(), null, JSON.stringify(answer))
    }
    const thrown: GithubHttp = { get: () => Promise.reject(new Error('network down')) }
    assert.equal(await watchOf(thrown)(), null)
  })

  it('passes the stop signal to the request', async () => {
    const stop = new AbortController()
    const gh = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: OLD } }))
    await watchOf(gh, stop.signal)()
    assert.equal(gh.calls[0]?.options.signal, stop.signal)
  })
})
