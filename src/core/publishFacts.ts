// The reads the publish step makes on GitHub, all through the read-only port. Each one answers with
// what it found or with "could not tell"; none throws for GitHub's sake and none is ever read as
// "nothing there" when it simply failed.
//
//   pull JSON ───────────► readPullDetails      author, labels, head, association, fork, repository id, raw title and body
//   /pulls/N/commits ────► readCommitMessages   at most 250 messages; a failed read or a count that does not match says it is incomplete
//   /pulls/N (again) ────► readLivePull         the fresh read the publisher checks before it writes
//   /pulls/N/reviews ────► findPendingReview    the viewer's own pending review that carries this head's marker
//   /issues/N/timeline ──► requestRemovedByHand whether the owner's request was taken back by hand

import { readApprovalFacts } from './approvalFacts.js'
import type { ApprovalFacts } from './approvalFacts.js'
import { linkAfter, rateLimitWait } from './github-api.js'
import { createClockWatch, recordGithubDate } from './githubDate.js'
import { cleanText, parsePull, splitRepoKey } from './github-parse.js'
import { isRecord, optionalRecord, wholeNumber } from './jsonShape.js'
import type { HeadMoveReview } from './headMoves.js'
import { isOwnApprovalBody, isScanHeldBody } from './approvalGates.js'
import { asciiLower, readMarker, readMarkerFull } from './marker.js'
import type { Clock } from './ports.js'
import type { LivePull } from './publisher.js'
import type { GithubHttp } from './watch-ports.js'
import type { PullFacts, RepoKey } from './watch-types.js'

/** The pull-request commits endpoint lists no more than 250 commits (3 pages of 100); GitHub's own limit. */
export const GITHUB_COMMIT_LIST_MAX = 250
const PAGE_SIZE = 100
const COMMIT_PAGES = 3
const REVIEW_PAGES = 5
const TIMELINE_PAGES = 5

/** What the reads below wait before their one retry of a transient failure. */
export const RETRY_AFTER_MS = 2000

export type Sleep = (ms: number) => Promise<void>

/** `access`: GitHub refused the login or its permission (401, a 403 that is not a rate limit); `gone`: 404 or 410; `failed`: anything else that is not a 2xx. */
type Got =
  | { ok: true; body: unknown; link: string | undefined }
  | { ok: false; why: 'access' | 'gone' | 'failed' }

/**
 * The body of a 2xx answer, or why there is none. A network error, a 5xx, a 429 or a rate-limit 403 is tried
 * once more after `RETRY_AFTER_MS` when `sleep` is given; a 401, another 403, a 404 or a 410 never is.
 */
async function getBody(http: GithubHttp, path: string, sleep?: Sleep): Promise<Got> {
  for (let attempt = 0; ; attempt++) {
    let transient: boolean
    try {
      const res = await http.get(path)
      if (res.status >= 200 && res.status < 300)
        return { ok: true, body: res.body, link: res.headers['link'] }
      if (res.status === 401) return { ok: false, why: 'access' }
      if (res.status === 404 || res.status === 410) return { ok: false, why: 'gone' }
      // A 403 is a refusal of the login or its permission unless GitHub says it is a rate limit.
      if (res.status === 403 && rateLimitWait(res) === null) return { ok: false, why: 'access' }
      transient = res.status >= 500 || res.status === 429 || res.status === 403
    } catch {
      transient = true
    }
    if (!transient || sleep === undefined || attempt > 0) return { ok: false, why: 'failed' }
    await sleep(RETRY_AFTER_MS)
  }
}

function pullPath(repo: RepoKey, number: number): string {
  const { owner, name } = splitRepoKey(repo)
  return `/repos/${owner}/${name}/pulls/${number}`
}

export type PullDetails = {
  pull: PullFacts
  approval: ApprovalFacts
  /** The title and description exactly as GitHub gave them, for the pre-trust scan (the parsed title is cleaned). */
  rawTitle: string
  rawBody: string
  /** The teams the review was requested from, by id, with the slug when GitHub gave a plain one. */
  requestedTeams: RequestedTeam[]
  /** The pull request's own count of its commits; null when it is missing or not a whole number. */
  commitCount: number | null
}

const MAX_SLUG_CHARS = 100
/** What a team's slug may look like to be named in a review: letters, digits, `_`, `.` and `-`. */
const PLAIN_SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

/** A requested team: its id, and its slug only when it is a plain team name (after the usual cleaning); else null. */
export type RequestedTeam = { id: number; slug: string | null }

/** The requested teams of a pull request; an entry without a whole-number id is skipped. */
export function requestedTeamsOf(value: unknown): RequestedTeam[] {
  if (!Array.isArray(value)) return []
  const teams: RequestedTeam[] = []
  for (const entry of value as unknown[]) {
    if (!isRecord(entry)) continue
    const id = wholeNumber(entry['id'])
    if (id === null) continue
    const slug = entry['slug']
    const cleaned = typeof slug === 'string' ? cleanText(slug, MAX_SLUG_CHARS) : ''
    teams.push({ id, slug: PLAIN_SLUG.test(cleaned) ? cleaned : null })
  }
  return teams
}

export type PullRead =
  { ok: true; details: PullDetails } | { ok: false; reason: 'unreadable' | 'access' }

/** The pull request as the policy needs it, or why it could not be read. */
export async function readPullDetails(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  sleep?: Sleep,
): Promise<PullRead> {
  const got = await getBody(http, pullPath(repo, number), sleep)
  if (!got.ok) return { ok: false, reason: got.why === 'access' ? 'access' : 'unreadable' }
  const json = got.body
  if (!isRecord(json)) return { ok: false, reason: 'unreadable' }
  const root = json
  try {
    const pull = parsePull(json)
    const approval = readApprovalFacts(json)
    const { title, body, commits } = root
    if (!approval.ok || typeof title !== 'string') return { ok: false, reason: 'unreadable' }
    if (body !== null && typeof body !== 'string') return { ok: false, reason: 'unreadable' }
    return {
      ok: true,
      details: {
        pull,
        approval: approval.facts,
        rawTitle: title,
        rawBody: body ?? '',
        requestedTeams: requestedTeamsOf(root['requested_teams']),
        commitCount: wholeNumber(commits),
      },
    }
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
}

export type CommitRead = {
  messages: string[]
  /** Each message's commit, where GitHub named it (an empty string where it did not); absent for messages read from the clone. */
  shas?: string[]
  /** True only when every message was read and their number equals the pull request's own commit count. */
  complete: boolean
}

/**
 * The first commit messages of the pull request (the endpoint lists no more than 250). The read is complete
 * only when `expected`, the pull request's own commit count, is a whole number and that many messages came back.
 */
export async function readCommitMessages(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  expected: number | null,
  sleep?: Sleep,
): Promise<CommitRead> {
  const messages: string[] = []
  const shas: string[] = []
  for (let page = 1; page <= COMMIT_PAGES; page++) {
    const got = await getBody(
      http,
      `${pullPath(repo, number)}/commits?per_page=${PAGE_SIZE}&page=${page}`,
      sleep,
    )
    if (!got.ok || !Array.isArray(got.body)) return { messages, complete: false }
    const body = got.body as unknown[]
    for (const entry of body) {
      const message = (isRecord(entry) ? optionalRecord(entry, 'commit') : null)?.['message']
      if (typeof message !== 'string') return { messages, complete: false }
      messages.push(message)
      const sha = isRecord(entry) ? entry['sha'] : undefined
      shas.push(typeof sha === 'string' ? sha : '')
    }
    if (body.length < PAGE_SIZE) break
  }
  const kept = messages.slice(0, GITHUB_COMMIT_LIST_MAX)
  return { messages: kept, shas, complete: expected !== null && kept.length === expected }
}

/**
 * The pull request again, right before the publisher writes. Null when it no longer exists; any
 * other failure throws, which the publisher reports as "could not be read again".
 */
export async function readLivePull(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  sleep?: Sleep,
): Promise<LivePull | null> {
  const got = await getBody(http, pullPath(repo, number), sleep)
  if (!got.ok) {
    if (got.why === 'gone') return null
    throw new Error('the pull request could not be read')
  }
  const p = parsePull(got.body)
  return {
    repo: p.repo,
    number: p.number,
    state: p.state,
    merged: p.merged,
    draft: p.draft,
    headSha: p.headSha,
    baseRef: p.baseRef,
    labels: p.labels,
    author: p.author,
    requestedUsers: p.requestedUsers,
    requestedTeamIds: p.requestedTeamIds,
    repositoryId: p.repositoryId,
  }
}

export type PendingFound =
  /** PRowlet's own pending review for this head. */
  | { kind: 'own'; id: number }
  /** The viewer's pending review carrying a PRowlet marker for another head. */
  | { kind: 'earlier' }
  /** The viewer's pending review with no PRowlet marker. */
  | { kind: 'foreign' }
  | { kind: 'none' }
  /** The list could not be read. */
  | { kind: 'unreadable' }

/** One review as the reader gives it; a field GitHub left out or sent in the wrong shape is null. */
export type ReviewEntry = {
  id: number | null
  login: string | null
  state: string
  body: string | null
  /** When it was submitted, in milliseconds; null when GitHub gave none or it cannot be read. */
  submittedAt: number | null
}

/** The reviews one read got, and whether they are all of them. */
export type ReviewList = {
  entries: ReviewEntry[]
  /**
   * False unless the last page read had no `rel="next"` link and fewer than 100 reviews: past the page cap, with a
   * next link that cannot be followed, or with a full fifth page, the newest reviews (GitHub lists oldest first) may
   * be missing.
   */
  complete: boolean
  /** True when the list ran on past the page cap (the pull request really has more reviews than are read); false for a cut that has another cause, such as a next link that cannot be followed. */
  atPageCap?: boolean
}

/**
 * Up to five pages of 100 reviews, from the one reader all the review questions below share. Null when a page
 * could not be read. An entry that is not an object is skipped. A page is followed while it has a `rel="next"` link or
 * is full (100 reviews), so a missing or unquoted `Link` header cannot hide the next page. `complete` is true only
 * when the last page read has no next link and is short or empty; a next link or a full page at the page cap, or a
 * next link that cannot be followed, leaves it false.
 */
export async function readReviewList(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  sleep?: Sleep,
): Promise<ReviewList | null> {
  const entries: ReviewEntry[] = []
  for (let page = 1; page <= REVIEW_PAGES; page++) {
    const got = await getBody(
      http,
      `${pullPath(repo, number)}/reviews?per_page=${PAGE_SIZE}&page=${page}`,
      sleep,
    )
    if (!got.ok || !Array.isArray(got.body)) return null
    const body = got.body as unknown[]
    for (const entry of body) {
      if (!isRecord(entry)) continue
      const login = optionalRecord(entry, 'user')?.['login']
      const at =
        typeof entry['submitted_at'] === 'string' ? Date.parse(entry['submitted_at']) : Number.NaN
      entries.push({
        id: wholeNumber(entry['id'], 1),
        login: typeof login === 'string' ? login : null,
        state: typeof entry['state'] === 'string' ? entry['state'] : '',
        body: typeof entry['body'] === 'string' ? entry['body'] : null,
        submittedAt: Number.isNaN(at) ? null : at,
      })
    }
    const after = linkAfter(got.link)
    if (after === 'bad_link') return { entries, complete: false }
    // no next link and a short page is the end; a full page with no link may still have a page behind it
    if (after === 'last' && body.length < PAGE_SIZE) return { entries, complete: true }
  }
  return { entries, complete: false, atPageCap: true }
}

/** The reviews `readReviewList` got, cut or not; null when a page could not be read. */
export async function readReviews(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<ReviewEntry[] | null> {
  return (await readReviewList(http, repo, number))?.entries ?? null
}

const isViewer = (entry: ReviewEntry, viewer: string): entry is ReviewEntry & { login: string } =>
  entry.login !== null && asciiLower(entry.login) === asciiLower(viewer)

/** What one read of a pull request's reviews says about the viewer. */
export type ViewerReviews = {
  pending: PendingFound
  /** The viewer has a submitted review (any state but pending) on the pull request. */
  submitted: boolean
  /** The id of a review the viewer already submitted that carries PRowlet's marker for this head; null when none was seen. */
  postedForHead: number | null
  /** GitHub's state of that review (`APPROVED`, `COMMENTED`, `DISMISSED`, ...); null when there is none. */
  postedState: string | null
  /**
   * The id of an `APPROVED` review of the viewer that carries this head's marker and the approval headline in its
   * body, other than `exclude` (the draft PRowlet itself kept, which the owner could have sent as an approval by
   * hand); null when none. The only review PRowlet may claim as its approval.
   */
  approvedForHead: number | null
  /** A review of the viewer for this head, posted or pending, says the safety scan matched: the head is never approved. */
  scanHeld: boolean
}

/**
 * Looks at the viewer's reviews on the pull request. GitHub's help says a pending review is visible only to
 * its author (not yet confirmed by a live probe), so the list should hold none of anyone else's; `readMarker` still insists the author is the viewer. PRowlet's own
 * review for `head` wins over any other that is listed. The same read also says whether the viewer has
 * submitted a review of their own, and which one is PRowlet's approval. `again` names one review of the head the
 * owner asked for again (0 is the first): a submitted review counts for the head only when its marker names that
 * one, and null counts any. A pending review of the head is taken over whichever one it was.
 */
export async function findViewerReviews(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  viewer: string,
  head: string,
  exclude: number | null = null,
  again: number | null = null,
): Promise<ViewerReviews> {
  const entries = await readReviews(http, repo, number)
  const none = {
    submitted: false,
    postedForHead: null,
    postedState: null,
    approvedForHead: null,
    scanHeld: false,
  }
  if (entries === null) return { pending: { kind: 'unreadable' }, ...none }
  let seen: 'earlier' | 'foreign' | 'none' = 'none'
  let own: number | null = null
  let submitted = false
  let postedForHead: number | null = null
  let postedState: string | null = null
  let approvedForHead: number | null = null
  let scanHeld = false
  for (const entry of entries) {
    if (!isViewer(entry, viewer)) continue
    const read = entry.body === null ? null : readMarkerFull(entry.body, entry.login, viewer)
    const marked = read?.head ?? null
    if (marked === head && isScanHeldBody(entry.body ?? '')) scanHeld = true
    if (entry.state !== 'PENDING') {
      submitted = true
      // An approval of PRowlet's own that was dismissed is over, and so is what was posted on this head before it (the
      // Comment a held approval was added to): none of it is the review of this head any more. GitHub lists reviews
      // oldest first, so what comes later is found again.
      if (marked === head && entry.state === 'DISMISSED' && isOwnApprovalBody(entry.body ?? '')) {
        postedForHead = null
        postedState = null
        approvedForHead = null
        continue
      }
      if (marked === head && (again === null || read?.again === again) && entry.id !== null) {
        postedForHead = entry.id
        postedState = entry.state
        if (
          entry.state === 'APPROVED' &&
          entry.id !== exclude &&
          isOwnApprovalBody(entry.body ?? '')
        ) {
          approvedForHead = entry.id
        }
      }
      continue
    }
    if (marked === head && entry.id !== null) own ??= entry.id
    else if (marked !== null && marked !== head) seen = 'earlier'
    else if (marked === null && seen !== 'earlier') seen = 'foreign'
  }
  const pending: PendingFound = own !== null ? { kind: 'own', id: own } : { kind: seen }
  return { pending, submitted, postedForHead, postedState, approvedForHead, scanHeld }
}

/** Every review in the shape the head-move rules read: id, author, state and body. Null when a page could not be read. */
export async function listReviews(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<HeadMoveReview[] | null> {
  const entries = await readReviews(http, repo, number)
  if (entries === null) return null
  return entries.flatMap((e) =>
    e.id === null ? [] : [{ id: e.id, authorLogin: e.login, state: e.state, body: e.body }],
  )
}

/**
 * Every review in the shape the head-move rules read, or null when a page could not be read or the list was cut (it ran
 * past the pages read, or a next page could not be followed). A review not found in a cut list may still exist, so a look
 * that must say "not there" reads this, never `listReviews`.
 */
export async function listAllReviews(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<HeadMoveReview[] | null> {
  const all = await lookAllReviews(http, repo, number)
  return all === 'cut' || all === 'partial' ? null : all
}

/** `listAllReviews`, telling a list that ran past the page cap (`cut`) and one cut for another reason (`partial`) from one that could not be read (null). */
export async function lookAllReviews(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<HeadMoveReview[] | 'cut' | 'partial' | null> {
  const list = await readReviewList(http, repo, number)
  if (list === null) return null
  if (!list.complete) return list.atPageCap === true ? 'cut' : 'partial'
  return list.entries.flatMap((e) =>
    e.id === null ? [] : [{ id: e.id, authorLogin: e.login, state: e.state, body: e.body }],
  )
}

/**
 * What the viewer's submitted reviews say about whether PRowlet may go on: whether one of their own (no PRowlet
 * marker: by hand, Request changes, Approve or Comment) came after `sinceMs`, and whether their latest submitted
 * review is PRowlet's own marked Comment for `head`, which is what a posted Comment leaves of the owner's request
 * (GitHub takes a reviewer off the requested list once they have reviewed). `unreadable` when a page could not be read.
 */
export type ViewerHistory =
  | { kind: 'unreadable' }
  | {
      kind: 'read'
      byHandSince: boolean
      latestIsProwletComment: boolean
      /** The latest submitted review is one of PRowlet's own (its marker, any head): a Comment, an approval, a request for changes or a dismissed one. */
      latestIsProwletReview: boolean
      /** A review of the viewer for this head says the safety scan matched. */
      scanHeld: boolean
    }

export async function viewerHistory(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  viewer: string,
  head: string,
  sinceMs: number,
): Promise<ViewerHistory> {
  const entries = await readReviews(http, repo, number)
  if (entries === null) return { kind: 'unreadable' }
  let byHandSince = false
  let scanHeld = false
  let latest: { at: number; prowletComment: boolean; prowlet: boolean } | null = null
  for (const entry of entries) {
    if (!isViewer(entry, viewer)) continue
    const marked = entry.body === null ? null : readMarker(entry.body, entry.login, viewer)
    if (marked === head && isScanHeldBody(entry.body ?? '')) scanHeld = true
    if (entry.state === 'PENDING') continue
    // a review whose time cannot be read counts as newer: the approval does not go over it
    if (marked === null && (entry.submittedAt === null || entry.submittedAt > sinceMs)) {
      byHandSince = true
    }
    const at = entry.submittedAt ?? Number.POSITIVE_INFINITY
    if (latest === null || at >= latest.at) {
      latest = {
        at,
        prowletComment: marked === head && entry.state === 'COMMENTED',
        prowlet: marked !== null && PROWLET_REVIEW_STATES.has(entry.state),
      }
    }
  }
  return {
    kind: 'read',
    byHandSince,
    latestIsProwletComment: latest?.prowletComment ?? false,
    latestIsProwletReview: latest?.prowlet ?? false,
    scanHeld,
  }
}

const PROWLET_REVIEW_STATES: ReadonlySet<string> = new Set([
  'COMMENTED',
  'APPROVED',
  'CHANGES_REQUESTED',
  'DISMISSED',
])

/** The states by which a reviewer's latest review gives their standing opinion. */
const OPINION_STATES: ReadonlySet<string> = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])

/**
 * Whether a follow-up may stand on the earlier request although GitHub no longer lists the owner: the owner's latest
 * submitted review is PRowlet's own Comment, approval or request for changes (a dismissed one counts), so nothing of theirs came after
 * it. A review the owner wrote by hand, of any kind, ends it. Null when the reviews could not be read.
 */
export async function ownerHasNotReviewedSince(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  viewer: string,
  head: string,
): Promise<boolean | null> {
  const seen = await viewerHistory(http, repo, number, viewer, head, Number.POSITIVE_INFINITY)
  return seen.kind === 'read' ? seen.latestIsProwletReview : null
}

/** The pull request's timeline, oldest first; null unless every page was read and there is no further one. */
async function readTimeline(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
): Promise<Record<string, unknown>[] | null> {
  const { owner, name } = splitRepoKey(repo)
  const events: Record<string, unknown>[] = []
  for (let page = 1; page <= TIMELINE_PAGES; page++) {
    const got = await getBody(
      http,
      `/repos/${owner}/${name}/issues/${number}/timeline?per_page=${PAGE_SIZE}&page=${page}`,
    )
    if (!got.ok || !Array.isArray(got.body)) return null
    const body = got.body as unknown[]
    for (const entry of body) {
      if (!isRecord(entry)) return null
      events.push(entry)
    }
    const after = linkAfter(got.link)
    if (after === 'bad_link') return null
    if (after === 'last' && body.length < PAGE_SIZE) return events
  }
  return null
}

/** Whom a `review_requested` or `review_request_removed` event names; null when it names nobody readable. */
function namedBy(event: Record<string, unknown>): { login: string } | { teamId: number } | null {
  const login = optionalRecord(event, 'requested_reviewer')?.['login']
  if (typeof login === 'string') return { login }
  const teamId = wholeNumber(optionalRecord(event, 'requested_team')?.['id'])
  return teamId === null ? null : { teamId }
}

/** Whether an event's subject is the owner or a team of theirs. */
function names(
  who: { login: string } | { teamId: number },
  owner: { login: string; teamIds: readonly number[] | null },
): boolean {
  return 'login' in who
    ? asciiLower(who.login) === asciiLower(owner.login)
    : owner.teamIds?.includes(who.teamId) === true
}

/**
 * Whether the owner, or a team of theirs, was taken off the requested reviewers by hand since the newest request for
 * them: GitHub records such a removal, and records none when a review uses a request up. Null when the timeline could
 * not be read whole, holds a removal that names nobody, or holds a team's removal while the owner's teams are unknown.
 */
export async function requestRemovedByHand(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  owner: { login: string; teamIds: readonly number[] | null },
): Promise<boolean | null> {
  const events = await readTimeline(http, repo, number)
  if (events === null) return null
  let removed = false
  for (const event of events) {
    const kind = event['event']
    if (kind !== 'review_requested' && kind !== 'review_request_removed') continue
    const who = namedBy(event)
    if (who === null) {
      if (kind === 'review_request_removed') return null
      continue
    }
    // with teams that cannot be listed, nothing says whether a team taken off was the owner's
    if ('teamId' in who && owner.teamIds === null && kind === 'review_request_removed') return null
    if (names(who, owner)) removed = kind === 'review_request_removed'
  }
  return removed
}

/**
 * Whether the owner has words of their own on the pull request that PRowlet must not go over: a submitted review without
 * PRowlet's marker (a thread reply counts) that came after `since` (when this review was claimed) or is not older than
 * the newest request for them or a team of theirs. An ask of their own (`ownAsk`, for the job this review runs) made
 * after their newest review counts as such a request, except while `requestHolds` and their standing opinion is a
 * request for changes. `ownAsk.at` is on this Mac's clock, `clock`, and is moved to GitHub's by the `date` header of
 * the reviews read; with no such header the ask does not count. The timeline is read only when GitHub's requests have to decide. Null when the reviews or the
 * timeline could not be read; `cut` or `partial` when the review list was (see `lookAllReviews`).
 */
export async function ownReviewStands(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  owner: { login: string; teamIds: readonly number[] | null },
  since: number,
  ownAsk?: { at: number | undefined; requestHolds: boolean; clock: Clock },
): Promise<boolean | 'cut' | 'partial' | null> {
  const github = createClockWatch()
  const reviews =
    ownAsk === undefined ? http : recordGithubDate(http, { clock: ownAsk.clock, watch: github })
  const list = await readReviewList(reviews, repo, number)
  if (list === null) return null
  if (!list.complete) return list.atPageCap === true ? 'cut' : 'partial'
  const own = list.entries.filter(
    (e) =>
      isViewer(e, owner.login) &&
      e.state !== 'PENDING' &&
      (e.body === null || readMarker(e.body, e.login, owner.login) === null),
  )
  if (own.length === 0) return false
  // a review whose time cannot be read counts as newer
  const times = own.map((e) => e.submittedAt ?? Number.POSITIVE_INFINITY)
  const newest = Math.max(...times)
  if (newest > since) return true
  // GitHub gives a review's time in whole seconds: only an ask in a later second is known to be after it
  const skew = github.latest()?.skewMs
  if (ownAsk?.at !== undefined && skew !== undefined && ownAsk.at + skew >= newest + 1000) {
    const opinion = own.findLast((e) => OPINION_STATES.has(e.state))
    if (!(ownAsk.requestHolds && opinion?.state === 'CHANGES_REQUESTED')) return false
  }
  const events = await readTimeline(http, repo, number)
  if (events === null) return null
  let asked = Number.NEGATIVE_INFINITY
  for (const event of events) {
    if (event['event'] !== 'review_requested') continue
    const who = namedBy(event)
    if (who === null || !names(who, owner)) continue
    const at =
      typeof event['created_at'] === 'string' ? Date.parse(event['created_at']) : Number.NaN
    if (at > asked) asked = at
  }
  return newest >= asked
}

/** `findViewerReviews` for a caller that only needs the viewer's pending review. */
export async function findPendingReview(
  http: GithubHttp,
  repo: RepoKey,
  number: number,
  viewer: string,
  head: string,
): Promise<PendingFound> {
  return (await findViewerReviews(http, repo, number, viewer, head)).pending
}
