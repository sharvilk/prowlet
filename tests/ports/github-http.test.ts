import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'

import { GithubError } from '../../src/core/github-errors.js'
import type { TokenSource } from '../../src/core/watch-ports.js'
import { githubHttp } from '../../src/ports/github-http.js'
import type { FetchLike } from '../../src/ports/github-http.js'
import { watchedSignal } from '../watchedSignal.js'

const SECRET = 'ghp_thisIsATestTokenNotARealOne0123456789'

function tokens(): TokenSource & { invalidated: number } {
  const source = {
    invalidated: 0,
    get: () => Promise.resolve(SECRET),
    invalidate: () => void source.invalidated++,
  }
  return source
}

function recorder(reply: () => Response): {
  fetchImpl: FetchLike
  seen: { url: string; init: RequestInit }[]
} {
  const seen: { url: string; init: RequestInit }[] = []
  return {
    seen,
    fetchImpl: (url, init) => {
      seen.push({ url, init })
      return Promise.resolve(reply())
    },
  }
}

describe('the GitHub HTTP port', () => {
  it('follows redirects unless asked not to, then hands the redirect back as the answer', async () => {
    const { fetchImpl, seen } = recorder(() => new Response('', { status: 301 }))
    const http = githubHttp({ tokens: tokens(), fetchImpl })
    await http.get('/repos/a/b')
    assert.equal(seen[0]?.init.redirect, 'follow')
    const res = await http.get('/repos/a/b', { noRedirect: true })
    assert.equal(seen[1]?.init.redirect, 'manual')
    assert.equal(res.status, 301)
  })

  it('sends only GET, with the token, the API version and a user agent', async () => {
    const { fetchImpl, seen } = recorder(() => new Response('{"login":"riley"}', { status: 200 }))
    const http = githubHttp({ tokens: tokens(), fetchImpl })
    const res = await http.get('/user')
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.url, 'https://api.github.com/user')
    assert.equal(seen[0]?.init.method, 'GET')
    assert.equal(seen[0]?.init.body, undefined)
    const headers = seen[0]?.init.headers as Record<string, string>
    assert.equal(headers['authorization'], `Bearer ${SECRET}`)
    assert.equal(headers['x-github-api-version'], '2022-11-28')
    assert.equal(headers['user-agent'], 'prowlet')
    assert.deepEqual(res.body, { login: 'riley' })
  })

  it('hands back header names in lower case, whatever case the server used', async () => {
    const { fetchImpl } = recorder(
      () =>
        new Response('[]', { status: 200, headers: { Link: '<https://x?page=2>; rel="next"' } }),
    )
    const res = await githubHttp({ tokens: tokens(), fetchImpl }).get('/user/teams')
    assert.equal(res.headers['link'], '<https://x?page=2>; rel="next"')
    assert.equal(res.headers['Link'], undefined)
  })

  it('sends If-None-Match when given an ETag, and returns a 304 with no body', async () => {
    const { fetchImpl, seen } = recorder(
      () => new Response(null, { status: 304, headers: { 'x-poll-interval': '60' } }),
    )
    const res = await githubHttp({ tokens: tokens(), fetchImpl }).get(
      '/notifications?all=true&per_page=1',
      { etag: 'W/"a"' },
    )
    assert.equal((seen[0]?.init.headers as Record<string, string>)['if-none-match'], 'W/"a"')
    assert.equal(res.status, 304)
    assert.equal(res.body, null)
    assert.equal(res.headers['x-poll-interval'], '60')
  })

  it('forgets the token when GitHub rejects it, so the next request asks again', async () => {
    const source = tokens()
    const { fetchImpl } = recorder(
      () => new Response('{"message":"Bad credentials"}', { status: 401 }),
    )
    const res = await githubHttp({ tokens: source, fetchImpl }).get('/user')
    assert.equal(res.status, 401)
    assert.equal(source.invalidated, 1)
  })

  it('reports a network failure without the token or the cause in the message', async () => {
    const fetchImpl: FetchLike = () => Promise.reject(new TypeError(`fetch failed for ${SECRET}`))
    await assert.rejects(
      githubHttp({ tokens: tokens(), fetchImpl }).get('/user'),
      (error: unknown) => {
        assert.ok(error instanceof GithubError)
        assert.equal(error.kind, 'network')
        assert.equal(
          JSON.stringify([error.message, error.stack, String(error)]).includes(SECRET),
          false,
        )
        return true
      },
    )
  })

  it('gives an undefined body for a reply that is not JSON, and refuses a path that is not a path', async () => {
    const { fetchImpl } = recorder(() => new Response('<html>', { status: 200 }))
    const http = githubHttp({ tokens: tokens(), fetchImpl })
    assert.equal((await http.get('/user')).body, undefined)
    await assert.rejects(http.get('https://evil.example/x'), GithubError)
  })

  it('refuses an enormous response', async () => {
    const { fetchImpl } = recorder(() => new Response('x'.repeat(9 * 1024 * 1024), { status: 200 }))
    await assert.rejects(
      githubHttp({ tokens: tokens(), fetchImpl }).get('/user'),
      (e: unknown) => e instanceof GithubError && e.kind === 'bad_response',
    )
  })

  describe("the caller's signal", () => {
    /** A fetch that ends only when its signal aborts. */
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal as AbortSignal
        if (signal.aborted) return reject(new Error('aborted'))
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })

    it('holds no listener on a long-lived signal after many requests', async () => {
      // AbortSignal.any keeps a record on its sources that no listener count can see, so it is watched directly.
      const any = mock.method(AbortSignal, 'any')
      try {
        const source = watchedSignal()
        const { fetchImpl } = recorder(() => new Response('{}', { status: 200 }))
        const http = githubHttp({ tokens: tokens(), fetchImpl })
        for (let call = 0; call < 200; call += 1) {
          await http.get('/user', { signal: source.signal })
        }
        assert.equal(source.attached(), 0)
        assert.equal(any.mock.callCount(), 0, 'no composite signal is made on the caller signal')
      } finally {
        any.mock.restore()
      }
    })

    it('leaves no timer behind once a request ends', async () => {
      const timers = (): number =>
        process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
      const { fetchImpl } = recorder(() => new Response('{}', { status: 200 }))
      const http = githubHttp({ tokens: tokens(), fetchImpl })
      const before = timers()
      for (let call = 0; call < 20; call += 1) await http.get('/user')
      assert.equal(timers(), before)
    })

    it(
      'ends a request in flight when the caller aborts, and still lets go of the signal',
      { timeout: 10_000 },
      async () => {
        const source = watchedSignal()
        const http = githubHttp({ tokens: tokens(), fetchImpl: hanging })
        const pending = http.get('/user', { signal: source.signal })
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(source.attached(), 1)
        source.controller.abort()
        await assert.rejects(
          pending,
          (error) => error instanceof GithubError && error.kind === 'network',
        )
        assert.equal(source.attached(), 0)
      },
    )

    it('ends at once when the caller had already aborted', { timeout: 10_000 }, async () => {
      const source = watchedSignal()
      source.controller.abort()
      const http = githubHttp({ tokens: tokens(), fetchImpl: hanging })
      await assert.rejects(
        http.get('/user', { signal: source.signal }),
        (error) => error instanceof GithubError && error.kind === 'network',
      )
      assert.equal(source.attached(), 0)
    })

    it('still times out, and lets go of the signal when it does', { timeout: 10_000 }, async () => {
      const source = watchedSignal()
      const http = githubHttp({ tokens: tokens(), fetchImpl: hanging, timeoutMs: 20 })
      await assert.rejects(
        http.get('/user', { signal: source.signal }),
        (error) => error instanceof GithubError && error.kind === 'network',
      )
      assert.equal(source.attached(), 0)
    })
  })
})

describe('an answer past the size limit', () => {
  /** A response that hands out a mebibyte of `x` at each read, without end. */
  const endless = (): { res: Response; read: () => number; cancelled: () => boolean } => {
    let read = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          read++
          controller.enqueue(new Uint8Array(1024 * 1024).fill(120))
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    )
    return { res: new Response(body), read: () => read, cancelled: () => cancelled }
  }

  it('is given up once the limit is passed, and the connection is given back', async () => {
    const big = endless()
    const http = githubHttp({ tokens: tokens(), fetchImpl: recorder(() => big.res).fetchImpl })
    await assert.rejects(http.get('/user'), /GitHub sent a response that is too large/)
    assert.equal(big.read(), 9, 'eight mebibytes are allowed, and the next passes them')
    assert.equal(big.cancelled(), true)
  })

  it('reads an ordinary answer whole, a character split between two chunks included', async () => {
    const bytes = new TextEncoder().encode('{"name":"caf\u{e9}"}')
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 13))
        controller.enqueue(bytes.slice(13))
        controller.close()
      },
    })
    const http = githubHttp({
      tokens: tokens(),
      fetchImpl: recorder(() => new Response(body)).fetchImpl,
    })
    assert.deepEqual((await http.get('/user')).body, { name: 'caf\u{e9}' })
  })
})
