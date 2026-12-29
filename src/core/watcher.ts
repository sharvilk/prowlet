// One pass of the watcher, and turning a queued job into what the engine is handed.
//
//   pass:  identity (daily) ──► notifications probe (ETag) ──► since= fetch on change ─┐
//                           └─► search net, when due ───────────────────────────────┤
//                              written to the database as pending, with the cursor ◄──┘
//          every pending pull request: read it ──► gate ──► the queue, or a recorded skip
//
// A pass makes only reads. It never posts, reviews, reacts or marks a notification read: the
// GitHub port it is given cannot. What was found is written down before any cursor moves, so a
// request is never lost to a failed read, a crash or a pass that ended early.

import { accountMismatchSentence, accountUncheckedSentence, sameLogin } from './account.js'
import { isBaseline } from './baseline.js'
import { GithubError } from './github-errors.js'
import type { Limits } from './limits.js'
import type { Retries } from './giveUp.js'
import {
  SEARCH_MAX_PAGES,
  SEARCH_PAGE_SIZE,
  getPull,
  getDefaultBranch,
  getTeamIds,
  getViewerLogin,
  listNotificationsSince,
  probeNotifications,
  searchOwnPulls,
  searchReviewRequests,
} from './github-api.js'
import { firstReviewWaits } from './firstReviewWait.js'
import { gate } from './gate.js'
import { cleanText, splitRepoKey } from './github-parse.js'
import { SERVER_CLAIM_REASON } from './history.js'
import { DEFAULT_POLL_SECONDS } from './pacing.js'
import type { Clock } from './ports.js'
import { claimFailedNotification } from './notifications.js'
import { decisionFingerprint, needsCheck } from './recheck.js'
import type { GithubHttp, WatchStore } from './watch-ports.js'
import {
  ownCountsFrom,
  ownPullRequestsFor,
  ownScopeOf,
  ownScopesOf,
  ownTimes,
  resolveRepo,
  scopeOf,
  scopesOf,
  watchesNothing,
} from './watch-scope.js'
import type { WatchConfig } from './watch-scope.js'
import { isOwnPull } from './publication-policy.js'
import {
  OWN_HELD_MOST_MS,
  colleagueDueSoon,
  givesWay,
  keptForColleagues,
  pullName,
  stillHeld,
  ownPlacesTaken,
} from './ownQueue.js'
import { waitingBehindReview } from './underReview.js'
import { localDay } from './zonedTime.js'
import { requestRemovedByHand } from './publishFacts.js'
import { REREVIEW_PASSES } from './watch-types.js'
import type {
  PendingCheck,
  PendingInput,
  PullFacts,
  StoredCheck,
  CommentOnlyWhy,
  QueuedJob,
  RepoKey,
  ReviewJob,
  SkipReason,
  Viewer,
  WatchFailure,
} from './watch-types.js'
import { pastBar } from './bigFacts.js'
import type { ScheduleConfig } from './scheduler.js'
import { reviewPlaces } from './scheduler.js'
import type { BigBar } from './bigFacts.js'
import { isRecord, wholeNumber } from './jsonShape.js'

export type WatchDeps = {
  http: GithubHttp
  store: WatchStore
  clock: Clock
  config: WatchConfig
  /** When to give up on a job or a read. */
  retries: Pick<Retries, 'claimAttempts' | 'readAttempts'>
  /** `confirmations_per_pass` and `claim_sweep_jobs`; null for no limit. */
  limits: Pick<Limits, 'confirmationsPerPass' | 'claimSweepJobs'>
  /** The day's cap on reviews, which `claimReviewJob` needs for the owner's own pull requests (ownQueue.ts). */
  schedule?: Pick<ScheduleConfig, 'dailyCap' | 'timeZone' | 'reviewsAtOnce'>
  /** From this size a pull request waits while an ordinary review is waiting; absent means none does. */
  big?: BigBar
  /**
   * Pull requests under review while reviews run beside the loop, or while a big review stands aside: a pass leaves them pending, so nothing is decided
   * or queued for them until a later pass, as when the watcher could not run during a review.
   */
  leave?: readonly { repo: string; number: number }[]
  /** The login PRowlet is pinned to; `/user` must answer as it. */
  account: string
  /** Drops the cached token; called when `/user` answered as another account, so the next pass asks `gh` again. */
  forgetToken: () => void
}

/** Things that happened which the person may want to read about, once. */
export type WatchEvent =
  | { type: 'first_start'; at: number }
  | { type: 'baseline_listed'; count: number }
  | { type: 'notifications_unavailable'; reason: string }
  | { type: 'notifications_restored' }
  | { type: 'teams_unreadable' }
  | { type: 'notification_pages_cut' }
  | { type: 'search_incomplete' }
  | { type: 'own_search_failed' }
  | { type: 'confirmation_cap_reached'; left: number }

export type Outcome = {
  repo: RepoKey
  number: number
  result: 'queued' | 'backlog' | 'duplicate' | 'skipped'
  reason?: SkipReason
}

export type PassReport = {
  mode: 'notifications' | 'search_only'
  /** The `X-Poll-Interval` to follow (60 when GitHub did not say or was not asked). */
  pollSeconds: number
  outcomes: Outcome[]
  events: WatchEvent[]
  /** Candidates left alone because their repository is not watched. */
  ignored: number
  /** Elements of GitHub's answers that were not shaped as expected and were skipped. */
  malformed: number
  /** The pass ended early: nothing is watched, so GitHub was not asked anything. */
  idle: boolean
  failure?: WatchFailure
}

/** How far back a notification fetch reaches past the newest thread seen, so one updated mid-pass is not missed. */
const SINCE_OVERLAP_MS = 2 * 60_000
const IDENTITY_MAX_AGE_MS = 24 * 60 * 60_000
/** The search for the owner's own pull requests is asked at most this often, however often a pass runs. */
export const OWN_SEARCH_EVERY_MS = 5 * 60_000
/**
 * A pull request of the owner's opened this soon after the key was first seen on still waits for a click: GitHub's
 * clock and this machine's are compared, and a slow one must not queue what was already open.
 */
const OWN_CLOCK_MARGIN_MS = 2 * 60_000
/** In search-only mode, how often the notifications API is tried again. */
const NOTIFICATIONS_REPROBE_MS = 60 * 60_000
/** A failure that makes every other request pointless this pass. */
const GLOBAL_FAILURES: ReadonlySet<WatchFailure['kind']> = new Set([
  'auth',
  'token_unavailable',
  'account_unavailable',
  'account_mismatch',
  'rate_limited',
])

export async function watchOnce(deps: WatchDeps): Promise<PassReport> {
  const { store, clock, config } = deps
  const now = clock.now()
  const report: PassReport = {
    mode: store.getState().mode,
    pollSeconds: DEFAULT_POLL_SECONDS,
    outcomes: [],
    events: [],
    ignored: 0,
    malformed: 0,
    idle: false,
  }
  // Before anything can bring a pull request in, and also when nothing is watched: the time a place turned the key on
  // is what keeps everything open there then out of the queue.
  noteOwnScopes(store, config, now)
  dropOwnJobs(store, config, now)
  forgetHeld(store)
  if (watchesNothing(config)) {
    report.idle = true
    store.patchState({ lastPassAt: now, lastFailure: null })
    return report
  }

  const fail = (error: unknown): boolean => {
    if (!(error instanceof GithubError)) throw error
    // A rejected token may belong to another account now: read the login again next pass.
    if (error.kind === 'auth' || error.kind === 'account_mismatch') {
      store.patchState({ identityCheckedAt: null })
    }
    if (error.kind === 'account_mismatch') deps.forgetToken()
    report.failure ??= error.toFailure()
    return GLOBAL_FAILURES.has(error.kind)
  }

  try {
    if (store.getState().firstStartAt === null) {
      store.patchState({ firstStartAt: now })
      report.events.push({ type: 'first_start', at: now })
    }
    const viewer = await identity(deps, report, now)

    if (await runStage(() => notificationsStage(deps, report, now), fail)) return finish()
    if (await runStage(() => searchStage(deps, report, viewer, now), fail)) return finish()

    if (await confirmAll(deps, viewer, report, fail)) return finish()
    // Last, so that nothing about it delays or ends the reading of the pull requests the owner was asked for. What it
    // lists is read by the next pass.
    await ownSearchStage(deps, report, viewer, now).catch((error: unknown) => {
      if (error instanceof GithubError && !GLOBAL_FAILURES.has(error.kind)) {
        report.events.push({ type: 'own_search_failed' })
      } else fail(error)
    })
  } catch (error) {
    fail(error)
  }
  return finish()

  function finish(): PassReport {
    report.mode = store.getState().mode
    store.patchState({
      lastPassAt: now,
      lastFailure: report.failure === undefined ? null : { ...report.failure, at: now },
    })
    return report
  }
}

/** Runs one stage; a failure that only affects it is noted and the pass goes on. True means stop the pass. */
async function runStage(
  stage: () => Promise<void>,
  fail: (e: unknown) => boolean,
): Promise<boolean> {
  try {
    await stage()
    return false
  } catch (error) {
    return fail(error)
  }
}

async function identity(deps: WatchDeps, report: PassReport, now: number): Promise<Viewer> {
  const { http, store } = deps
  const pinned = deps.account
  const s = store.getState()
  if (
    s.login !== null &&
    s.identityCheckedAt !== null &&
    now - s.identityCheckedAt < IDENTITY_MAX_AGE_MS &&
    sameLogin(s.login, pinned)
  ) {
    // known from here on, so that a change of the account in the day a login is trusted for is noticed too
    if (s.ownLogin === null) store.patchState({ ownLogin: s.login })
    return { login: s.login, teamIds: s.teamIds }
  }
  const login = await getViewerLogin(http)
  // Fail closed: nothing is stored or read under a login other than the pinned one.
  if (!sameLogin(login, pinned)) {
    throw new GithubError('account_mismatch', accountMismatchSentence(pinned))
  }
  const teamIds = await getTeamIds(http)
  if (teamIds === null) report.events.push({ type: 'teams_unreadable' })
  if (s.ownLogin !== null && !sameLogin(s.ownLogin, login)) forgetFormerOwn(deps, s.ownLogin, now)
  store.patchState({ login, teamIds, identityCheckedAt: now, ownLogin: login })
  return { login, teamIds }
}

const normalise = (isoText: string): string => iso(Date.parse(isoText))

/**
 * Notifications:
 *
 *   probe (ETag) ── 304 ──► nothing
 *        │ changed
 *        ▼
 *   since=<cursor> [before=<resume point>]  newest first, 10 pages of 100 at most
 *        │  every pull request thread ─► pending rows ┐ one transaction with the new cursor
 *        ▼                                            ┘
 *   all read? yes ─► cursor = newest thread - 2 min, new ETag
 *             no  ─► cursor stays, resume point = oldest thread read, ETag not saved
 */
async function notificationsStage(deps: WatchDeps, report: PassReport, now: number): Promise<void> {
  const { http, store, config } = deps
  const s = store.getState()
  if (s.mode === 'search_only') {
    if (s.notificationsProbeAt !== null && now - s.notificationsProbeAt < NOTIFICATIONS_REPROBE_MS)
      return
    store.patchState({ notificationsProbeAt: now })
  }
  try {
    const resume = s.mode === 'notifications' ? s.notificationsResume : null
    let probeEtag: string | null = null
    if (resume === null) {
      const probe = await probeNotifications(
        http,
        s.mode === 'search_only' ? null : s.notificationsEtag,
      )
      report.pollSeconds = probe.pollSeconds
      if (s.mode === 'search_only') {
        report.events.push({ type: 'notifications_restored' })
        store.patchState({ mode: 'notifications', modeReason: null })
      }
      if (!probe.changed) return
      if (s.mode === 'search_only' || s.notificationsSince === null) {
        // First look: remember where things stand, by GitHub's clock when it gave one. What is
        // already open is the search's to list.
        store.patchState({
          notificationsEtag: probe.etag,
          notificationsSince: iso(probe.serverTime ?? now),
        })
        return
      }
      probeEtag = probe.etag
    }
    const since = s.notificationsSince as string
    const page = await listNotificationsSince(http, since, resume?.before ?? null)
    report.malformed += page.malformed

    const items: PendingInput[] = []
    for (const t of page.threads) {
      // The thread's `reason` is only the latest event on it, so every pull request thread counts;
      // reading the pull request decides whether the owner is asked.
      if (t.pull === null) continue
      if (!resolveRepo(config, t.pull.repo).allowed) {
        report.ignored++
        continue
      }
      const at = normalise(t.updatedAt)
      items.push({
        repo: t.pull.repo,
        number: t.pull.number,
        source: 'notification',
        listed: false,
        requestAt: t.reason === 'review_requested' ? at : null,
        eventAt: at,
        seenUpdatedAt: null,
      })
    }

    const times = page.threads.map((t) => Date.parse(t.updatedAt))
    const newest = times.length === 0 ? null : Math.max(...times)
    const oldest = times.length === 0 ? null : Math.min(...times)
    const carried = resume === null ? null : Date.parse(resume.nextSince)
    const next = Math.max(
      Date.parse(since),
      carried ?? 0,
      newest === null ? 0 : newest - SINCE_OVERLAP_MS,
    )
    const etag = resume === null ? probeEtag : resume.etag

    if (page.more && oldest !== null) {
      report.events.push({ type: 'notification_pages_cut' })
      const before = Math.min(
        oldest + 1000,
        resume === null ? Infinity : Date.parse(resume.before) - 1000,
      )
      store.recordPending(items, now, {
        notificationsResume: { before: iso(before), nextSince: iso(next), etag },
      })
      return
    }
    store.recordPending(items, now, {
      notificationsEtag: etag,
      notificationsSince: iso(next),
      notificationsResume: null,
    })
  } catch (error) {
    if (error instanceof GithubError && error.kind === 'forbidden') {
      if (s.mode !== 'search_only') {
        report.events.push({ type: 'notifications_unavailable', reason: error.message })
      }
      store.patchState({
        mode: 'search_only',
        modeReason: error.message,
        notificationsProbeAt: now,
        notificationsEtag: null,
        notificationsSince: null,
        notificationsResume: null,
      })
      return
    }
    throw error
  }
}

/** Every page of one search, as far as GitHub gives them; `complete` when nothing can have been missed. */
async function listSearch(
  report: PassReport,
  read: (page: number) => ReturnType<typeof searchReviewRequests>,
): Promise<{ hits: { repo: RepoKey; number: number; updatedAt: string }[]; complete: boolean }> {
  const hits: { repo: RepoKey; number: number; updatedAt: string }[] = []
  let incomplete = false
  let total = 0
  const totals = new Set<number>()
  for (let page = 1; page <= SEARCH_MAX_PAGES; page++) {
    const result = await read(page)
    hits.push(...result.hits)
    report.malformed += result.malformed
    total = result.totalCount
    totals.add(total)
    incomplete ||= result.incomplete
    if (result.hits.length < SEARCH_PAGE_SIZE || page * SEARCH_PAGE_SIZE >= total) break
  }
  // GitHub stops at 1,000 results, says when its own search came back partial, and the pages are
  // fetched one after another: a pull request leaving the results between two fetches shifts the
  // rest and can hide one. So the listing counts as complete only when every page reported the
  // same total and the distinct pull requests seen add up to it.
  const distinct = new Set(hits.map((h) => `${h.repo}#${h.number}`)).size
  return { hits, complete: !incomplete && totals.size === 1 && distinct === total }
}

async function searchStage(
  deps: WatchDeps,
  report: PassReport,
  viewer: Viewer,
  now: number,
): Promise<void> {
  const { http, store, config } = deps
  const s = store.getState()
  const every =
    s.mode === 'search_only' ? DEFAULT_POLL_SECONDS * 1000 : config.safetyNetMinutes * 60_000
  const due = !s.baselineDone || s.lastSearchAt === null || now - s.lastSearchAt >= every
  if (!due) return

  const { hits, complete } = await listSearch(report, (page) => searchReviewRequests(http, page))
  if (!complete) report.events.push({ type: 'search_incomplete' })

  const watched = hits.filter((h) => resolveRepo(config, h.repo).allowed)
  report.ignored += hits.length - watched.length
  const items: PendingInput[] = []
  for (const h of watched) {
    const known = store.getCheck(h.repo, h.number)
    if (!needsCheck(known, h.updatedAt, decisionFingerprint(config, viewer, h.repo), now)) continue
    items.push({
      repo: h.repo,
      number: h.number,
      source: 'search',
      // Everything open when the first search runs was requested before the first start.
      listed: !s.baselineDone,
      requestAt: null,
      eventAt: null,
      seenUpdatedAt: h.updatedAt,
    })
  }
  // Written before any pull request is read, together with the search time and what the first
  // search covered, so a pass that fails halfway loses nothing.
  store.recordPending(items, now, {
    lastSearchAt: now,
    ...(s.baselineDone
      ? {}
      : {
          baselineDone: true,
          baselineAt: now,
          baselineComplete: complete,
          baselineScopes: complete ? scopesOf(config) : [],
        }),
  })
  if (!s.baselineDone) report.events.push({ type: 'baseline_listed', count: watched.length })
}

/**
 * The owner's own open pull requests, in the repositories where the key is on: nothing else brings them in by
 * itself. Which of them may queue is decided when each is read, from the time it was opened (`confirmOne`), so a
 * search that failed or was cut off costs nothing but time.
 */
async function ownSearchStage(
  deps: WatchDeps,
  report: PassReport,
  viewer: Viewer,
  now: number,
): Promise<void> {
  const { http, store, config } = deps
  const { ownSince, lastOwnSearchAt: last } = store.getState()
  if (Object.keys(ownSince).length === 0) return
  if (last !== null && now >= last && now - last < OWN_SEARCH_EVERY_MS) return
  // Before asking, so that a search that fails waits as long as one that answers.
  store.patchState({ lastOwnSearchAt: now })
  const { hits, complete } = await listSearch(report, (page) => searchOwnPulls(http, page))
  if (!complete) report.events.push({ type: 'search_incomplete' })

  const items: PendingInput[] = []
  for (const h of hits) {
    if (ownScopeOf(config, h.repo) === null) continue
    const known = store.getCheck(h.repo, h.number)
    // A decision made before the key was turned on here is made again, so that the pull request is listed.
    const settled =
      known !== undefined &&
      known.checkedAt >= (ownCountsFrom(store.getState(), config, h.repo) ?? now) &&
      !needsCheck(known, h.updatedAt, decisionFingerprint(config, viewer, h.repo), now)
    if (settled) continue
    items.push({
      repo: h.repo,
      number: h.number,
      source: 'search',
      listed: false,
      requestAt: null,
      eventAt: null,
      seenUpdatedAt: h.updatedAt,
    })
  }
  store.recordPending(items, now, {})
}

/**
 * The own jobs that wait in a repository where `own_pull_requests` is off are dropped. One asked for by hand stays, one
 * under review runs on, and a repository that left the allow-list is the claim's to refuse.
 */
function dropOwnJobs(store: WatchStore, config: WatchConfig, now: number): void {
  const { login, teamIds } = store.getState()
  if (login === null) return
  const waiting = store.listJobs(['queued', 'backlog'])
  for (const job of waiting) {
    if (!isOwnPull(job.author, login)) continue
    if (!resolveRepo(config, job.repo).allowed) continue
    if (ownPullRequestsFor(config, job.repo) !== 'off') continue
    const askedFor = waiting.some(
      (j) => j.repo === job.repo && j.number === job.number && (j.promoted || j.asked > 0),
    )
    if (askedFor) continue
    const previous = store.getCheck(job.repo, job.number)
    store.saveCheck({
      repo: job.repo,
      number: job.number,
      seenUpdatedAt: previous?.seenUpdatedAt ?? null,
      verdict: 'skipped',
      reason: 'own_pull_request',
      baseline: previous?.baseline === true,
      checkedAt: now,
      fingerprint: decisionFingerprint(config, { login, teamIds }, job.repo),
      detail: null,
    })
  }
}

function noteOwnScopes(store: WatchStore, config: WatchConfig, now: number): void {
  const { ownSince, ownOff, ownBackOn } = store.getState()
  const next = ownTimes({ since: ownSince, off: ownOff, backOn: ownBackOn }, config, now)
  if (JSON.stringify(next) !== JSON.stringify({ ownSince, ownOff, ownBackOn })) {
    store.patchState(next)
  }
}

/**
 * The `[github] account` changed: nothing of the former account's own pull requests is its owner's any more. Their
 * waiting jobs are dropped, so that none runs as a colleague's follow-up and is written to GitHub; their outcomes are
 * hidden from the head-move pass; and every place counts from now, for the new account. What the new account is asked
 * to review of them is found by the review-request search as any pull request is.
 */
function forgetFormerOwn(deps: WatchDeps, former: string, now: number): void {
  const { store, config } = deps
  for (const job of store.listJobs(['queued', 'backlog'])) {
    // the new account's own, queued because the former one was asked, wait in the backlog like any that were open
    if (!isOwnPull(job.author, former) && !givesWay(job, deps.account)) continue
    const previous = store.getCheck(job.repo, job.number)
    store.saveCheck({
      repo: job.repo,
      number: job.number,
      seenUpdatedAt: previous?.seenUpdatedAt ?? null,
      verdict: 'skipped',
      // not `not_requested`: a waiting follow-up survives that one
      reason: 'own_pull_request',
      baseline: previous?.baseline === true,
      checkedAt: now,
      // nothing was decided for the new account: the next hit reads it again
      fingerprint: null,
      detail: null,
    })
  }
  for (const { repo, number } of store.listOutcomePulls(null, 0, true)) {
    if (isOwnPull(store.listPullJobs(repo, number, 1)[0]?.author, former)) {
      store.forgetOutcomes(repo, number, now)
    }
  }
  store.patchState({
    ownSince: Object.fromEntries(ownScopesOf(config).map((scope) => [scope, now])),
    ownBackOn: {},
    ownHeldSince: {},
    lastOwnSearchAt: null,
  })
}

/** True means stop the pass (a global failure). */
async function confirmAll(
  deps: WatchDeps,
  viewer: Viewer,
  report: PassReport,
  fail: (e: unknown) => boolean,
): Promise<boolean> {
  const { store } = deps
  // those left alone are taken out before the limit, so that they cost others no place
  const batch = store.listPending(deps.limits.confirmationsPerPass, deps.leave)
  // What the limit held back, counted before the pass changes anything: a pull request still pending
  // because its read failed is waiting for another reason and is not counted.
  const heldBack = store.countPending(deps.leave) - batch.length
  for (const p of batch) {
    if (await confirmOne(deps, viewer, p, report, fail)) return true
  }
  if (heldBack > 0) report.events.push({ type: 'confirmation_cap_reached', left: heldBack })
  return false
}

/**
 * How many of a pull request's newest jobs are read to learn whether it was asked for or reviewed. There is one job
 * per head, so a pull request with more newer jobs than this after its asked-for or reviewed one is rare; the read
 * stays short however long a pull request lives.
 */
const JOBS_LOOKED_AT = 20

/**
 * Whether the owner asked for this pull request (`prowlet review`, or the window's Review) or PRowlet reviewed it,
 * judged from its newest jobs whenever they ran (no time is compared). Such a pull request is no longer waiting for
 * the owner's say-so, so its next head is not put back in the first-start backlog. After `prowlet reset` the jobs
 * carried over for a standing approval count as reviewed.
 */
function askedOrReviewed(store: WatchStore, repos: readonly string[], number: number): boolean {
  return repos.some((repo) =>
    store
      .listPullJobs(repo, number, JOBS_LOOKED_AT)
      .some((j) => !j.dry && (j.promoted || j.state === 'reviewing' || j.state === 'done')),
  )
}

/** Whether this job is of the pull request, under any name of its repository. */
const isSame = (job: QueuedJob, repos: readonly string[], number: number): boolean =>
  job.number === number && repos.includes(job.repo)

/** Whether PRowlet finished a live review of this pull request at a head other than this one. */
function reviewedElsewhere(
  store: WatchStore,
  repos: readonly string[],
  number: number,
  headSha: string,
): boolean {
  return repos.some((repo) =>
    store
      .listPullJobs(repo, number, JOBS_LOOKED_AT)
      .some((j) => !j.dry && j.state === 'done' && j.headSha !== headSha),
  )
}

/** A pull request closed without merging will not be reviewed: what an unfinished review of it kept goes. */
function forgetClosed(
  store: WatchStore,
  number: number,
  pull: PullFacts,
  repos: readonly RepoKey[],
): void {
  if (pull.state !== 'closed' || pull.merged) return
  for (const repo of new Set(repos)) store.forgetKeptPasses(repo, number)
}

/** Reads one pending pull request and decides it. True means stop the pass (a global failure). */
async function confirmOne(
  deps: WatchDeps,
  viewer: Viewer,
  p: PendingCheck,
  report: PassReport,
  fail: (e: unknown) => boolean,
): Promise<boolean> {
  const { http, store, config, clock } = deps
  const state = store.getState()
  const previous = store.getCheck(p.repo, p.number)
  // A refusal also retires the pull request's waiting jobs, under the name it was found under and
  // under the name GitHub reports now.
  const skip = (
    reason: SkipReason,
    over: { detail?: string; fingerprint?: string; nowIn?: RepoKey } = {},
  ): void => {
    store.saveCheck(
      {
        repo: p.repo,
        number: p.number,
        seenUpdatedAt: p.seenUpdatedAt,
        verdict: 'skipped',
        reason,
        baseline: previous?.baseline === true || p.listed,
        checkedAt: clock.now(),
        fingerprint: over.fingerprint ?? decisionFingerprint(config, viewer, p.repo),
        detail: over.detail ?? null,
      },
      undefined,
      over.nowIn,
    )
    report.outcomes.push({ repo: p.repo, number: p.number, result: 'skipped', reason })
  }

  if (!resolveRepo(config, p.repo).allowed) {
    // Written down while the repository was watched and not any more: settled, so it does not
    // wait among the pending checks for ever.
    report.ignored++
    store.saveCheck({
      repo: p.repo,
      number: p.number,
      seenUpdatedAt: p.seenUpdatedAt,
      verdict: 'skipped',
      reason: 'repo_not_allowed',
      baseline: previous?.baseline === true,
      checkedAt: clock.now(),
      fingerprint: decisionFingerprint(config, viewer, p.repo),
      detail: null,
    })
    return false
  }

  let pull
  try {
    pull = await getPull(http, p.repo, p.number)
  } catch (error) {
    if (error instanceof GithubError && error.kind === 'bad_response') {
      // Unreadable: never queued on a guess; looked at again when the pull request changes.
      fail(error)
      skip('unreadable')
      return false
    }
    if (error instanceof GithubError && error.kind === 'forbidden') {
      // Refused for this pull request alone (single sign-on, a blocked repository): recorded,
      // and it must not slow the watcher for everything else.
      skip('forbidden', { detail: error.message })
      return false
    }
    if (error instanceof GithubError && (error.kind === 'server' || error.kind === 'bad_request')) {
      // A fault with this pull request alone must not slow the watcher for everything else: it
      // stays pending, is counted, and is settled as unreadable after a few tries.
      if (store.noteReadFailure(p.repo, p.number) >= deps.retries.readAttempts) {
        skip('unreadable', { detail: error.message })
      }
      return false
    }
    // Anything else (the network, a rejected token, a rate limit) leaves it pending: tried again on a later pass.
    return fail(error)
  }
  if (pull === null) {
    skip('not_found')
    return false
  }
  pinSeen({ store, clock, config }, pull)
  forgetClosed(store, p.number, pull, [p.repo, pull.repo])

  // The repository GitHub says the pull request is in now decides the allow-list and keys the job.
  const fingerprint = decisionFingerprint(config, viewer, pull.repo)
  const names = [...new Set([p.repo, pull.repo])]
  const asked = ownerAskedFor(store, names, p.number)
  const verdict = gate(pull, viewer, config, { ownAsked: asked })
  if (!verdict.ok) {
    skip(verdict.reason, { fingerprint, nowIn: pull.repo })
    return false
  }
  const ownScope = isOwnPull(pull.author.login, viewer.login) ? ownScopeOf(config, pull.repo) : null
  const check: StoredCheck = {
    repo: p.repo,
    number: p.number,
    seenUpdatedAt: p.seenUpdatedAt,
    verdict: 'accepted',
    reason: null,
    baseline: previous?.baseline === true,
    checkedAt: clock.now(),
    fingerprint,
    detail: null,
  }
  // A review of one of the owner's own is under way: what to make of this head is decided once it has ended, so the row
  // stays pending.
  if (ownScope !== null && store.listJobs(['reviewing']).some((j) => isSame(j, names, p.number))) {
    return false
  }
  // New commits on a pull request of the owner's that was already reviewed: whether and when they are read again is
  // the follow-up's to say, with its switch and its quiet period, so nothing is queued here.
  // A review with no outcome row has nothing for that pass to follow (it ran past a close, or recorded nothing), so
  // the new head is queued here like any.
  if (
    ownScope !== null &&
    !asked &&
    names.some((repo) => store.listOutcomes(repo, p.number).length > 0) &&
    reviewedElsewhere(store, names, p.number, pull.headSha)
  ) {
    store.saveCheck(check)
    return false
  }
  const scope = scopeOf(config, pull.repo)
  // The first start's backlog is for what the owner has not said anything about yet.
  const listedAtFirstStart = (): boolean =>
    !askedOrReviewed(store, names, p.number) &&
    isBaseline({
      previouslyBaseline: previous?.baseline === true,
      listed: p.listed,
      requestAt: p.requestAt,
      pullCreatedAt: pull.createdAt,
      firstStartAt: state.firstStartAt ?? clock.now(),
      listingDelayed:
        state.baselineAt !== null && state.baselineAt > (state.firstStartAt ?? state.baselineAt),
      listingCoversRepo:
        state.baselineComplete && scope !== null && state.baselineScopes.includes(scope),
    })
  // One of the owner's own queues itself only when it was opened after the key was turned on where it is.
  const baseline =
    ownScope === null
      ? listedAtFirstStart()
      : !asked &&
        (check.baseline ||
          p.listed ||
          Date.parse(pull.createdAt) <
            (ownCountsFrom(store.getState(), config, pull.repo) ?? clock.now()) +
              OWN_CLOCK_MARGIN_MS)
  const saved = store.saveCheck(
    { ...check, baseline },
    {
      repo: pull.repo,
      number: pull.number,
      headSha: pull.headSha,
      baseSha: pull.baseSha,
      baseRef: pull.baseRef,
      title: pull.title,
      author: pull.author.login,
      via: verdict.via,
      state: baseline ? 'backlog' : 'queued',
      source: p.source,
      // nobody can ask the owner to review their own
      ...(ownScope !== null && !asked ? { ownerRequested: false } : {}),
    },
  )
  report.outcomes.push({
    repo: pull.repo,
    number: pull.number,
    result: saved.job === 'duplicate' ? 'duplicate' : baseline ? 'backlog' : 'queued',
  })
  return false
}

/**
 * Whether the pull request's newest job is one the owner asked for and that still waits, or was moved on by a new head:
 * what keeps a review of their own pull request, asked by hand, alive through a push.
 */
function ownerAskedFor(store: WatchStore, repos: readonly string[], number: number): boolean {
  const newest = store
    .listJobs()
    .filter((job) => isSame(job, repos, number))
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)[0]
  return newest?.promoted === true && ['backlog', 'queued', 'superseded'].includes(newest.state)
}

/**
 * Pins the repository's GitHub id the first time one of its pull requests is read (and never
 * overwrites it). Only a watched repository is pinned. A store error here is not a failed read of the
 * pull request, so it ends here.
 */
function pinSeen(deps: Pick<WatchDeps, 'store' | 'clock' | 'config'>, pull: PullFacts): void {
  if (pull.repositoryId === null || !resolveRepo(deps.config, pull.repo).allowed) return
  try {
    deps.store.pinRepository(pull.repo, pull.repositoryId, deps.clock.now())
  } catch {
    // nothing depends on the pin yet; the next read tries again
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** Failures that say nothing about one job: the next attempt, after the watcher's back-off, may well succeed. */
const NOT_THE_JOBS_FAULT: ReadonlySet<WatchFailure['kind']> = new Set([
  'network',
  'auth',
  'token_unavailable',
  'rate_limited',
])
/** A claim-time 5xx counts as an attempt at most once per this long across the whole queue, and then only after a whole claim has worked again. */
export const SERVER_ATTEMPT_WINDOW_MS = 15 * 60_000

/**
 * Takes the oldest queued job that is still worth reviewing and reads what the engine is handed
 * with it:
 *
 *   claim ─► repository still allowed? no ─► dropped (repo_not_allowed), nothing asked of GitHub
 *        ─► read the pull request again ─► gone ─► dropped (not_found)
 *                                        ─► gate refuses now ─► dropped (the gate's reason)
 *                                        ─► head moved on ─► superseded; the pull request is read again
 *                                                           by the next pass, which queues the new head
 *                                        ─► read the default branch's REVIEW.md ─► the job
 *
 * A stale job is retired and the next one is tried (`claim_sweep_jobs` at most per call, when that is set). A read that fails
 * throws: for the network, the token or a rate limit the job goes back to the queue with no attempt
 * counted (the watcher's back-off paces the retry); for a failure about this job alone (403, 404,
 * 422, a malformed answer, a 5xx) an attempt is counted, and the third marks it `failed` with the
 * reason, so a read that can never succeed does not come back for ever. When it gives a job up
 * it also raises one `failed` notification with a fixed sentence (never the error's text), in the
 * same transaction. `dry` marks that notification as a dry run's, so it is recorded but never
 * sent.
 */
export async function claimReviewJob(
  deps: WatchDeps,
  dry = false,
  beside?: Beside,
  atOnce?: AtOnce,
): Promise<ReviewJob | undefined> {
  try {
    return await claimNextJob(deps, dry, beside, atOnce)
  } finally {
    forgetHeld(deps.store)
  }
}

/** Ends the held-back time of every pull request that has no own review queued any more. */
function forgetHeld(store: WatchStore): void {
  const { login, ownHeldSince } = store.getState()
  if (Object.keys(ownHeldSince).length === 0) return
  const next = stillHeld(ownHeldSince, store.listJobs(['queued']), login)
  if (Object.keys(next).length !== Object.keys(ownHeldSince).length) {
    store.patchState({ ownHeldSince: next })
  }
}

async function claimNextJob(
  deps: WatchDeps,
  dry: boolean,
  beside: Beside | undefined,
  atOnce: AtOnce | undefined,
): Promise<ReviewJob | undefined> {
  const bigBehind = atOnce === undefined ? undefined : bigUnderWay(deps.store, atOnce)
  if (atOnce !== undefined && bigBehind === undefined) atOnce.passed.clear()
  const resting = atOnce === undefined ? [] : stillResting(deps.store, atOnce.resting)
  const sweep = deps.limits.claimSweepJobs ?? Infinity
  // Nothing is claimed under a login that has not been checked against the pin: a pass checks `/user` first.
  const login = deps.store.getState().login
  if (login === null || !sameLogin(login, deps.account)) {
    throw new GithubError('account_mismatch', accountUncheckedSentence(deps.account))
  }
  // Large pull requests passed over because another review was waiting, so one never holds the rest up.
  const later: number[] = []
  // Once nothing else is left to claim, the first of them is taken after all.
  let takeAny = false
  // The owner's own pull requests are passed over until no colleague's can be claimed (ownQueue.ts).
  let takeOwn = false
  // Those still held back for a colleague whose head is about to stand still.
  let held: number[] = []
  const own = (): number[] => (takeOwn ? held : givingWay(deps, login).map((j) => j.id))
  for (let tried = 0; tried < sweep; tried++) {
    const now = deps.clock.now()
    // a dry run never waits; a first review whose head has not stood still yet stays in the queue; decided again from stored times at every claim
    const waits = dry ? [] : firstReviewWaits(deps.store, deps.config, now).ids
    const passed = [...passedOver(deps.store, beside), ...(atOnce?.passed ?? []), ...resting]
    const usual = [...waits, ...(takeAny ? [] : later), ...passed, ...own()]
    const behind = besideOneReadAlone(deps.store, usual, beside, atOnce)
    if (behind === null) return undefined
    const job = deps.store.claimNext(now, [...usual, ...behind])
    if (job === undefined) {
      if (beside === undefined && !takeAny && later.length > 0) {
        takeAny = true
        continue
      }
      if (takeOwn || !ownMayStart(deps, login, now, beside)) return undefined
      takeOwn = true
      if (!dry) held = holdOwn(deps, login, now)
      // a change of what may be taken is not one of the jobs the sweep limit counts
      tried--
      continue
    }
    let large = false
    const ready = await prepareClaimed(deps, job, dry, login, (body) => {
      large = deps.big !== undefined && isLarge(body, deps.big)
    })
    beside?.tried.add(job.id)
    if (ready === null) continue
    // Beside a big review no other big one is claimed, asked for or not, however long it has waited.
    if (beside !== undefined && large) {
      deps.store.unclaim(job.id, now)
      beside.big.add(job.id)
      continue
    }
    // One big review at a time: while one is under way another big one waits, asked for or not.
    if (large && atOnce !== undefined && bigBehind !== undefined) {
      deps.store.unclaim(job.id, now)
      atOnce.passed.add(job.id)
      // only the views read this; a job a restart left claimed is of no known size
      deps.store.patchState({
        bigWait: {
          behind: bigBehind,
          ids: [...atOnce.passed].slice(-100),
          ...(bigBehind === atOnce.id ? {} : { left: true as const }),
        },
      })
      continue
    }
    // One that has waited long enough takes its turn like any other.
    const askedFor = job.promoted || job.asked > 0
    if (large && !askedFor && !dry && !takeAny && now - job.createdAt < BIG_WAIT_MOST_MS) {
      deps.store.unclaim(job.id, now)
      later.push(job.id)
      continue
    }
    if (large && atOnce !== undefined) atOnce.id = job.id
    return ready
  }
  // Nothing was claimed while large ones wait (the sweep limit ran out): the first is claimed rather than nothing.
  if (beside === undefined && later.length > 0) {
    const now = deps.clock.now()
    const waits = dry ? [] : firstReviewWaits(deps.store, deps.config, now).ids
    const usual = [...waits, ...passedOver(deps.store), ...resting, ...own()]
    const behind = besideOneReadAlone(deps.store, usual, beside, atOnce)
    const job = behind === null ? undefined : deps.store.claimNext(now, [...usual, ...behind])
    if (job !== undefined) {
      let large = false
      const ready = await prepareClaimed(deps, job, dry, login, (body) => {
        large = deps.big !== undefined && isLarge(body, deps.big)
      })
      // what is claimed here need not be large: it is noted as the big one only when this read says so
      if (ready !== null && large && atOnce !== undefined) atOnce.id = job.id
      return ready ?? undefined
    }
  }
  return undefined
}

/** The queued jobs of the owner's own pull requests that give way to every colleague's. */
function givingWay(deps: WatchDeps, login: string): QueuedJob[] {
  return deps.store.listJobs(['queued']).filter((job) => givesWay(job, login))
}

/**
 * Whether one of the owner's own may be claimed, now that nothing else can: one waits, what is left of the day's limit
 * is not kept for colleagues, the claim is not beside a colleague's big review, which would wait for it, and with two
 * or more places one stays free of the owner's own.
 */
function ownMayStart(deps: WatchDeps, login: string, now: number, beside?: Beside): boolean {
  if (givingWay(deps, login).length === 0) return false
  if (beside !== undefined) {
    if (deps.store.listJobs(['reviewing']).some((job) => !givesWay(job, login))) return false
  }
  const { schedule } = deps
  if (schedule === undefined) return true
  if (ownPlacesTaken(deps.store.listJobs(['reviewing']), login, reviewPlaces(schedule)))
    return false
  return !keptForColleagues(
    schedule.dailyCap,
    deps.store.reviewsOn(localDay(now, schedule.timeZone)),
  )
}

/**
 * The own jobs that are not claimed yet although nothing else can be: a colleague's review is about to be ready. Since
 * when each has been held is kept by pull request, so that it is taken after two hours whatever is pushed.
 */
function holdOwn(deps: WatchDeps, login: string, now: number): number[] {
  const waits = firstReviewWaits(deps.store, deps.config, now)
  const { followUpReadyAt, ownHeldSince } = deps.store.getState()
  const queued = deps.store.listJobs(['queued'])
  const soon = colleagueDueSoon(queued, login, waits.until, followUpReadyAt, now)
  const since: Record<string, number> = {}
  const skip: number[] = []
  for (const job of queued) {
    if (!givesWay(job, login) || waits.until.has(job.id)) continue
    const began = ownHeldSince[pullName(job)] ?? (soon ? now : undefined)
    if (began === undefined) continue
    since[pullName(job)] = began
    if (soon && now - began < OWN_HELD_MOST_MS) skip.push(job.id)
  }
  if (JSON.stringify(since) !== JSON.stringify(ownHeldSince)) {
    deps.store.patchState({ ownHeldSince: since })
  }
  return skip
}

/**
 * A review the service died in beside others is read on its own (`WatchState.cuts`), so that a death during it is its
 * own: the queued jobs a claim passes over for that, or null when nothing may be claimed yet. A job that a killed
 * service left claimed is not waited for.
 */
function besideOneReadAlone(
  store: WatchStore,
  skip: readonly number[],
  beside: Beside | undefined,
  atOnce: AtOnce | undefined,
): number[] | null {
  const alone = new Set(store.aloneJobs())
  if (alone.size === 0) return []
  // with one place and no big review standing aside, nothing else of this process can be under way
  const running =
    beside === undefined && atOnce === undefined
      ? []
      : store.listJobs(['reviewing']).filter((job) => !atOnce?.held.includes(job.id))
  if (running.some((job) => alone.has(job.id))) return null
  const queued = store.listJobs(['queued'])
  if (!queued.some((job) => alone.has(job.id) && !skip.includes(job.id))) return []
  if (running.length > 0) return null
  return queued.filter((job) => !alone.has(job.id)).map((job) => job.id)
}

/**
 * What claims keep between them with two or more places. `id` is the big review under way and `passed` the large pull
 * requests passed over because of it, kept until it ends; `id` counts only while that job is under review. `resting`
 * holds each job whose review failed while others ran, with those others' jobs: it is not claimed again until all of
 * them have ended, so that a retry never runs through a job's attempts while the reviews beside it cannot yet say
 * whether something shared is wrong. `held` is what was still under review once the start had put back what it could: a
 * killed service's `claude` run may still be going, or an approval could not be recorded. Nothing rests until one of
 * those ends.
 */
export type AtOnce = {
  id: number | null
  held: readonly number[]
  passed: Set<number>
  resting: Map<number, Set<number>>
}

/**
 * The job of the big review under way, if there is one: the one a claim noted, or one that the start could not put
 * back. What size the latter is, nothing says, so it counts as a big one until a later start puts it back.
 */
function bigUnderWay(store: WatchStore, atOnce: AtOnce): number | undefined {
  const running = new Set(store.listJobs(['reviewing']).map((job) => job.id))
  return [atOnce.id, ...atOnce.held].find((id): id is number => id !== null && running.has(id))
}

/** Stores the jobs that rest, for the views. */
export function noteResting(
  store: Pick<WatchStore, 'patchState'>,
  resting: AtOnce['resting'],
): void {
  const restWait = [...resting].slice(-100).map(([id, beside]) => ({ id, beside: [...beside] }))
  store.patchState({ restWait })
}

/** Drops what has ended from the jobs that rest; only a claim makes a job `reviewing`, so none is missed. */
function stillResting(store: WatchStore, resting: AtOnce['resting']): number[] {
  if (resting.size === 0) return []
  const running = new Set(store.listJobs(['reviewing']).map((job) => job.id))
  for (const [id, beside] of resting) {
    for (const other of beside) if (!running.has(other)) beside.delete(other)
    if (beside.size === 0) resting.delete(id)
  }
  return [...resting.keys()]
}

/** What a claim beside a big review that stands aside passes over, kept between its claims. */
export type Beside = {
  /** Claimed in this gap already, so that one that failed is not tried again before the big review goes on. */
  tried: Set<number>
  /** Large pull requests: none is claimed beside another. */
  big: Set<number>
}

/**
 * The queued jobs a claim does not take: every job of a pull request under review, and beside a big review also the
 * ones it has tried and the large ones.
 */
function passedOver(store: WatchStore, beside?: Beside): number[] {
  const same = waitingBehindReview(store.listJobs(['queued', 'reviewing']))
  return [...(beside?.tried ?? []), ...(beside?.big ?? []), ...same.map((j) => j.id)]
}

/** How long a large pull request waits for ordinary ones before it takes its turn. */
export const BIG_WAIT_MOST_MS = 6 * 60 * 60_000

/** Whether GitHub's own counts of a pull request put it past the big-review bar. */
function isLarge(body: unknown, bar: BigBar): boolean {
  if (!isRecord(body)) return false
  const lines = (wholeNumber(body['additions']) ?? 0) + (wholeNumber(body['deletions']) ?? 0)
  return pastBar(lines, wholeNumber(body['changed_files']) ?? 0, bar)
}

const claimsThatFailedAJob = new WeakSet<object>()

/** True when `error`, thrown by `claimReviewJob`, was the failure that marked its job `failed`. */
export function failedItsJob(error: unknown): boolean {
  return typeof error === 'object' && error !== null && claimsThatFailedAJob.has(error)
}

/**
 * A job whose head moved is written onto the new head's job when the next pass would skip it, because GitHub no longer
 * lists the owner: a review the owner asked for again (they reviewed the old head; the ask and its count go along, and
 * the old job keeps none, so a head that comes back never posts a second Comment), and a first review that had started
 * before another person's review used up the request.
 */
function carryToNewHead(deps: WatchDeps, job: QueuedJob, pull: PullFacts): void {
  const { store, clock } = deps
  const previous = store.getCheck(job.repo, job.number)
  const now = clock.now()
  const saved = store.saveCheck(
    {
      repo: job.repo,
      number: job.number,
      seenUpdatedAt: previous?.seenUpdatedAt ?? null,
      verdict: 'accepted',
      reason: null,
      baseline: previous?.baseline === true,
      checkedAt: now,
      fingerprint: previous?.fingerprint ?? null,
      detail: null,
    },
    {
      repo: job.repo,
      number: job.number,
      headSha: pull.headSha,
      baseSha: pull.baseSha,
      baseRef: pull.baseRef,
      title: pull.title,
      author: pull.author.login,
      via: job.via,
      state: 'queued',
      source: job.source,
      rereview: true,
      asked: job.asked,
      ...(job.asked > 0 ? {} : { began: true, ownerRequested: true }),
    },
  )
  if (saved.job !== 'inserted') return
  if (job.asked > 0) store.clearAsk(job.id)
  store.addEvent(
    {
      kind: 'requested',
      repo: job.repo,
      number: job.number,
      headSha: pull.headSha,
      detail:
        job.asked > 0
          ? 'the head moved before the review you asked for again ran: queued for the new head'
          : 'the head moved after a review of it had started: queued for the new head',
    },
    now,
  )
}

/**
 * Whether the owner was taken off a waiting follow-up's pull request by hand; null when the timeline cannot say. A review
 * the owner asked for themselves is not looked at.
 */
async function removedWhileWaiting(
  deps: WatchDeps,
  job: QueuedJob,
  viewer: Viewer,
): Promise<boolean | null> {
  if (job.promoted || job.asked > 0) return false
  return requestRemovedByHand(deps.http, job.repo, job.number, viewer)
}

/** The job's handout, or null when it was retired because it is no longer to be reviewed. */
async function prepareClaimed(
  deps: WatchDeps,
  job: QueuedJob,
  dry: boolean,
  login: string,
  onBody?: (body: unknown) => void,
): Promise<ReviewJob | null> {
  const { http, store, config, clock } = deps
  if (!resolveRepo(config, job.repo).allowed) {
    store.retire(job.id, 'dropped', 'repo_not_allowed', clock.now())
    return null
  }
  try {
    const state = store.getState()
    const viewer: Viewer = {
      login,
      teamIds: state.teamIds,
    }
    const pull = await getPull(http, job.repo, job.number, onBody)
    if (pull !== null) {
      pinSeen(deps, pull)
      forgetClosed(store, job.number, pull, [job.repo, pull.repo])
    }
    const answered = (): void => {
      if (state.lastServerAttempt !== null && !state.lastServerAttempt.answered)
        store.patchState({ lastServerAttempt: { ...state.lastServerAttempt, answered: true } })
    }
    const verdict = pull === null ? null : gate(pull, viewer, config, { ownAsked: job.promoted })
    // A re-review is queued after GitHub dropped the owner from the requested reviewers, so those
    // two refusals (and only those) do not apply to it.
    let refusal: SkipReason | null =
      pull === null
        ? 'not_found'
        : verdict !== null && !verdict.ok && !(job.rereview && REREVIEW_PASSES.has(verdict.reason))
          ? verdict.reason
          : null
    // A queued follow-up is dropped too when the owner was taken off by hand while it waited. The follow-up of a
    // request for changes of PRowlet's own runs anyway, since only a later review can take the request back, and so does
    // one the timeline cannot answer for: both only comment.
    let commentOnly: CommentOnlyWhy | undefined
    if (
      refusal === null &&
      verdict !== null &&
      !verdict.ok &&
      (verdict.reason === 'not_requested' || verdict.reason === 'teams_unreadable')
    ) {
      const removed = await removedWhileWaiting(deps, job, viewer)
      if (removed === true && store.liveChangeRequest(job.repo, job.number) === null) {
        refusal = verdict.reason
      } else if (removed !== false) commentOnly = removed === true ? 'removed' : 'unread'
    }
    if (pull === null || refusal !== null) {
      const previous = store.getCheck(job.repo, job.number)
      const saved = store.saveCheck(
        {
          repo: job.repo,
          number: job.number,
          seenUpdatedAt: previous?.seenUpdatedAt ?? null,
          verdict: 'skipped',
          reason: refusal ?? 'not_found',
          baseline: previous?.baseline === true,
          checkedAt: clock.now(),
          fingerprint: decisionFingerprint(config, viewer, pull?.repo ?? job.repo),
          detail: null,
        },
        undefined,
        pull?.repo,
      )
      // The waiting jobs of this pull request were retired by the save above; when that told the drop, the
      // claimed job's own retirement does not tell it a second time.
      store.retire(job.id, 'dropped', refusal ?? 'not_found', clock.now(), saved.told)
      answered()
      return null
    }
    if (pull.repo !== job.repo) {
      // Renamed or transferred since the job was made: the pull request now lives under another
      // name, where the next pass queues it (or already has), so this one must not run too.
      store.retire(job.id, 'superseded', null, clock.now())
      store.recordPending(
        [
          {
            repo: pull.repo,
            number: pull.number,
            source: 'search',
            listed: false,
            requestAt: null,
            eventAt: null,
            seenUpdatedAt: null,
          },
        ],
        clock.now(),
      )
      answered()
      return null
    }
    if (pull.headSha !== job.headSha) {
      store.retire(job.id, 'superseded', null, clock.now())
      if (job.asked > 0 || (job.began === true && verdict !== null && !verdict.ok)) {
        carryToNewHead(deps, job, pull)
      }
      store.recordPending(
        [
          {
            repo: job.repo,
            number: job.number,
            source: 'search',
            listed: false,
            requestAt: null,
            eventAt: null,
            seenUpdatedAt: null,
          },
        ],
        clock.now(),
      )
      answered()
      return null
    }
    const ready = await prepareReviewJob(http, job)
    answered()
    return commentOnly === undefined ? ready : { ...ready, commentOnly }
  } catch (error) {
    const now = clock.now()
    if (error instanceof GithubError && NOT_THE_JOBS_FAULT.has(error.kind)) {
      store.requeue(job.id, now)
    } else if (
      error instanceof GithubError &&
      error.kind === 'server' &&
      !countsServerFault(store, now)
    ) {
      store.requeue(job.id, now)
    } else {
      // A 5xx's own message ends "will try again", which a final reason must not say.
      const reason =
        error instanceof GithubError
          ? error.kind === 'server'
            ? SERVER_CLAIM_REASON
            : cleanText(error.message, 200)
          : 'the job could not be prepared'
      const outcome = store.releaseClaim(
        job.id,
        now,
        reason,
        deps.retries.claimAttempts,
        claimFailedNotification(
          {
            jobId: job.id,
            repo: job.repo,
            number: job.number,
            headSha: job.headSha,
            title: job.title,
          },
          now,
          dry,
        ),
      )
      if (outcome === 'failed' && typeof error === 'object' && error !== null)
        claimsThatFailedAJob.add(error)
    }
    throw error
  }
}

/**
 * True when a claim-time 5xx is to count as an attempt now, and notes that it did. One outage on
 * the pull-request endpoint counts once, whichever jobs it hits, and not again until a whole claim
 * has worked; a pull request that keeps failing while others are read fine counts every window.
 */
function countsServerFault(store: WatchStore, now: number): boolean {
  const last = store.getState().lastServerAttempt
  // A stored time more than a window in the future (a clock set back) counts as no 5xx having been counted.
  const live = last !== null && last.at - now <= SERVER_ATTEMPT_WINDOW_MS
  if (live && (now - last.at < SERVER_ATTEMPT_WINDOW_MS || !last.answered)) return false
  store.patchState({ lastServerAttempt: { at: now, answered: false } })
  return true
}

/**
 * A stored job plus the repository's default branch. The runner reads `REVIEW.md` only for a pull
 * request into that branch: the author of a pull request can choose a base branch they control.
 */
export async function prepareReviewJob(http: GithubHttp, job: QueuedJob): Promise<ReviewJob> {
  const defaultBranch = await getDefaultBranch(http, job.repo)
  return {
    jobId: job.id,
    repo: splitRepoKey(job.repo),
    number: job.number,
    headSha: job.headSha,
    baseSha: job.baseSha,
    baseRef: job.baseRef,
    title: job.title,
    author: job.author,
    via: job.via,
    asked: job.asked,
    claimedAt: job.updatedAt,
    // A saved-again row (a refusal lifted, a head that came back) keeps its ask count but may not be promoted.
    ownerAsked: job.promoted || job.asked > 0,
    defaultBranch,
  }
}
