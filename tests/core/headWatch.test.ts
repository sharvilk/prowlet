import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { HEAD_CHECK_TIMEOUT_MS, headWatch } from '../../src/core/headWatch.js'
import type { Sleeper } from '../../src/core/ports.js'
import type { GithubHttp } from '../../src/core/watch-ports.js'
import { FakeGithub, json } from '../fake-github.js'
import { sha } from '../fixtures/github.js'

const PATH = '/repos/acme/api/pulls/7'
const OLD = sha(0xa1)
const NEW = sha(0xc1)

/** A sleeper that, like the real one, ends only when its signal aborts (so its timer is given back) unless told to elapse. */
const endsOnAbort: Sleeper['sleep'] = (_ms, signal) =>
  new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))

const watchOf = (http: GithubHttp, signal?: AbortSignal, sleep: Sleeper['sleep'] = endsOnAbort) =>
  headWatch({
    http,
    sleep,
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
      sleep: endsOnAbort,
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

  it('ends the question when the stop signal fires, and says nothing moved', async () => {
    const stop = new AbortController()
    let sent: AbortSignal | undefined
    const hangs: GithubHttp = {
      get: (_path, options) => {
        sent = options?.signal
        return new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        )
      },
    }
    const pending = watchOf(hangs, stop.signal)()
    stop.abort()
    assert.equal(await pending, null)
    assert.equal(sent?.aborted, true)
  })

  it('accepts a 64-digit commit id as well as a 40-digit one, and nothing in between', async () => {
    const long = 'e'.repeat(64)
    const moved = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: long } }))
    assert.equal(await watchOf(moved)(), long)
    for (const odd of ['e'.repeat(41), 'e'.repeat(63)]) {
      const gh = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: odd } }))
      assert.equal(await watchOf(gh)(), null)
    }
  })

  it('gives up on a read that outlives its timeout and ends it', async () => {
    let sent: AbortSignal | undefined
    const hangs: GithubHttp = {
      get: (_path, options) => {
        sent = options?.signal
        return new Promise(() => undefined)
      },
    }
    const waited: number[] = []
    const elapses: Sleeper['sleep'] = (ms) => {
      waited.push(ms)
      return Promise.resolve()
    }
    assert.equal(await watchOf(hangs, undefined, elapses)(), null)
    assert.deepEqual(waited, [HEAD_CHECK_TIMEOUT_MS])
    assert.equal(HEAD_CHECK_TIMEOUT_MS, 5_000)
    assert.equal(sent?.aborted, true, 'the request is ended, not left to hang')
  })

  it('does not leave a read that fails after the timeout unhandled', async () => {
    const late: GithubHttp = {
      get: (_path, options) =>
        new Promise((_resolve, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    }
    assert.equal(await watchOf(late, undefined, () => Promise.resolve())(), null)
  })

  it('ends its timer when the read answers first', async () => {
    const gh = new FakeGithub().on(`${PATH}$`, json(200, { head: { sha: OLD } }))
    let timerSignal: AbortSignal | undefined
    const sleeper: Sleeper['sleep'] = (ms, signal) => {
      timerSignal = signal
      return endsOnAbort(ms, signal)
    }
    await watchOf(gh, undefined, sleeper)()
    assert.equal(timerSignal?.aborted, true)
  })
})

describe('headWatch: a pull request that ended', () => {
  const merged = { state: 'closed', merged: true, head: { sha: NEW } }
  const closed = { state: 'closed', merged: false, head: { sha: NEW } }

  it('says closed without merging, merged or neither, from the same read', async () => {
    const cases: [object, 'closed' | 'merged' | null][] = [
      [closed, 'closed'],
      [merged, 'merged'],
      [{ state: 'open', merged: false, head: { sha: OLD } }, null],
      [{ state: 'closed', head: { sha: OLD } }, null],
      [{ head: { sha: OLD } }, null],
    ]
    for (const [body, expected] of cases) {
      const gh = new FakeGithub().on(`${PATH}$`, json(200, body))
      assert.equal(await watchOf(gh).ended(), expected, JSON.stringify(body))
    }
  })

  it('never says a head moved on a pull request that ended, so a merged review goes on', async () => {
    for (const body of [merged, closed]) {
      const gh = new FakeGithub().on(`${PATH}$`, json(200, body))
      assert.equal(await watchOf(gh)(), null)
    }
  })

  it('counts a read that fails as open and unchanged', async () => {
    for (const answer of [json(500, closed), json(404, merged), json(200, null)]) {
      const gh = new FakeGithub().on(`${PATH}$`, answer)
      assert.equal(await watchOf(gh).ended(), null)
    }
    const thrown: GithubHttp = { get: () => Promise.reject(new Error('network down')) }
    assert.equal(await watchOf(thrown).ended(), null)
  })

  it('keeps what it last saw across a 304, so a second question hears the same', async () => {
    for (const body of [closed, { state: 'open', merged: false, head: { sha: NEW } }]) {
      const gh = new FakeGithub().on(`${PATH}$`, (_path, options) =>
        options.etag === 'W/"x"' ? json(304, null) : json(200, body, { etag: 'W/"x"' }),
      )
      const ask = watchOf(gh)
      const first = [await ask.ended(), await ask()]
      assert.deepEqual([await ask.ended(), await ask()], first)
    }
  })

  it('asks no more once it saw the merge, which cannot be undone', async () => {
    const gh = new FakeGithub().on(`${PATH}$`, json(200, merged))
    const ask = watchOf(gh)
    assert.equal(await ask.ended(), 'merged')
    assert.equal(await ask.ended(), 'merged')
    assert.equal(await ask(), null)
    assert.equal(gh.calls.length, 1)
  })

  it('ends its timer and its request after a question about the end too', async () => {
    const signals: AbortSignal[] = []
    const gh = new FakeGithub().on(`${PATH}$`, json(200, closed))
    const sleeper: Sleeper['sleep'] = (ms, signal) => {
      signals.push(signal)
      return endsOnAbort(ms, signal)
    }
    await watchOf(gh, undefined, sleeper).ended()
    assert.deepEqual(
      signals.map((s) => s.aborted),
      [true],
    )
  })
})
