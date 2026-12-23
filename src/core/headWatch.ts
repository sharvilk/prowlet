// The question a running review asks between its passes: has the pull request's head moved on? One conditional GET of
// the pull request per question, which GitHub answers with a free 304 while nothing about the pull request changed.
// A read that fails for any reason, takes longer than its own short timeout, or answers something that is not a commit
// id counts as "not moved": a review is never stopped on a guess, and a slow GitHub costs seconds between passes, not
// the port's 30-second read timeout for each of up to ten checks. The request goes through the read port, so it keeps
// the request reserve.
//
//   before pass 2 ─► GET pulls/N ─► 200, head is another commit ─► the new commit id (the panel stops the review)
//                                ─► 200, same head / 304 / any failure / too slow ─► null (the review goes on)

import { forwardAbort } from './forwardAbort.js'
import type { Sleeper } from './ports.js'
import type { GithubHttp } from './watch-ports.js'

/** A SHA-1 commit id or a SHA-256 one, as the claim accepts both. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** How long one check may take. */
export const HEAD_CHECK_TIMEOUT_MS = 5_000

/**
 * Returns the function a panel calls before each pass after the first: the new head's commit id when the head moved,
 * null otherwise. It remembers GitHub's ETag between calls, so a pull request nobody touched costs no quota.
 */
export function headWatch(input: {
  http: GithubHttp
  /** Times the question out (the `deadlines` port's sleep); it resolves at once when the request's signal aborts, which ends its timer. */
  sleep: Sleeper['sleep']
  owner: string
  name: string
  number: number
  /** The commit under review. */
  head: string
  signal?: AbortSignal
  /** How long one check may take; absent means `HEAD_CHECK_TIMEOUT_MS`. */
  timeoutMs?: number
}): () => Promise<string | null> {
  const path = `/repos/${input.owner}/${input.name}/pulls/${input.number}`
  const reviewed = input.head.toLowerCase()
  const timeoutMs = input.timeoutMs ?? HEAD_CHECK_TIMEOUT_MS
  let etag: string | undefined
  return async () => {
    // One controller per question: the stop signal and the timeout end it, and it is given back when the question ends.
    const request = new AbortController()
    const release = input.signal === undefined ? undefined : forwardAbort(input.signal, request)
    try {
      const over = input.sleep(timeoutMs, request.signal).then(() => null)
      const read = input.http.get(path, {
        ...(etag === undefined ? {} : { etag }),
        signal: request.signal,
      })
      // A read that loses the race and fails later must not become an unhandled rejection.
      read.catch(() => undefined)
      const res = await Promise.race([read, over])
      if (res === null || res.status !== 200) return null
      const tag = res.headers['etag']
      if (typeof tag === 'string' && tag !== '') etag = tag
      const head = (res.body as { head?: { sha?: unknown } } | null | undefined)?.head?.sha
      if (typeof head !== 'string') return null
      const sha = head.toLowerCase()
      return COMMIT.test(sha) && sha !== reviewed ? sha : null
    } catch {
      return null
    } finally {
      // Ends the timer when the read won, and the read when the timer did.
      request.abort()
      release?.()
    }
  }
}
