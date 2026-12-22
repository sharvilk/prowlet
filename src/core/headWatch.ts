// The question a running review asks between its passes: has the pull request's head moved on? One conditional GET of
// the pull request per question, which GitHub answers with a free 304 while nothing about the pull request changed.
// A read that fails for any reason, or an answer that is not a commit id, counts as "not moved": a review is never
// stopped on a guess. The request goes through the read port, so it keeps its own timeout and the request reserve.
//
//   before pass 2 ─► GET pulls/N ─► 200, head is another commit ─► the new commit id (the panel stops the review)
//                                ─► 200, same head / 304 / any failure ─► null (the review goes on)

import type { GithubHttp } from './watch-ports.js'

const COMMIT = /^[0-9a-f]{40}$/

/**
 * Returns the function a panel calls before each pass after the first: the new head's commit id when the head moved,
 * null otherwise. It remembers GitHub's ETag between calls, so a pull request nobody touched costs no quota.
 */
export function headWatch(input: {
  http: GithubHttp
  owner: string
  name: string
  number: number
  /** The commit under review. */
  head: string
  signal?: AbortSignal
}): () => Promise<string | null> {
  const path = `/repos/${input.owner}/${input.name}/pulls/${input.number}`
  const reviewed = input.head.toLowerCase()
  let etag: string | undefined
  return async () => {
    try {
      const res = await input.http.get(path, {
        ...(etag === undefined ? {} : { etag }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (res.status !== 200) return null
      const tag = res.headers['etag']
      if (typeof tag === 'string' && tag !== '') etag = tag
      const head = (res.body as { head?: { sha?: unknown } } | null | undefined)?.head?.sha
      if (typeof head !== 'string') return null
      const sha = head.toLowerCase()
      return COMMIT.test(sha) && sha !== reviewed ? sha : null
    } catch {
      return null
    }
  }
}
