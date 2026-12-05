// The repositories `init` offers when it asks which to review: the ones that recently asked the
// owner for a review. Two searches, the first page of each, read with the same login and the same
// read-only port as the watcher:
//
//   pull requests asking for a review now ─────────────┐
//                                                      ├─► count distinct pull requests per repository ─► most first, then by name, 10 at most
//   reviewed pull requests updated in the last 30 days ┘
//
// Nothing here is stored. If one search fails the other still supplies the list; when both fail, or the
// read takes more than 5 seconds, the result is `unreadable` and the caller asks the question without a list.

import { REVIEW_REQUESTED_QUERY, recentlyReviewedQuery, searchFirstPage } from './github-api.js'
import type { SearchPage } from './github-parse.js'
import type { Ports } from './ports.js'

export const SUGGEST_LIMIT = 10
export const SUGGEST_UNREADABLE = 'Could not read recent review requests; type the list.'
export const SUGGEST_READ_LIMIT_MS = 5_000

export type Suggestion = { repo: string; count: number }

export type Suggestions =
  { kind: 'found'; repos: Suggestion[] } | { kind: 'none' } | { kind: 'unreadable' }

/**
 * Repositories ranked by how many distinct pull requests each has across the pages (repository names are
 * already lower case; a pull request found by both searches counts once).
 */
export function rankRepos(pages: readonly SearchPage[]): Suggestion[] {
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  for (const page of pages) {
    for (const hit of page.hits) {
      const id = `${hit.repo}#${hit.number}`
      if (seen.has(id)) continue
      seen.add(id)
      counts.set(hit.repo, (counts.get(hit.repo) ?? 0) + 1)
    }
  }
  return [...counts]
    .map(([repo, count]) => ({ repo, count }))
    .sort((a, b) => b.count - a.count || (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0))
    .slice(0, SUGGEST_LIMIT)
}

export async function suggestRepos(
  ports: Pick<Ports, 'app' | 'clock' | 'deadlines'>,
): Promise<Suggestions> {
  const reading = new AbortController()
  const timer = new AbortController()
  try {
    const http = ports.app.github()
    const now = ports.clock.now()
    const read = Promise.allSettled([
      searchFirstPage(http, REVIEW_REQUESTED_QUERY, reading.signal),
      searchFirstPage(http, recentlyReviewedQuery(now), reading.signal),
    ]).then((settled) => ({
      pages: settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : [])),
      failed: settled.filter((s) => s.status === 'rejected').length,
    }))
    const limit = ports.deadlines.sleep(SUGGEST_READ_LIMIT_MS, timer.signal).then(() => null)
    const result = await Promise.race([read, limit])
    if (result === null || result.failed === 2) return { kind: 'unreadable' }
    const repos = rankRepos(result.pages)
    return repos.length === 0 ? { kind: 'none' } : { kind: 'found', repos }
  } catch {
    return { kind: 'unreadable' }
  } finally {
    reading.abort()
    timer.abort()
  }
}
