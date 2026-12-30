// Turns GitHub's JSON into the typed records the watcher uses. Every parser fails closed: a field
// that is missing or the wrong shape is a `bad_response` error, never a default, so a pull request
// is never queued on a guess. Unknown fields are ignored. A URL out of a response is parsed, never
// followed: the watcher builds every request path itself from a validated owner, name and number.

import { GithubError } from './github-errors.js'
import { isRecord, wholeNumber } from './jsonShape.js'
import type { JsonObject } from './jsonShape.js'
import type { PullFacts, RepoKey } from './watch-types.js'

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
/**
 * The one login rule, for every user login and for the pinned account: 1 to 39 letters, digits, hyphens or
 * underscores (enterprise-managed `handle_shortcode`), never starting with a hyphen or underscore, so a login
 * is never read as a flag. Repository owners may not hold `_`.
 */
export const USER_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/
const NAME = /^[A-Za-z0-9._-]{1,100}$/
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const MAX_TITLE = 500
/** Names are cut at this length; a base branch name this long may be a longer one cut to it. */
export const MAX_BASE_REF_CHARS = 255
const MAX_NAME = 255

export function bad(what: string): never {
  throw new GithubError('bad_response', `GitHub sent something unexpected (${what})`)
}

export function obj(value: unknown, what: string): JsonObject {
  if (!isRecord(value)) bad(what)
  return value
}

export function arr(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) bad(what)
  return value
}

export function str(o: JsonObject, key: string, what: string): string {
  const v = o[key]
  if (typeof v !== 'string' || v === '') bad(`${what}.${key}`)
  return v
}

function bool(o: JsonObject, key: string, what: string): boolean {
  const v = o[key]
  if (typeof v !== 'boolean') bad(`${what}.${key}`)
  return v
}

function int(o: JsonObject, key: string, what: string): number {
  const v = wholeNumber(o[key])
  if (v === null) bad(`${what}.${key}`)
  return v
}

function timestamp(o: JsonObject, key: string, what: string): string {
  const v = str(o, key, what)
  if (Number.isNaN(Date.parse(v))) bad(`${what}.${key}`)
  return v
}

/** Lower-cases and validates `owner/name`; null when it is not a plausible GitHub repository. */
export function repoKey(owner: string, name: string): RepoKey | null {
  if (!OWNER.test(owner) || !NAME.test(name) || name === '.' || name === '..') return null
  return `${owner}/${name}`.toLowerCase()
}

export function splitRepoKey(key: RepoKey): { owner: string; name: string } {
  const slash = key.indexOf('/')
  return { owner: key.slice(0, slash), name: key.slice(slash + 1) }
}

/** Removes control characters and caps the length of text written by other people. */
export function cleanText(text: string, max: number): string {
  const plain = Array.from(text, (c) => {
    const code = c.charCodeAt(0)
    return code < 32 || code === 127 ? ' ' : c
  }).join('')
  return plain.slice(0, max)
}

const API_PULL = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/
const API_REPO = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/

export type PullRef = { repo: RepoKey; number: number }

/** `https://api.github.com/repos/o/r/pulls/12` as a reference; null for any other URL. */
export function parsePullUrl(url: string): PullRef | null {
  const m = API_PULL.exec(url)
  if (!m) return null
  const repo = repoKey(m[1] as string, m[2] as string)
  const number = Number(m[3])
  return repo !== null && Number.isSafeInteger(number) && number > 0 ? { repo, number } : null
}

/** The signed-in user's login, from `/user`. */
export function parseViewerLogin(json: unknown): string {
  return str(obj(json, 'user'), 'login', 'user')
}

/** The repository's default branch name, from `/repos/{owner}/{name}`. */
export function parseDefaultBranch(json: unknown): string {
  const branch = str(obj(json, 'repo'), 'default_branch', 'repo')
  const control = [...branch].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  if (branch.length > MAX_NAME || control) bad('repo.default_branch')
  return branch
}

export type RepositoryFacts = { id: string; fullName: string; htmlUrl: string; createdAt: string }

/** What `/repos/{owner}/{name}` says about the repository itself: its numeric id, its full name, its address and when it was made. */
export function parseRepositoryFacts(json: unknown): RepositoryFacts {
  const o = obj(json, 'repo')
  return {
    id: String(int(o, 'id', 'repo')),
    fullName: str(o, 'full_name', 'repo'),
    htmlUrl: str(o, 'html_url', 'repo'),
    createdAt: str(o, 'created_at', 'repo'),
  }
}

/** The ids of the teams the owner belongs to, from `/user/teams`. */
export function parseTeams(json: unknown): number[] {
  return arr(json, 'teams').map((t) => int(obj(t, 'team'), 'id', 'team'))
}

export type NotificationThread = {
  id: string
  reason: string
  /** Set only for a pull request thread whose URL is a well-formed pull request URL. */
  pull: PullRef | null
  updatedAt: string
}

/**
 * One malformed element is skipped and counted, not fatal: a single odd item must not stop every
 * later one. A response that is not a list at all is still refused.
 */
export function parseNotifications(json: unknown): {
  threads: NotificationThread[]
  malformed: number
} {
  const threads: NotificationThread[] = []
  let malformed = 0
  for (const item of arr(json, 'notifications')) {
    try {
      const o = obj(item, 'notification')
      const subject = obj(o['subject'], 'notification.subject')
      const type = str(subject, 'type', 'notification.subject')
      const url = subject['url']
      threads.push({
        id: str(o, 'id', 'notification'),
        reason: str(o, 'reason', 'notification'),
        pull: type === 'PullRequest' && typeof url === 'string' ? parsePullUrl(url) : null,
        updatedAt: timestamp(o, 'updated_at', 'notification'),
      })
    } catch (error) {
      if (!(error instanceof GithubError)) throw error
      malformed++
    }
  }
  return { threads, malformed }
}

export type SearchHit = PullRef & { updatedAt: string }

export type SearchPage = {
  hits: SearchHit[]
  /** Elements skipped because they were not shaped like a search hit. */
  malformed: number
  totalCount: number
  /** GitHub says the result may be missing items (the search timed out on its side). */
  incomplete: boolean
}

export function parseSearch(json: unknown): SearchPage {
  const o = obj(json, 'search')
  const hits: SearchHit[] = []
  let malformed = 0
  const totalCount = int(o, 'total_count', 'search')
  const incomplete = bool(o, 'incomplete_results', 'search')
  for (const item of arr(o['items'], 'search.items')) {
    try {
      const i = obj(item, 'search.item')
      if (i['pull_request'] === undefined) continue // an issue, not a pull request
      const m = API_REPO.exec(str(i, 'repository_url', 'search.item'))
      const repo = m ? repoKey(m[1] as string, m[2] as string) : null
      const number = int(i, 'number', 'search.item')
      if (repo === null || number === 0) bad('search.item.repository_url')
      hits.push({ repo, number, updatedAt: timestamp(i, 'updated_at', 'search.item') })
    } catch (error) {
      if (!(error instanceof GithubError)) throw error
      malformed++
    }
  }
  return {
    hits,
    malformed,
    totalCount,
    incomplete,
  }
}

/** Whether an account is a bot: GitHub types it `Bot`, or its login ends in `[bot]`, which no person's can. */
export function isBotAccount(login: string, type?: unknown): boolean {
  return type === 'Bot' || login.toLowerCase().endsWith('[bot]')
}

/**
 * The pull request is keyed on the repository GitHub says it belongs to now (`base.repo.full_name`),
 * not on the name it was asked for: after a rename or transfer the old name still redirects.
 * `exactBaseRef` refuses a base branch name that cleaning would change (a control character, or
 * longer than the cap) instead of returning the cleaned one.
 */
export function parsePull(json: unknown, options: { exactBaseRef?: boolean } = {}): PullFacts {
  const o = obj(json, 'pull')
  const state = str(o, 'state', 'pull')
  if (state !== 'open' && state !== 'closed') bad('pull.state')
  const user = obj(o['user'], 'pull.user')
  const login = str(user, 'login', 'pull.user')
  const head = obj(o['head'], 'pull.head')
  const base = obj(o['base'], 'pull.base')
  const baseRepo = obj(base['repo'], 'pull.base.repo')
  const fullName = str(baseRepo, 'full_name', 'pull.base.repo')
  const repoId = baseRepo['id']
  const slash = fullName.indexOf('/')
  const repo = slash < 0 ? null : repoKey(fullName.slice(0, slash), fullName.slice(slash + 1))
  if (repo === null) bad('pull.base.repo.full_name')
  const headSha = str(head, 'sha', 'pull.head')
  const baseSha = str(base, 'sha', 'pull.base')
  if (!SHA.test(headSha)) bad('pull.head.sha')
  if (!SHA.test(baseSha)) bad('pull.base.sha')
  const merged = o['merged']
  const rawBaseRef = str(base, 'ref', 'pull.base')
  const baseRef = cleanText(rawBaseRef, MAX_BASE_REF_CHARS)
  if (options.exactBaseRef === true && baseRef !== rawBaseRef) bad('pull.base.ref')
  return {
    repo,
    number: int(o, 'number', 'pull'),
    title: cleanText(str(o, 'title', 'pull'), MAX_TITLE),
    state,
    merged: merged === true,
    draft: bool(o, 'draft', 'pull'),
    author: {
      login,
      isBot: isBotAccount(login, user['type']),
    },
    labels: arr(o['labels'], 'pull.labels').map((l) =>
      str(obj(l, 'pull.label'), 'name', 'pull.label'),
    ),
    requestedUsers: arr(o['requested_reviewers'], 'pull.requested_reviewers').map((u) =>
      str(obj(u, 'pull.requested_reviewer'), 'login', 'pull.requested_reviewer'),
    ),
    requestedTeamIds: arr(o['requested_teams'], 'pull.requested_teams').map((t) =>
      int(obj(t, 'pull.requested_team'), 'id', 'pull.requested_team'),
    ),
    createdAt: timestamp(o, 'created_at', 'pull'),
    headSha,
    baseSha,
    baseRef,
    // Read without failing the whole pull request: a missing id only means nothing is pinned for it.
    repositoryId: wholeNumber(repoId, 1) === null ? null : String(repoId),
  }
}

/** The page number after this one, from a `Link` header; null when there is no next page. */
export function nextPage(link: string | undefined): number | null {
  if (link === undefined) return null
  for (const part of link.split(',')) {
    if (!/;\s*rel="next"/.test(part)) continue
    const m = /<[^>]*[?&]page=(\d+)[^>]*>/.exec(part)
    if (m) return Number(m[1])
  }
  return null
}
