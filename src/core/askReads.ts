// The two reads a question about a pull request needs that nothing else makes: its conversation
// comments and its line comments. Both are GETs through the port handed in, which the caller wraps in the
// request reserve's guard; a read that fails throws the typed `GithubError`, and the caller decides how
// soft the failure is.
//
//   GET /repos/{o}/{r}/issues/{n}/comments   the pull request's conversation, oldest first
//   GET /repos/{o}/{r}/pulls/{n}/comments    comments on lines of the diff, oldest first
//
// Each list is read a page of 100 at a time, at most five pages. A list that is still going at the fifth
// page (or whose `next` link cannot be followed) is returned as `complete: false`, so the answer can say
// it read only part of it. An entry that is not an object, or has no id, is skipped.

import { eachPage } from './github-api.js'
import { USER_LOGIN, arr, splitRepoKey } from './github-parse.js'
import { isRecord, optionalRecord, wholeNumber } from './jsonShape.js'
import type { GithubHttp } from './watch-ports.js'
import type { RepoKey } from './watch-types.js'

const PAGE_SIZE = 100
/** The most pages read of one comment list; the same bound as the reviews read. */
export const COMMENT_PAGES = 5
const GITHUB_PAGE_URL = /^https:\/\/github\.com\/[^\s]*$/

/** One comment of the pull request, as GitHub gave it (the text is not cleaned here). */
export type CommentEntry = {
  kind: 'comment' | 'line_comment'
  /** GitHub's own id for the comment. */
  githubId: number
  /** The author's login when it is a plain one; null otherwise. */
  login: string | null
  body: string
  /** Milliseconds since 1970; null when GitHub gave no readable time. */
  at: number | null
  /** The address of the comment on github.com. */
  url: string
  /** A line comment's file and line (the line is null when the comment is on an outdated diff). */
  path: string | null
  line: number | null
}

export type CommentList = {
  entries: CommentEntry[]
  /** False when the list went past the page bound or a `next` link could not be followed. */
  complete: boolean
}

function parseEntry(
  raw: unknown,
  kind: CommentEntry['kind'],
  repo: RepoKey,
  number: number,
): CommentEntry | null {
  if (!isRecord(raw)) return null
  const githubId = wholeNumber(raw['id'], 1)
  if (githubId === null) return null
  const login = optionalRecord(raw, 'user')?.['login']
  const time = typeof raw['created_at'] === 'string' ? Date.parse(raw['created_at']) : Number.NaN
  const given = raw['html_url']
  const built =
    kind === 'comment'
      ? `https://github.com/${repo}/pull/${number}#issuecomment-${githubId}`
      : `https://github.com/${repo}/pull/${number}#discussion_r${githubId}`
  const line = wholeNumber(raw['line'], 1)
  return {
    kind,
    githubId,
    login: typeof login === 'string' && USER_LOGIN.test(login) ? login : null,
    body: typeof raw['body'] === 'string' ? raw['body'] : '',
    at: Number.isNaN(time) ? null : time,
    // A link out of a response is shown, never followed; only one on github.com is kept.
    url: typeof given === 'string' && GITHUB_PAGE_URL.test(given) ? given : built,
    path: kind === 'line_comment' && typeof raw['path'] === 'string' ? raw['path'] : null,
    line: kind === 'line_comment' ? line : null,
  }
}

async function readComments(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  segment: 'issues' | 'pulls',
  kind: CommentEntry['kind'],
): Promise<CommentList> {
  const { owner, name } = splitRepoKey(repo)
  const entries: CommentEntry[] = []
  const end = await eachPage(
    http,
    (page) =>
      `/repos/${owner}/${name}/${segment}/${number}/comments?per_page=${PAGE_SIZE}&page=${page}`,
    (body) => {
      for (const raw of arr(body, 'comments')) {
        const entry = parseEntry(raw, kind, repo, number)
        if (entry !== null) entries.push(entry)
      }
    },
    COMMENT_PAGES,
  )
  return { entries, complete: end === 'last' }
}

/** The pull request's conversation comments (the ones under the description, not on lines). */
export const readConversationComments = (
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<CommentList> => readComments(http, repo, number, 'issues', 'comment')

/** The comments left on lines of the pull request's diff. */
export const readLineComments = (
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<CommentList> => readComments(http, repo, number, 'pulls', 'line_comment')
