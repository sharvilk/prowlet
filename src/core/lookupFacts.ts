// What `ci_log` and `pr_comments` answer from: the pull request's comments and the checks of the commit under
// review, read from GitHub by PRowlet before the first pass and written to `facts.json` in the run's own folder.
// The tool server reads that file and nothing else from the network. Every read is a GET through the port handed
// in; one that fails leaves its part marked unread, and never fails the review. Every text is cleaned here.
//
//   issues/{n}/comments, pulls/{n}/comments, pulls/{n}/reviews ─► comments (the newest MAX_COMMENTS)
//   commits/{sha}/check-runs, commits/{sha}/status ─► checks (the newest of each name)
//   failed checks only: check-runs/{id}/annotations, and for GitHub Actions actions/jobs/{id}/logs
//
// These reads are optional. Every one carries the review's stop signal, and after the first that is rate
// limited, or refused by the request reserve, no other is sent: what was not read says so.

import { COMMENT_PAGES, readConversationComments, readLineComments } from './askReads.js'
import type { CommentEntry } from './askReads.js'
import { eachPage, rateLimitWait, readGithub } from './github-api.js'
import { GithubError } from './github-errors.js'
import { USER_LOGIN, arr, splitRepoKey } from './github-parse.js'
import { isRecord, optionalRecord, wholeNumber } from './jsonShape.js'
import { cleanLine, cleanOutside, cleanTail, plainText } from './lookupText.js'
import { latestByName, parseCheckRunsPage, parseStatusesPage } from './prStateChecks.js'
import type { CheckEntry, Outcome } from './prStateChecks.js'
import type { GithubHttp } from './watch-ports.js'
import type { RepoKey } from './watch-types.js'

export const MAX_COMMENTS = 200
export const COMMENT_CHARS = 4000
export const MAX_CHECKS = 100
export const SUMMARY_CHARS = 3000
export const MAX_ANNOTATED = 10
export const MAX_ANNOTATIONS = 20
export const MAX_LOGS = 5
/** The bytes of a failed job's log that are downloaded and kept, from its end. */
export const LOG_TAIL_BYTES = 40_000
export const LOG_CHARS = 16_000
const CHECK_PAGES = 3

export type FactComment = {
  /** The login, or `someone`. */
  who: string
  /** True when the pull request's author wrote it. */
  author: boolean
  /** Milliseconds since 1970; null when GitHub gave none. */
  at: number | null
  path: string | null
  line: number | null
  text: string
}

export type FactCheck = {
  name: string
  result: Outcome
  summary: string
  annotations: string[]
  /** The end of a failed GitHub Actions job's log; null when there is none or it was not read. */
  log: string | null
  /** A log or an annotation list that was asked for could not be read. */
  unread: boolean
}

/** A part that could not be read is `ok: false`; `complete` is false when only some of it was read. */
export type Part<T> = { ok: true; complete: boolean; entries: T[] } | { ok: false }

export type LookupFacts = {
  /** The commit under review: the only history the git tools show. */
  commit: string
  /** The commit the pull request goes into. What `commit` reaches and this does not is the pull request's own. */
  base: string
  comments: Part<FactComment>
  checks: Part<FactCheck>
}

/** The file in the run folder the tool server reads. */
export const FACTS_FILE = 'facts.json'
/** What it holds: the facts, and where the clone's objects are. */
export type StoredFacts = LookupFacts & { objectsDir: string }

export type LookupTarget = {
  repo: RepoKey
  number: number
  commit: string
  base: string
  /** The pull request's author. */
  author: string
  /** The login PRowlet reviews under; null when it is not known, and then no review counts as PRowlet's. */
  reviewer: string | null
}

/**
 * A review PRowlet wrote carries its hidden marker and stands under its owner's login: the marker alone is text anyone
 * can copy into a review to hide it. Its own words are never given back to it, the comments on lines included.
 */
const OWN_REVIEW = /<!--\s*prowlet/i

type Said = Pick<CommentEntry, 'login' | 'body' | 'at' | 'path' | 'line'>

/** The text of every submitted review: a point is often made only there. A pending one is not said yet. */
async function reviewBodies(
  http: GithubHttp,
  target: LookupTarget,
): Promise<{ entries: Said[]; own: ReadonlySet<number>; complete: boolean }> {
  const { owner, name } = splitRepoKey(target.repo)
  const entries: Said[] = []
  const own = new Set<number>()
  const reviewer = target.reviewer?.toLowerCase()
  const end = await eachPage(
    http,
    (page) => `/repos/${owner}/${name}/pulls/${target.number}/reviews?per_page=100&page=${page}`,
    (body) => {
      for (const raw of arr(body, 'reviews')) {
        if (!isRecord(raw) || raw['state'] === 'PENDING') continue
        const said = text(raw['body'])
        const login = optionalRecord(raw, 'user')?.['login']
        if (OWN_REVIEW.test(said) && text(login).toLowerCase() === reviewer) {
          const id = wholeNumber(raw['id'], 1)
          if (id !== null) own.add(id)
          continue
        }
        const at = Date.parse(text(raw['submitted_at']))
        entries.push({
          login: typeof login === 'string' && USER_LOGIN.test(login) ? login : null,
          body: said,
          at: Number.isNaN(at) ? null : at,
          path: null,
          line: null,
        })
      }
    },
    COMMENT_PAGES,
  )
  return { entries, own, complete: end === 'last' }
}

async function comments(http: GithubHttp, target: LookupTarget): Promise<Part<FactComment>> {
  const read = <T>(what: Promise<T>): Promise<T | null> => what.catch(() => null)
  const talk = await read(readConversationComments(http, target.repo, target.number))
  const lines = await read(readLineComments(http, target.repo, target.number))
  const reviews = await read(reviewBodies(http, target))
  if (talk === null && lines === null && reviews === null) return { ok: false }
  const reviewer = target.reviewer?.toLowerCase()
  // Without the reviews, which of the reviewer's line comments PRowlet wrote cannot be told: none of them is shown.
  const own = (entry: CommentEntry): boolean =>
    entry.login?.toLowerCase() === reviewer &&
    (reviews === null || (entry.reviewId !== null && reviews.own.has(entry.reviewId)))
  const all: Said[] = [
    ...(talk?.entries ?? []),
    ...(lines?.entries ?? []).filter((entry) => !own(entry)),
    ...(reviews?.entries ?? []),
  ]
    .filter((entry) => entry.body.trim() !== '')
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  const kept = all.slice(-MAX_COMMENTS)
  const whole = [talk, lines, reviews].every((part) => part?.complete === true)
  return {
    ok: true,
    complete: whole && kept.length === all.length,
    entries: kept.map((entry) => ({
      who: entry.login ?? 'someone',
      author: entry.login?.toLowerCase() === target.author.toLowerCase(),
      at: entry.at,
      path: entry.path,
      line: entry.line,
      text: cleanOutside(entry.body, COMMENT_CHARS),
    })),
  }
}

/** What GitHub says beside a check's name and result, kept under the same identity the latest-run rule keeps. */
type Detail = { entry: CheckEntry; summary: string; jobId: number | null; annotated: boolean }

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The Actions job a check run is: the number its page's address ends with, else the run's own id. */
function jobOf(raw: Record<string, unknown>): number | null {
  if (optionalRecord(raw, 'app')?.['slug'] !== 'github-actions') return null
  const named = /\/actions\/runs\/\d+\/job\/(\d+)/.exec(text(raw['details_url']))
  return named === null ? wholeNumber(raw['id'], 1) : wholeNumber(Number(named[1]), 1)
}

async function listChecks(
  http: GithubHttp,
  target: LookupTarget,
): Promise<{ details: Detail[]; complete: boolean; read: boolean }> {
  const { owner, name } = splitRepoKey(target.repo)
  const base = `/repos/${owner}/${name}/commits/${target.commit}`
  const found: Detail[] = []
  let complete = false
  let read = false
  try {
    const end = await eachPage(
      http,
      (page) => `${base}/check-runs?per_page=100&page=${page}`,
      (body) => {
        const entries = parseCheckRunsPage(body).entries
        const raw = arr((body as Record<string, unknown>)['check_runs'], 'check_runs')
        entries.forEach((entry, index) => {
          const one = raw[index]
          if (!isRecord(one)) return
          const output = optionalRecord(one, 'output')
          const count = output === null ? null : wholeNumber(output['annotations_count'])
          found.push({
            entry,
            summary: [text(output?.['title']), text(output?.['summary'])]
              .filter((part) => part !== '')
              .join('\n'),
            jobId: jobOf(one),
            annotated: (count ?? 0) > 0,
          })
        })
      },
      CHECK_PAGES,
    )
    complete = end === 'last'
    read = true
  } catch {
    // the commit statuses are still read
  }
  try {
    const res = await readGithub(http, `${base}/status?per_page=100`)
    const entries = parseStatusesPage(res.body).entries
    const raw = arr((res.body as Record<string, unknown>)['statuses'], 'statuses')
    entries.forEach((entry, index) => {
      const one = raw[index]
      if (isRecord(one)) {
        found.push({ entry, summary: text(one['description']), jobId: null, annotated: false })
      }
    })
    read = true
  } catch {
    complete = false
  }
  return { details: found, complete, read }
}

async function annotations(
  http: GithubHttp,
  target: LookupTarget,
  checkRunId: number,
): Promise<string[]> {
  const { owner, name } = splitRepoKey(target.repo)
  const res = await readGithub(
    http,
    `/repos/${owner}/${name}/check-runs/${checkRunId}/annotations?per_page=${MAX_ANNOTATIONS}`,
  )
  return arr(res.body, 'annotations')
    .filter(isRecord)
    .map((one) => {
      const line = wholeNumber(one['start_line'], 1)
      const place = `${text(one['path'])}${line === null ? '' : `:${line}`}`
      return cleanLine(`${place} ${text(one['annotation_level'])}: ${text(one['message'])}`, 600)
    })
}

/**
 * The end of a job's log. The port follows GitHub's redirect to where the log is stored without the token. The
 * first line is dropped when the log was cut, since it may start in the middle of anything; a cut log that is
 * all one line cannot be shown safely. All that was read is redacted before it is cut to size.
 */
async function jobLog(http: GithubHttp, target: LookupTarget, jobId: number): Promise<string> {
  const { owner, name } = splitRepoKey(target.repo)
  const res = await readGithub(http, `/repos/${owner}/${name}/actions/jobs/${jobId}/logs`, {
    logTail: LOG_TAIL_BYTES,
  })
  if (typeof res.body !== 'string') throw new Error('the log was not text')
  let tail = plainText(res.body).replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, '')
  if (Buffer.byteLength(res.body) >= LOG_TAIL_BYTES - 3) {
    const first = tail.indexOf('\n')
    if (first < 0) throw new Error('the end of the log is one cut line')
    tail = tail.slice(first + 1)
  }
  return cleanTail(tail, LOG_CHARS)
}

async function checks(http: GithubHttp, target: LookupTarget): Promise<Part<FactCheck>> {
  const listed = await listChecks(http, target)
  if (!listed.read) return { ok: false }
  const latest = new Set(latestByName(listed.details.map((detail) => detail.entry)))
  // Failures first, so the limit never drops one for a passing check.
  const kept = listed.details
    .filter((detail) => latest.has(detail.entry) && detail.entry.name !== null)
    .sort((a, b) => Number(b.entry.outcome === 'fail') - Number(a.entry.outcome === 'fail'))
  let annotated = 0
  let logs = 0
  const entries: FactCheck[] = []
  for (const detail of kept.slice(0, MAX_CHECKS)) {
    const check: FactCheck = {
      name: cleanLine(detail.entry.name ?? '', 200),
      result: detail.entry.outcome,
      summary: cleanOutside(detail.summary, SUMMARY_CHARS),
      annotations: [],
      log: null,
      unread: false,
    }
    const failed = detail.entry.outcome === 'fail'
    if (failed && detail.annotated && annotated < MAX_ANNOTATED) {
      annotated++
      try {
        check.annotations = await annotations(http, target, detail.entry.id)
      } catch {
        check.unread = true
      }
    }
    if (failed && detail.jobId !== null && logs < MAX_LOGS) {
      logs++
      try {
        check.log = await jobLog(http, target, detail.jobId)
      } catch {
        check.unread = true
      }
    }
    entries.push(check)
  }
  return { ok: true, complete: listed.complete && kept.length <= MAX_CHECKS, entries }
}

/**
 * The port these reads go through: the stop signal on each, and nothing more sent once one answer says this
 * token is rate limited, whether GitHub said it or the request reserve did. The port handed in is the one the
 * rest of PRowlet reads through, so it records what GitHub said as for any other read.
 */
function optionalReads(http: GithubHttp, signal: AbortSignal | undefined): GithubHttp {
  let limited = false
  return {
    async get(path, options) {
      if (limited || signal?.aborted === true) {
        throw new GithubError('rate_limited', 'this read was not sent')
      }
      try {
        const res = await http.get(path, {
          ...options,
          ...(signal === undefined ? {} : { signal }),
        })
        if ((res.status === 403 || res.status === 429) && rateLimitWait(res) !== null) {
          limited = true
        }
        return res
      } catch (error) {
        if (error instanceof GithubError && error.kind === 'rate_limited') limited = true
        throw error
      }
    },
  }
}

/** Reads everything the two GitHub tools answer from. A part that cannot be read says so; this never rejects. */
export async function gatherLookupFacts(
  http: GithubHttp,
  target: LookupTarget,
  signal?: AbortSignal,
): Promise<LookupFacts> {
  const port = optionalReads(http, signal)
  return {
    commit: target.commit,
    base: target.base,
    comments: await comments(port, target),
    checks: await checks(port, target).catch(() => ({ ok: false }) as const),
  }
}
