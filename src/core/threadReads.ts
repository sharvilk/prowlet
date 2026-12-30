// The comments on lines of one pull request, read newest first, for finding which of PRowlet's own comments were
// answered (authorAnswers.ts). Unlike askReads.ts, which hands text to a model, this keeps next to nothing of what
// was written: the first line of a comment that starts a thread, and nothing at all of a reply.
//
//   GET /repos/{o}/{r}/pulls/{n}/comments?sort=created&direction=desc   at most ANSWER_PAGES pages of 100
//
// The reads are optional. Any failure, a rate limit and the caller's stop signal included, gives "not known" with
// the kind of failure, never an error.

import { forwardAbort } from './forwardAbort.js'
import { eachPage } from './github-api.js'
import { GithubError } from './github-errors.js'
import { arr, isBotAccount, splitRepoKey } from './github-parse.js'
import { isRecord, optionalRecord, wholeNumber } from './jsonShape.js'
import type { GithubHttp } from './watch-ports.js'
import type { FailureKind, RepoKey } from './watch-types.js'

const PAGE_SIZE = 100
/** The most pages read, so the most requests one review pays: the newest 500 comments. */
export const ANSWER_PAGES = 5
/** A first line is cut here. A title is at most 200 characters; escaping and the label around it fit well within. */
export const MAX_FIRST_LINE = 1000
const MAX_PATH = 1024
/** A user's login, or an app's (`name[bot]`). */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}(\[bot\])?$/

/** One comment on a line, cut down to what matching needs. */
export type ThreadComment = {
  id: number
  /** The comment that starts the thread this one answers; null for a comment that starts one. */
  replyTo: number | null
  /** The review the comment was sent with. */
  reviewId: number | null
  /** Null for a deleted account or anything that is not a login. */
  login: string | null
  isBot: boolean
  /** GitHub's `author_association`, as given. */
  association: string
  path: string | null
  /** The first line of a comment that starts a thread; always empty for a reply. */
  firstLine: string
  /** Milliseconds since 1970; null when GitHub gave no readable time. */
  at: number | null
}

export type ThreadRead =
  /** `complete` is false when older comments were left unread. */
  { known: true; complete: boolean; comments: ThreadComment[] } | { known: false; why: FailureKind }

/** The text up to the first line break, at most `MAX_FIRST_LINE` characters. */
function firstLineOf(body: unknown): string {
  if (typeof body !== 'string') return ''
  const [first = ''] = body.slice(0, MAX_FIRST_LINE).split('\n', 1)
  return first.trimEnd()
}

function parseComment(raw: unknown): ThreadComment | null {
  if (!isRecord(raw)) return null
  const id = wholeNumber(raw['id'], 1)
  if (id === null) return null
  const user = optionalRecord(raw, 'user')
  const login = user?.['login']
  const replyTo = wholeNumber(raw['in_reply_to_id'], 1)
  const at = typeof raw['created_at'] === 'string' ? Date.parse(raw['created_at']) : Number.NaN
  const association = raw['author_association']
  const path = raw['path']
  return {
    id,
    replyTo,
    reviewId: wholeNumber(raw['pull_request_review_id'], 1),
    login: typeof login === 'string' && LOGIN.test(login) ? login : null,
    isBot: isBotAccount(typeof login === 'string' ? login : '', user?.['type']),
    association: typeof association === 'string' ? association.slice(0, 40) : '',
    path: typeof path === 'string' && path.length <= MAX_PATH ? path : null,
    firstLine: replyTo === null ? firstLineOf(raw['body']) : '',
    at: Number.isNaN(at) ? null : at,
  }
}

/** The most one read of the threads may take; after it the review is posted as if nothing had been answered. */
export const THREAD_READ_LIMIT_MS = 15_000

/**
 * `readReviewThreads` under that time limit and the review's own stop signal. The limit's timer and the listener on
 * the stop signal are given back when the read ends.
 */
export async function timedThreadRead(
  http: GithubHttp,
  repo: string,
  number: number,
  limit: {
    /** The `deadlines` port's sleep: it resolves at once when its signal aborts, which ends its timer. */
    sleep: (ms: number, signal: AbortSignal) => Promise<void>
    stop: AbortSignal
  },
): Promise<ThreadRead> {
  const request = new AbortController()
  const release = forwardAbort(limit.stop, request)
  try {
    const over = limit.sleep(THREAD_READ_LIMIT_MS, request.signal).then((): ThreadRead => {
      request.abort()
      return { known: false, why: 'network' }
    })
    const read = readReviewThreads(http, repo, number, request.signal)
    // a read that loses the race and fails later must not become an unhandled rejection
    read.catch(() => undefined)
    return await Promise.race([read, over])
  } finally {
    request.abort()
    release()
  }
}

/**
 * Reads the pull request's line comments, newest first. `signal` is the time limit of the whole read: once it
 * aborts nothing more is sent, and the answer is "not known".
 */
export async function readReviewThreads(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  signal: AbortSignal,
): Promise<ThreadRead> {
  const { owner, name } = splitRepoKey(repo)
  const limited: GithubHttp = {
    async get(path, options) {
      if (signal.aborted) throw new GithubError('network', 'the time for this read is over')
      return http.get(path, { ...options, signal })
    },
  }
  const comments: ThreadComment[] = []
  try {
    const end = await eachPage(
      limited,
      (page) =>
        `/repos/${owner}/${name}/pulls/${number}/comments?sort=created&direction=desc&per_page=${PAGE_SIZE}&page=${page}`,
      (body) => {
        for (const raw of arr(body, 'comments').slice(0, PAGE_SIZE)) {
          const comment = parseComment(raw)
          if (comment !== null) comments.push(comment)
        }
      },
      ANSWER_PAGES,
    )
    return { known: true, complete: end === 'last', comments }
  } catch (error) {
    if (error instanceof GithubError) return { known: false, why: error.kind }
    throw error
  }
}
