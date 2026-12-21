// The read-only HTTP port to GitHub's REST API. It sends GET requests with the owner's token and
// nothing else: there is no code path here that sends any other method, so the watcher cannot
// post, review, react or mark a notification read through it. The token is fetched from the token
// source for each request, sent as a header and never logged or put in an error.

import { forwardAbort } from '../core/forwardAbort.js'
import { GithubError } from '../core/github-errors.js'
import type { GetOptions, GithubHttp, HttpResponse, TokenSource } from '../core/watch-ports.js'

export const GITHUB_API = 'https://api.github.com'
const API_VERSION = '2022-11-28'
const REQUEST_TIMEOUT_MS = 30_000
/** The largest response read; GitHub's own pages are far smaller. */
const MAX_BODY_CHARS = 8 * 1024 * 1024

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

export function githubHttp(options: {
  tokens: TokenSource
  fetchImpl?: FetchLike
  baseUrl?: string
  timeoutMs?: number
}): GithubHttp {
  const fetchImpl = options.fetchImpl ?? fetch
  const baseUrl = options.baseUrl ?? GITHUB_API
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS

  return {
    async get(path: string, get: GetOptions = {}): Promise<HttpResponse> {
      if (!path.startsWith('/'))
        throw new GithubError('bad_request', 'a GitHub path must start with /')
      const token = await options.tokens.get()
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': API_VERSION,
        'user-agent': 'prowlet',
      }
      if (get.etag !== undefined) headers['if-none-match'] = get.etag

      let res: Response
      let text: string
      // One controller per request: the caller's signal is chained into it and the timer ends it. Both are given back
      // when the request ends, so nothing stays attached to a signal that lives as long as the service, and no
      // 30-second timer outlives its request.
      const request = new AbortController()
      const release = get.signal === undefined ? undefined : forwardAbort(get.signal, request)
      const timer = setTimeout(() => request.abort(), timeoutMs)
      try {
        res = await fetchImpl(`${baseUrl}${path}`, {
          method: 'GET',
          redirect: get.noRedirect === true ? 'manual' : 'follow',
          headers,
          signal: request.signal,
        })
        text = res.status === 304 ? '' : await res.text()
      } catch {
        throw new GithubError('network', 'could not reach GitHub; will try again')
      } finally {
        clearTimeout(timer)
        release?.()
      }
      if (res.status === 401) options.tokens.invalidate()
      if (text.length > MAX_BODY_CHARS) {
        throw new GithubError('bad_response', 'GitHub sent a response that is too large')
      }

      let body: unknown = null
      if (text !== '') {
        try {
          body = JSON.parse(text)
        } catch {
          body = undefined // not JSON: the caller treats a missing body as an unexpected response
        }
      }
      return { status: res.status, headers: Object.fromEntries(res.headers), body }
    },
  }
}
