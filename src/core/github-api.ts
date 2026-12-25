// The GitHub requests the watcher makes, all reads: who the owner is, which teams, the
// notifications poll, the search, one pull request, one file. Each builds its own path from
// validated parts, sends it through the read-only port and returns parsed records. Status codes
// become typed errors here, in one place.

import { readApprovalFacts } from './approvalFacts.js'
import type { ApprovalFactsResult } from './approvalFacts.js'
import { GithubError, TokenUnavailableError } from './github-errors.js'
import {
  cleanText,
  nextPage,
  parseDefaultBranch,
  parseNotifications,
  parsePull,
  parseRepositoryFacts,
  parseSearch,
  parseTeams,
  parseViewerLogin,
  splitRepoKey,
} from './github-parse.js'
import type { NotificationThread, RepositoryFacts, SearchPage } from './github-parse.js'
import { pollSeconds } from './pacing.js'
import type { GetOptions, GithubHttp, HttpResponse } from './watch-ports.js'
import type { PullFacts, RepoKey } from './watch-types.js'

/** Open pull requests that ask the owner, or one of their teams, for a review. */
export const REVIEW_REQUESTED_QUERY = 'is:pr is:open archived:false review-requested:@me'
/** The owner's own open pull requests. */
export const OWN_PULLS_QUERY = 'is:pr is:open archived:false author:@me'
/** Days back that `recentlyReviewedQuery` looks for updates to pull requests the owner has reviewed. */
export const RECENTLY_REVIEWED_DAYS = 30
export const SEARCH_PAGE_SIZE = 100
/** GitHub's search returns at most 1,000 results, ten pages of 100. */
export const SEARCH_MAX_PAGES = 10
const NOTIFICATION_PAGE_SIZE = 100
/** Pages read in one go; a longer window is continued on the next pass (see `before`). */
const NOTIFICATION_MAX_PAGES = 10
const TEAM_MAX_PAGES = 5

const DEFAULT_SECONDARY_WAIT_MS = 60_000

export function messageOf(body: unknown): string {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const m = (body as Record<string, unknown>)['message']
    if (typeof m === 'string') return cleanText(m, 200)
  }
  return ''
}

export function rateLimitWait(res: HttpResponse): number | null {
  const retryAfter = res.headers['retry-after']
  if (retryAfter !== undefined && /^\d+$/.test(retryAfter.trim())) {
    return Number(retryAfter.trim()) * 1000
  }
  if (res.headers['x-ratelimit-remaining'] === '0') {
    const reset = Number(res.headers['x-ratelimit-reset'])
    const date = Date.parse(res.headers['date'] ?? '')
    if (Number.isFinite(reset) && !Number.isNaN(date)) return Math.max(1000, reset * 1000 - date)
    return DEFAULT_SECONDARY_WAIT_MS
  }
  if (/rate limit/i.test(messageOf(res.body))) return DEFAULT_SECONDARY_WAIT_MS
  return null
}

/** Sends a read and turns every refusal into a `GithubError`. `allow` lists statuses the caller handles itself. */
export async function readGithub(
  http: GithubHttp,
  path: string,
  options: GetOptions = {},
  allow: readonly number[] = [],
): Promise<HttpResponse> {
  let res: HttpResponse
  try {
    res = await http.get(path, options)
  } catch (error) {
    if (error instanceof GithubError) throw error
    if (error instanceof TokenUnavailableError) {
      throw new GithubError(
        error.account ? 'account_unavailable' : 'token_unavailable',
        error.message,
      )
    }
    throw new GithubError('network', 'could not reach GitHub; will try again')
  }
  const { status } = res
  if ((status >= 200 && status < 300) || allow.includes(status)) return res
  if (status === 304)
    throw new GithubError('bad_response', 'GitHub answered 304 to a request with no ETag', {
      status,
    })
  if (status === 401) {
    throw new GithubError(
      'auth',
      'GitHub rejected the token (401); sign in again with `gh auth login`',
      { status },
    )
  }
  if (status === 403 || status === 429) {
    const wait = rateLimitWait(res)
    if (wait !== null) {
      throw new GithubError('rate_limited', 'GitHub is rate limiting this token; waiting', {
        status,
        retryAfterMs: wait,
      })
    }
    const why = messageOf(res.body)
    throw new GithubError(
      'forbidden',
      `GitHub refused the request (${status})${why === '' ? '' : `: ${why}`}`,
      { status },
    )
  }
  if (status === 404 || status === 410) {
    throw new GithubError(
      'forbidden',
      `GitHub says not found (${status}); the token may not see it`,
      { status },
    )
  }
  if (status === 422) {
    throw new GithubError(
      'bad_request',
      `GitHub rejected the request (422): ${messageOf(res.body)}`,
      { status },
    )
  }
  if (status >= 500)
    throw new GithubError('server', `GitHub had a problem (${status}); will try again`, { status })
  throw new GithubError('bad_response', `GitHub answered with status ${status}`, { status })
}

/**
 * `softRead`, except that a rate limit is not softened: it is thrown, so a caller that stops on a shared fault
 * (the head-move pass) sees it instead of an answer degraded to "unknown".
 */
export async function softReadUnlessLimited<T>(fallback: T, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof GithubError && error.kind !== 'rate_limited') return fallback
    throw error
  }
}

/** A read that may fail without failing the caller: a `GithubError` gives `fallback`, anything else is a bug and is thrown. */
export async function softRead<T>(fallback: T, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof GithubError) return fallback
    throw error
  }
}

/** Why a paged read stopped: at the last page, at the page limit, or at a `next` link that could not be followed. */
export type PagedEnd = 'last' | 'limit' | 'bad_link'

/** What a page's `Link` header says comes after it: nothing, a next page to follow, or a `next` link that cannot be followed. */
export function linkAfter(link: string | undefined): 'last' | 'next' | 'bad_link' {
  if (nextPage(link) !== null) return 'next'
  return link !== undefined && /rel="next"/.test(link) ? 'bad_link' : 'last'
}

/**
 * Reads a paged list one page at a time, handing each body to `onPage` as it arrives, so what was
 * read before a failure stays with the caller. The `Link` header names are lower case (the port's
 * rule). Stops after `maxPages`.
 */
export async function eachPage(
  http: GithubHttp,
  pathOf: (page: number) => string,
  onPage: (body: unknown) => void,
  maxPages: number,
): Promise<PagedEnd> {
  for (let page = 1; page <= maxPages; page++) {
    const res = await readGithub(http, pathOf(page))
    onPage(res.body)
    const after = linkAfter(res.headers['link'])
    if (after !== 'next') return after
  }
  return 'limit'
}

export async function getViewerLogin(http: GithubHttp): Promise<string> {
  return parseViewerLogin((await readGithub(http, '/user')).body)
}

/** The ids of the owner's teams, or null when the token may not list them (no `read:org`). */
export async function getTeamIds(http: GithubHttp): Promise<number[] | null> {
  const ids: number[] = []
  try {
    await eachPage(
      http,
      (page) => `/user/teams?per_page=100&page=${page}`,
      (body) => ids.push(...parseTeams(body)),
      TEAM_MAX_PAGES,
    )
  } catch (error) {
    if (error instanceof GithubError && error.kind === 'forbidden') return null
    throw error
  }
  return ids
}

export type NotificationsProbe = {
  changed: boolean
  etag: string | null
  pollSeconds: number
  /** GitHub's own clock (the `Date` header, ms); null when it did not send one. */
  serverTime: number | null
}

/**
 * The cheap "anything new?" question: one notification, with the last ETag. A 304 is free and
 * means nothing changed. `all=true` includes notifications already read in GitHub's own screens.
 */
export async function probeNotifications(
  http: GithubHttp,
  etag: string | null,
): Promise<NotificationsProbe> {
  const res = await readGithub(
    http,
    '/notifications?all=true&per_page=1',
    etag === null ? {} : { etag },
    [304],
  )
  const interval = pollSeconds(res.headers['x-poll-interval'])
  const date = Date.parse(res.headers['date'] ?? '')
  const serverTime = Number.isNaN(date) ? null : date
  if (res.status === 304) return { changed: false, etag, pollSeconds: interval, serverTime }
  return { changed: true, etag: res.headers['etag'] ?? null, pollSeconds: interval, serverTime }
}

/**
 * Notifications updated after `sinceIso` (and before `beforeIso` when given), newest first, up to
 * a bounded number of pages. `more` means older ones are still unread: ask again with `before`
 * set to the oldest time seen.
 */
export async function listNotificationsSince(
  http: GithubHttp,
  sinceIso: string,
  beforeIso: string | null = null,
): Promise<{ threads: NotificationThread[]; more: boolean; malformed: number }> {
  const threads: NotificationThread[] = []
  let malformed = 0
  const since = encodeURIComponent(sinceIso)
  const before = beforeIso === null ? '' : `&before=${encodeURIComponent(beforeIso)}`
  const end = await eachPage(
    http,
    (page) =>
      `/notifications?all=true&since=${since}${before}&per_page=${NOTIFICATION_PAGE_SIZE}&page=${page}`,
    (body) => {
      const parsed = parseNotifications(body)
      threads.push(...parsed.threads)
      malformed += parsed.malformed
    },
    NOTIFICATION_MAX_PAGES,
  )
  return { threads, more: end === 'limit', malformed }
}

export async function searchReviewRequests(http: GithubHttp, page: number): Promise<SearchPage> {
  return searchPage(http, REVIEW_REQUESTED_QUERY, page)
}

export async function searchOwnPulls(http: GithubHttp, page: number): Promise<SearchPage> {
  return searchPage(http, OWN_PULLS_QUERY, page)
}

async function searchPage(http: GithubHttp, query: string, page: number): Promise<SearchPage> {
  const q = encodeURIComponent(query)
  const res = await readGithub(
    http,
    `/search/issues?q=${q}&per_page=${SEARCH_PAGE_SIZE}&page=${page}`,
  )
  return parseSearch(res.body)
}

/** Pull requests the owner reviewed that were updated in the last `RECENTLY_REVIEWED_DAYS` days before `nowMs`. */
export function recentlyReviewedQuery(nowMs: number): string {
  const since = new Date(nowMs - RECENTLY_REVIEWED_DAYS * 24 * 60 * 60 * 1000)
  return `is:pr reviewed-by:@me updated:>=${since.toISOString().slice(0, 10)}`
}

/** The first page (at most `SEARCH_PAGE_SIZE` results) of any pull request search; `signal` abandons the read. */
export async function searchFirstPage(
  http: GithubHttp,
  query: string,
  signal?: AbortSignal,
): Promise<SearchPage> {
  const q = encodeURIComponent(query)
  const res = await readGithub(
    http,
    `/search/issues?q=${q}&per_page=${SEARCH_PAGE_SIZE}&page=1`,
    signal === undefined ? {} : { signal },
  )
  return parseSearch(res.body)
}

/** One pull request, read fresh; null when it no longer exists or is not visible. */
export async function getPull(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  /** Told the answer as GitHub sent it, for a caller that needs a figure `PullFacts` does not carry. */
  onBody?: (body: unknown) => void,
): Promise<PullFacts | null> {
  return (await getPullWithText(http, repo, number, onBody))?.pull ?? null
}

/** A pull request with its title and description exactly as GitHub gave them, for the pre-trust scan (the parsed title is cleaned). */
export type PullWithText = {
  pull: PullFacts
  rawTitle: string
  rawBody: string
  /** The author's association and the fork flag, for the approval path; `unreadable` when the base repository could not be read. */
  approval: ApprovalFactsResult
}

/** `getPull`, keeping the raw title and description; a title or description of the wrong type is a malformed answer. */
export async function getPullWithText(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  onBody?: (body: unknown) => void,
): Promise<PullWithText | null> {
  const { owner, name } = splitRepoKey(repo)
  try {
    const res = await readGithub(http, `/repos/${owner}/${name}/pulls/${number}`)
    const pull = parsePull(res.body)
    onBody?.(res.body)
    const root = res.body as { title?: unknown; body?: unknown }
    if (typeof root.title !== 'string' || (root.body !== null && typeof root.body !== 'string')) {
      throw new GithubError('bad_response', 'GitHub sent a pull request with no readable text')
    }
    return {
      pull,
      rawTitle: root.title,
      rawBody: root.body ?? '',
      approval: readApprovalFacts(res.body),
    }
  } catch (error) {
    if (error instanceof GithubError && (error.status === 404 || error.status === 410)) return null
    throw error
  }
}

/** What GitHub answers for a repository's own name: the repository, nothing there, or a redirect to somewhere else. */
export type RepositoryAnswer =
  { kind: 'found'; facts: RepositoryFacts } | { kind: 'missing' } | { kind: 'redirected' }

const REDIRECTS = [301, 302, 307, 308]

/** Reads the repository at its name without following a redirect, so a renamed or moved name is told apart from a repository. */
export async function getRepository(
  http: GithubHttp,
  repo: RepoKey,
  signal?: AbortSignal,
): Promise<RepositoryAnswer> {
  const { owner, name } = splitRepoKey(repo)
  try {
    const res = await readGithub(
      http,
      `/repos/${owner}/${name}`,
      { noRedirect: true, ...(signal === undefined ? {} : { signal }) },
      REDIRECTS,
    )
    if (REDIRECTS.includes(res.status)) return { kind: 'redirected' }
    return { kind: 'found', facts: parseRepositoryFacts(res.body) }
  } catch (error) {
    if (error instanceof GithubError && (error.status === 404 || error.status === 410)) {
      return { kind: 'missing' }
    }
    throw error
  }
}

/** The name of the repository's default branch, as GitHub's repository endpoint gives it. */
export async function getDefaultBranch(http: GithubHttp, repo: RepoKey): Promise<string> {
  const { owner, name } = splitRepoKey(repo)
  return parseDefaultBranch((await readGithub(http, `/repos/${owner}/${name}`)).body)
}
