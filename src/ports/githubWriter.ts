// The one place PRowlet writes to GitHub: review calls over the owner's token. A review is
// created pending (no `event`), so it is a draft until they submit it, or, through `createCommentReview`,
// `createApprovalReview` or `createChangesReview`, created and submitted in the one request with the event fixed
// by the call (a Comment, an approval, a request for changes), or an existing pending review is submitted through
// `submitPendingReview` with the event fixed to COMMENT. No call takes an event from its caller. Each operation returns a
// result and never throws (an unexpected error becomes the `internal` failure); every failure is
// one fixed sentence and a kind, so nothing GitHub sends back (its message text, its errors, a
// response body) ends up in a sentence. The token is fetched for each request, sent only as a header, and never logged or returned.
// Writes are allowed in this file only, and only on the routes below.

import { repoKey, splitRepoKey } from '../core/github-parse.js'
import { REFUSED_AFTER_STOP } from '../core/stopGate.js'
import { MAX_COMMENTS } from '../core/review-writer-types.js'
import type {
  CreatePendingReview,
  DeletePendingReview,
  DismissReview,
  ReviewComment,
  ReviewWriter,
  SubmitPendingReview,
  WriteFailure,
  WriteFailureKind,
  WriteResult,
} from '../core/review-writer-types.js'
import type { TokenSource } from '../core/watch-ports.js'
import { GITHUB_API } from './github-http.js'
import type { FetchLike } from './github-http.js'

const API_VERSION = '2022-11-28'
const REQUEST_TIMEOUT_MS = 30_000
/** The most of a reply that is read; the rest is never read. */
const MAX_BODY_BYTES = 1024 * 1024
/** How long to wait when GitHub limits requests without saying for how long. */
const DEFAULT_RETRY_MS = 60_000
/** 4xx answers that are about the connection or a lock, not the review: the write may have been made (408, 409, 423, 425, 499). */
const MAY_HAVE_LANDED: ReadonlySet<number> = new Set([408, 409, 423, 425, 499])
/** The longest wait handed back; a longer Retry-After or rate-limit reset is cut to this. */
const MAX_RETRY_MS = 60 * 60 * 1000
/** Well above any file GitHub reviews; a line beyond it cannot be real. */
const MAX_LINE = 10_000_000
/** GitHub's limit on the text of a review or a comment. */
const MAX_TEXT_CHARS = 65_536
const MAX_PATH_CHARS = 4096

type Ids = { repo: string; number: number; reviewId: number }

/** The four routes. The read-only check matches each of these lines exactly. */
const ROUTES = {
  create: { method: 'POST', path: (i: Ids) => `/repos/${i.repo}/pulls/${i.number}/reviews` },
  dismiss: {
    method: 'PUT',
    path: (i: Ids) => `/repos/${i.repo}/pulls/${i.number}/reviews/${i.reviewId}/dismissals`,
  },
  remove: {
    method: 'DELETE',
    path: (i: Ids) => `/repos/${i.repo}/pulls/${i.number}/reviews/${i.reviewId}`,
  },
  submit: {
    method: 'POST',
    path: (i: Ids) => `/repos/${i.repo}/pulls/${i.number}/reviews/${i.reviewId}/events`,
  },
} as const

const SENTENCES: Record<WriteFailureKind, string> = {
  bad_request: 'the review request was not sent',
  token_unavailable: 'the GitHub token could not be had; run `gh auth login`',
  auth: 'GitHub did not accept the token (401); run `gh auth login`',
  forbidden: 'GitHub refused the request (403): the token may not review in this repository',
  rate_limited: 'GitHub is limiting requests; try again later',
  not_found: 'GitHub could not find the pull request or the review (404)',
  pending_review_exists: 'a pending review by this account already exists on the pull request',
  line_not_in_diff: 'a comment is on a line that is not part of the pull request diff',
  commit_not_in_pull_request: 'the commit is not part of the pull request',
  rejected: 'GitHub rejected the request',
  server: 'GitHub had a problem; try again later',
  network: 'could not reach GitHub; will try again',
  bad_response: 'GitHub sent a reply that was not what was expected',
  refused_after_stop: REFUSED_AFTER_STOP.message,
  internal: 'the review writer hit an unexpected error; check the pull request for a review',
}

const status3xx = (status: number): boolean => status >= 300 && status < 400

function fail(
  kind: WriteFailureKind,
  extra: Partial<WriteFailure> = {},
  detail = '',
): WriteFailure {
  const message =
    kind === 'bad_request' && detail !== ''
      ? `${SENTENCES[kind]}: ${detail}`
      : kind === 'rejected' && extra.status !== undefined
        ? `${SENTENCES[kind]} (${extra.status})`
        : SENTENCES[kind]
  return { ok: false, kind, message, ...extra }
}

const refuse = (detail: string): WriteFailure => fail('bad_request', {}, detail)

const isId = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0
const COMMIT = /^[0-9a-f]{40}$/i

/**
 * Each event a create call may send, paired with the state GitHub must answer and whether the text may be empty. The
 * pair is one value, so a call cannot send one event and expect another's state, and a call can only pass a value
 * from this table: the type of `createReview`'s second argument is the table's own.
 */
const FIXED = {
  comment: { event: 'COMMENT', state: 'COMMENTED', textRequired: false },
  approval: { event: 'APPROVE', state: 'APPROVED', textRequired: false },
  changes: { event: 'REQUEST_CHANGES', state: 'CHANGES_REQUESTED', textRequired: true },
} as const
type FixedEvent = (typeof FIXED)[keyof typeof FIXED]

/** The `owner/name` of a repository that passes the repository-name rules, else null. */
function checkedRepo(repo: unknown): string | null {
  if (typeof repo !== 'string') return null
  const parts = repo.split('/')
  if (parts.length !== 2) return null
  const key = repoKey(parts[0] ?? '', parts[1] ?? '')
  if (key === null) return null
  const { owner, name } = splitRepoKey(key)
  return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
}

function checkedIds(input: {
  repo: unknown
  number: unknown
  reviewId?: unknown
}): Ids | WriteFailure {
  const repo = checkedRepo(input.repo)
  if (repo === null) return refuse('the repository is not written owner/name')
  if (!isId(input.number)) return refuse('the pull request number is not a positive whole number')
  if (input.reviewId !== undefined && !isId(input.reviewId))
    return refuse('the review id is not a positive whole number')
  return { repo, number: input.number as number, reviewId: (input.reviewId as number) ?? 0 }
}

const isFailure = (x: Ids | WriteFailure): x is WriteFailure => 'ok' in x

/** Nothing a reader can see: white space and the invisible format characters (zero-width space, joiners, BOM). */
const NOTHING_VISIBLE = /^[\p{White_Space}\p{Cf}]*$/u

/**
 * A text within the length limit that, unless `allowEmpty`, is not blank. Blank means white space only, except for a
 * text that must show something (`visible`: the request for changes' own text), where invisible format characters
 * count as nothing too. The other calls keep the plain white-space test.
 */
const text = (s: unknown, allowEmpty: boolean, visible = false): s is string =>
  typeof s === 'string' &&
  s.length <= MAX_TEXT_CHARS &&
  (allowEmpty || !(visible ? NOTHING_VISIBLE.test(s) : s.trim() === ''))

const isLine = (n: unknown): n is number => isId(n) && n <= MAX_LINE

function commentJson(comment: unknown): Record<string, unknown> | string {
  if (typeof comment !== 'object' || comment === null) return 'a comment is not an object'
  const c = comment as Partial<ReviewComment>
  const side = (s: unknown): boolean => s === 'LEFT' || s === 'RIGHT'
  if (
    typeof c.path !== 'string' ||
    c.path === '' ||
    c.path.length > MAX_PATH_CHARS ||
    c.path.includes('\0')
  )
    return 'a comment has no usable file path'
  if (!isLine(c.line)) return 'a comment line is not a whole number from 1 to 10000000'
  if (!side(c.side)) return 'a comment side is not LEFT or RIGHT'
  if (!text(c.body, false)) return 'a comment is empty or too long'
  const out: Record<string, unknown> = { path: c.path, line: c.line, side: c.side, body: c.body }
  if (c.startLine !== undefined) {
    if (!isLine(c.startLine) || c.startLine >= c.line)
      return 'a comment start line is not a whole number from 1 to 10000000 below its line'
    out.start_line = c.startLine
    out.start_side = c.startSide ?? c.side
    if (!side(out.start_side)) return 'a comment start side is not LEFT or RIGHT'
  } else if (c.startSide !== undefined) return 'a comment gives a start side without a start line'
  return out
}

/** Reads GitHub's own wording only to classify a 422 on create; none of it is kept. */
function classify422(body: unknown): WriteFailureKind {
  const parts: string[] = []
  if (typeof body === 'object' && body !== null) {
    const o = body as { message?: unknown; errors?: unknown }
    if (typeof o.message === 'string') parts.push(o.message)
    if (Array.isArray(o.errors))
      for (const e of o.errors) {
        if (typeof e === 'string') parts.push(e)
        else if (typeof e === 'object' && e !== null) {
          const m = (e as { message?: unknown }).message
          if (typeof m === 'string') parts.push(m)
        }
      }
  }
  const said = parts.join(' | ').toLowerCase()
  if (/pending review/.test(said)) return 'pending_review_exists'
  if (
    /(line|start_line|position)[^|]*(part of the diff|same hunk|could not be resolved)/.test(said)
  )
    return 'line_not_in_diff'
  if (/commit[_ ]?(id|oid|sha)?[^|]*(not part|not found|could not be resolved|invalid)/.test(said))
    return 'commit_not_in_pull_request'
  return 'rejected'
}

/** How long GitHub asked to wait: Retry-After (seconds or a date), else the rate-limit reset, else undefined. */
function retryAfterMs(headers: Headers): number | undefined {
  const after = headers.get('retry-after')?.trim() ?? ''
  if (/^\d+$/.test(after)) return Math.min(MAX_RETRY_MS, Number(after) * 1000)
  if (after !== '' && Number.isFinite(Date.parse(after)))
    return Math.min(MAX_RETRY_MS, Math.max(0, Date.parse(after) - Date.now()))
  const reset = headers.get('x-ratelimit-reset')?.trim() ?? ''
  if (/^\d+$/.test(reset))
    return Math.min(MAX_RETRY_MS, Math.max(0, Number(reset) * 1000 - Date.now()))
  return undefined
}

/** The reply's text, or null when it is longer than the cap; reading stops at the cap. */
async function readCapped(res: Response): Promise<string | null> {
  const length = Number(res.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    await res.body?.cancel()
    return null
  }
  if (res.body === null) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function githubWriter(options: {
  tokens: TokenSource
  fetchImpl?: FetchLike
  timeoutMs?: number
}): ReviewWriter {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS

  type Sent = { ok: true; body: unknown } | WriteFailure

  async function send(
    route: { method: string; path: (i: Ids) => string },
    ids: Ids,
    json: unknown,
  ): Promise<Sent> {
    let token: string
    try {
      token = await options.tokens.get()
    } catch {
      return fail('token_unavailable')
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': API_VERSION,
      'user-agent': 'prowlet',
    }
    const init: RequestInit = {
      method: route.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    }
    if (json !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(json)
    }

    let res: Response
    let raw: string | null
    try {
      res = await fetchImpl(`${GITHUB_API}${route.path(ids)}`, init)
      raw = status3xx(res.status) ? '' : await readCapped(res)
    } catch {
      return fail('network')
    }
    const status = res.status
    if (status === 401) {
      options.tokens.invalidate()
      return fail('auth', { status })
    }
    if (status3xx(status)) return fail('bad_response', { status })
    if (raw === null) return fail('bad_response', { status })
    let body: unknown
    try {
      body = raw === '' ? null : JSON.parse(raw)
    } catch {
      body = undefined
    }
    if (status >= 200 && status < 300) return { ok: true, body }

    const wait = retryAfterMs(res.headers) ?? DEFAULT_RETRY_MS
    const limited =
      status === 429 ||
      (status === 403 &&
        (res.headers.get('retry-after') !== null ||
          res.headers.get('x-ratelimit-remaining') === '0'))
    if (limited) return fail('rate_limited', { status, retryAfterMs: wait })
    if (status === 403) return fail('forbidden', { status })
    if (status === 404) return fail('not_found', { status })
    if (status === 422)
      return fail(route === ROUTES.create ? classify422(body) : 'rejected', { status })
    // a timeout, a conflict, a lock or an answer nobody can place does not say the write did not happen
    if (status >= 500 || MAY_HAVE_LANDED.has(status)) return fail('server', { status })
    return fail('rejected', { status })
  }

  /** The id and state GitHub gives for a review, else null. */
  function reviewOf(body: unknown): { id: number; state: string; commitId: string } | null {
    if (typeof body !== 'object' || body === null) return null
    const o = body as { id?: unknown; state?: unknown; commit_id?: unknown }
    return isId(o.id) && typeof o.state === 'string'
      ? { id: o.id, state: o.state, commitId: typeof o.commit_id === 'string' ? o.commit_id : '' }
      : null
  }

  /** Turns anything unexpected that an operation throws into one fixed failure. */
  async function guarded<T>(run: () => Promise<WriteResult<T>>): Promise<WriteResult<T>> {
    try {
      return await run()
    } catch {
      return fail('internal')
    }
  }

  const notAnObject = (input: unknown): boolean => typeof input !== 'object' || input === null

  /**
   * One create request. No `event` leaves the review pending (a draft); a fixed event submits it in the same
   * request, so nothing is left pending. The reply must say the state that event produces and the commit that
   * was sent. The event and its state are written by the calls below, never taken from the input.
   */
  function createReview(
    input: CreatePendingReview,
    fixed: FixedEvent | null,
  ): Promise<WriteResult<{ reviewId: number }>> {
    return guarded(async () => {
      if (notAnObject(input)) return refuse('the request is not an object')
      const ids = checkedIds(input)
      if (isFailure(ids)) return ids
      if (typeof input.commitId !== 'string' || !COMMIT.test(input.commitId))
        return refuse('the commit id is not 40 hex digits')
      if (
        fixed?.textRequired === true &&
        typeof input.body === 'string' &&
        !text(input.body, false, true)
      )
        return refuse('the review text is empty')
      if (!text(input.body, true)) return refuse('the review text is too long')
      if (!Array.isArray(input.comments)) return refuse('the comments are not a list')
      if (input.comments.length > MAX_COMMENTS) return refuse('there are more than 100 comments')
      const comments: Record<string, unknown>[] = []
      for (const c of input.comments as unknown[]) {
        const made = commentJson(c)
        if (typeof made === 'string') return refuse(made)
        comments.push(made)
      }
      const commitId = input.commitId.toLowerCase()
      const sent = await send(ROUTES.create, ids, {
        commit_id: commitId,
        body: input.body,
        comments,
        ...(fixed === null ? {} : { event: fixed.event }),
      })
      if (!sent.ok) return sent
      const review = reviewOf(sent.body)
      if (review === null) return fail('bad_response')
      const state = fixed === null ? 'PENDING' : fixed.state
      if (review.state !== state || review.commitId.toLowerCase() !== commitId)
        return fail('bad_response', { reviewId: review.id })
      return { ok: true, reviewId: review.id }
    })
  }

  return {
    createPendingReview: (input) => createReview(input, null),

    createCommentReview: (input) => createReview(input, FIXED.comment),

    createApprovalReview: (input) => createReview(input, FIXED.approval),

    createChangesReview: (input) => createReview(input, FIXED.changes),

    dismissReview: (input: DismissReview) =>
      guarded(async () => {
        if (notAnObject(input)) return refuse('the request is not an object')
        const ids = checkedIds(input)
        if (isFailure(ids)) return ids
        if (!text(input.message, false)) return refuse('the dismissal message is empty or too long')
        const sent = await send(ROUTES.dismiss, ids, { message: input.message })
        if (!sent.ok) return sent
        const review = reviewOf(sent.body)
        if (review === null) return fail('bad_response')
        return { ok: true, reviewId: review.id, state: review.state }
      }),

    submitPendingReview: (input: SubmitPendingReview) =>
      guarded(async () => {
        if (notAnObject(input)) return refuse('the request is not an object')
        const ids = checkedIds(input)
        if (isFailure(ids)) return ids
        if (ids.reviewId === 0) return refuse('the review id is not a positive whole number')
        if (typeof input.commitId !== 'string' || !COMMIT.test(input.commitId))
          return refuse('the commit id is not 40 hex digits')
        const sent = await send(ROUTES.submit, ids, { event: 'COMMENT' })
        if (!sent.ok) return sent
        const review = reviewOf(sent.body)
        if (review === null) return fail('bad_response')
        if (
          review.id !== ids.reviewId ||
          review.state !== 'COMMENTED' ||
          review.commitId.toLowerCase() !== input.commitId.toLowerCase()
        )
          return fail('bad_response', { reviewId: review.id })
        return { ok: true, reviewId: review.id }
      }),

    deletePendingReview: (input: DeletePendingReview) =>
      guarded<Record<never, never>>(async () => {
        if (notAnObject(input)) return refuse('the request is not an object')
        const ids = checkedIds(input)
        if (isFailure(ids)) return ids
        const sent = await send(ROUTES.remove, ids, undefined)
        return sent.ok ? { ok: true } : sent
      }),
  }
}
