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
/** The most of a log downloaded before the read is given up: only its end is kept. */
const MAX_LOG_BYTES = 200 * 1024 * 1024
/** The largest response read; GitHub's own pages are far smaller. */
const MAX_BODY_CHARS = 8 * 1024 * 1024

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/** The last `keep` bytes of a response, read as it arrives so a huge log is never held whole. */
async function tailOf(res: Response, keep: number): Promise<string> {
  if (res.body === null) return ''
  let chunks: Uint8Array[] = []
  let held = 0
  let total = 0
  for await (const chunk of res.body) {
    total += chunk.length
    if (total > MAX_LOG_BYTES) throw new Error('the log is too large')
    chunks.push(chunk)
    held += chunk.length
    if (held > keep * 2) {
      chunks = [Buffer.concat(chunks).subarray(-keep)]
      held = keep
    }
  }
  return Buffer.concat(chunks).subarray(-keep).toString('utf8')
}

/**
 * A response's text, read as it arrives and given up as soon as it passes the limit, so an answer that is too large
 * is never held whole; null then. Leaving the loop cancels the body, which gives the connection back.
 */
async function boundedText(res: Response): Promise<string | null> {
  if (res.body === null) return ''
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of res.body) {
    text += decoder.decode(chunk, { stream: true })
    if (text.length > MAX_BODY_CHARS) return null
  }
  text += decoder.decode()
  return text.length > MAX_BODY_CHARS ? null : text
}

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
      let text: string | null
      // One controller per request: the caller's signal is chained into it and the timer ends it. Both are given back
      // when the request ends, so nothing stays attached to a signal that lives as long as the service, and no
      // 30-second timer outlives its request.
      const request = new AbortController()
      const release = get.signal === undefined ? undefined : forwardAbort(get.signal, request)
      const timer = setTimeout(() => request.abort(), timeoutMs)
      try {
        res = await fetchImpl(`${baseUrl}${path}`, {
          method: 'GET',
          redirect: get.noRedirect === true || get.logTail !== undefined ? 'manual' : 'follow',
          headers,
          signal: request.signal,
        })
        if (get.logTail !== undefined && res.status === 302) {
          // The address carries its own short-lived signature: it gets no token, and nothing else of this request.
          const location = res.headers.get('location') ?? ''
          if (!location.startsWith('https://')) throw new Error('the log has no https address')
          const log = await fetchImpl(location, {
            method: 'GET',
            redirect: 'error',
            headers: { 'user-agent': 'prowlet' },
            signal: request.signal,
          })
          const body = await tailOf(log, get.logTail)
          return { status: log.status, headers: {}, body }
        }
        text = res.status === 304 ? '' : await boundedText(res)
      } catch {
        throw new GithubError('network', 'could not reach GitHub; will try again')
      } finally {
        clearTimeout(timer)
        release?.()
      }
      if (res.status === 401) options.tokens.invalidate()
      if (text === null) {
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
