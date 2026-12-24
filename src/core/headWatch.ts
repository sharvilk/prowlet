// The question a running review asks between its passes: has the pull request's head moved on, or has it ended? One
// conditional GET of the pull request per question, which GitHub answers with a free 304 while nothing about the pull
// request changed, and then the last answer still holds. A read that fails for any reason or takes longer than its own
// short timeout counts as "open and unchanged": a review is never stopped on a guess, and a slow GitHub costs seconds
// between passes, not the port's 30-second read timeout for each check. The request goes through the read port, so it
// keeps the request reserve.
//
//   before pass 2 ─► GET pulls/N ─► 200, closed and not merged ─► 'closed' (the panel stops the review)
//                                ─► 200, merged ─► 'merged' (it goes on; nothing is asked again)
//                                ─► 200, open, head is another commit ─► the new commit id (the panel stops it)
//                                ─► 200, open, same head / any failure / too slow ─► null (the review goes on)
//                                ─► 304 ─► what the last 200 said

import { forwardAbort } from './forwardAbort.js'
import type { Sleeper } from './ports.js'
import type { GithubHttp } from './watch-ports.js'

/** A SHA-1 commit id or a SHA-256 one, as the claim accepts both. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** How long one check may take. */
export const HEAD_CHECK_TIMEOUT_MS = 5_000

/** How a pull request ended while it was being reviewed. */
export type PullEnd = 'closed' | 'merged'

type Seen = { moved: string | null; ended: PullEnd | null }

const UNCHANGED: Seen = { moved: null, ended: null }

/**
 * The question about the head (the call itself) and about the pull request's end, over one read: asked together, the
 * end first, they cost one GET.
 */
export type HeadWatch = (() => Promise<string | null>) & { ended: () => Promise<PullEnd | null> }

/** What one answer of `GET pulls/N` says, for a review of `reviewed`. */
function seenIn(body: unknown, reviewed: string): Seen {
  const pull = body as
    { state?: unknown; merged?: unknown; head?: { sha?: unknown } } | null | undefined
  if (pull?.merged === true) return { moved: null, ended: 'merged' }
  if (pull?.state === 'closed' && pull.merged === false) return { moved: null, ended: 'closed' }
  const head = pull?.head?.sha
  if (typeof head !== 'string') return UNCHANGED
  const sha = head.toLowerCase()
  return { moved: COMMIT.test(sha) && sha !== reviewed ? sha : null, ended: null }
}

/**
 * Returns the function a panel calls before each pass after the first: the new head's commit id when the head of an open
 * pull request moved, null otherwise; its `ended` says whether the pull request was closed or merged. It remembers
 * GitHub's ETag and what that answer said, so a pull request nobody touched costs no quota.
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
}): HeadWatch {
  const path = `/repos/${input.owner}/${input.name}/pulls/${input.number}`
  const reviewed = input.head.toLowerCase()
  const timeoutMs = input.timeoutMs ?? HEAD_CHECK_TIMEOUT_MS
  let etag: string | undefined
  let last = UNCHANGED
  const look = async (): Promise<Seen> => {
    // a merge cannot be undone, so there is nothing left to ask
    if (last.ended === 'merged') return last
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
      if (res?.status === 304) return last
      if (res === null || res.status !== 200) return UNCHANGED
      const tag = res.headers['etag']
      if (typeof tag === 'string' && tag !== '') etag = tag
      last = seenIn(res.body, reviewed)
      return last
    } catch {
      return UNCHANGED
    } finally {
      // Ends the timer when the read won, and the read when the timer did.
      request.abort()
      release?.()
    }
  }
  // one read answers both: what `ended` read is what the next question about the head is answered from
  let held: Seen | null = null
  const moved = async (): Promise<string | null> => {
    const seen = held ?? (await look())
    held = null
    return seen.moved
  }
  const ended = async (): Promise<PullEnd | null> => {
    held = await look()
    return held.ended
  }
  return Object.assign(moved, { ended })
}
