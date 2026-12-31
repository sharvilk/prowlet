// What the head-move pass does for one pull request that has a live request for changes of PRowlet's own: it reads the
// pull request, decides one step (`decideRequestStep`), and applies it. A request is only ever taken back here or in the
// publish step, and only after `proveOwnRequest` shows the review is PRowlet's own; a fact that cannot be read means the
// request stays, the owner is told once, and the next pass tries again.
//
//   live row + the pull request read ─► settings ─► the newest stored review ─► decideRequestStep ─► apply
//
//   reconcile    read the reviews (no write): the marked review is the request (`standing`), or the row is given up (`lost`)
//   clear        the reviews are read once, the row proved, the request dismissed with a fixed message, the row settled
//   re_review    one queued review of the new head (never twice for a head, never for a draft)
//   settle       merged: the row is settled, nothing is written
//
// A paused PRowlet writes nothing here; a refused dismissal blocks new requests in that repository (the row keeps
// `refused_at`) and raises one needs-you notice; a rate limit or a network fault ends the pass so it is not repeated.

import { onSkipList } from './approvalGates.js'
import { nextHoldCheck } from './approvalHolds.js'
import type { ApprovalPassDeps } from './approvalHolds.js'
import {
  CLEARED_LINES,
  REQUEST_NOTICES,
  asksInRecord,
  clearRequest,
  decideRequestStep,
  deepReadFailed,
  mayTakeBack,
  REQUEST_GIVE_UP_MS,
  REQUEST_UNREADABLE_GIVE_UP_MS,
  findOrphanRequest,
  findOwnDismissedRequest,
  lookOwnRequestReview,
  givesUp,
  nextRefusedCheck,
  requestStandingFromRecord,
  takeBackWhy,
  sameBase,
  settleIfGone,
} from './changeRequests.js'
import type { ClearWhy, RequestStepFacts } from './changeRequests.js'
import { asciiLower } from './marker.js'
import type { RequestLevels } from './changeRequest.js'
import { scanHeldAt } from './keptReview.js'
import { needsYouNotification } from './notifications.js'
import type { Clock } from './ports.js'
import { findViewerReviews, listAllReviews } from './publishFacts.js'
import { pullsPastRetention } from './retention.js'
import { REQUEST_ADOPTED_EPISODE } from './watch-ports.js'
import type { GithubHttp, StoredChangeRequest, WatchStore } from './watch-ports.js'
import type { HistoryEvent, PullFacts } from './watch-types.js'

/** The counters of the pass report this step adds to. */
export type RequestCounts = { cleared: number; wouldClear: number; notified: number }

export type RequestPassEnv = {
  http: GithubHttp
  store: Pick<
    WatchStore,
    | 'getState'
    | 'getLatestReviewRecord'
    | 'listReviewRecords'
    | 'listPullRetention'
    | 'listDismissals'
    | 'recordChangeRequest'
    | 'liveChangeRequest'
    | 'listLostChangeRequests'
    | 'adoptLostChangeRequest'
    | 'settleChangeRequest'
    | 'refuseChangeRequest'
    | 'markOwnDismissal'
    | 'changeRequestIds'
    | 'deferChangeRequest'
    | 'raiseNotification'
  >
  clock: Clock
  dry: boolean
  /** The signed-in account. */
  login: string
  approval: ApprovalPassDeps
  /** The pull request's head has been its head for the quiet wait. */
  headSettled: boolean
  /** `[rereview] keep_review_days`: how long a closed pull request's request is watched; 0 or absent, for ever. */
  keepReviewDays?: number
  counts: RequestCounts
  log: (event: Omit<HistoryEvent, 'kind'>) => void
  /** Queues the one re-review of the pull request's current head (the pass's own rules decide whether it is allowed). */
  queueReReview: (row: StoredChangeRequest) => Promise<void>
}

/** Failures after which the next read or write would fail the same way: the pass ends. */
const SHARED_FAULT: ReadonlySet<string> = new Set([
  'network',
  'auth',
  'token_unavailable',
  'rate_limited',
])

const LOST_LINE =
  'PRowlet found no request for changes on the pull request for the one it logged: nothing stands from it'
const UNREADABLE_LINE =
  'PRowlet could not read all the reviews on the pull request for three days and stopped looking for the request for changes it logged: check the pull request'
const RECONCILED_LINE =
  'PRowlet found its request for changes on the pull request and is watching it'
const GONE_LINES = {
  already_dismissed:
    'PRowlet found its request for changes dismissed on the pull request, so it no longer stands',
  superseded:
    'PRowlet found a review of yours on the pull request after its request for changes, so its request no longer stands',
} as const
const STAYED_CLOSED_LINE =
  'PRowlet stopped watching its request for changes: the pull request stayed closed. The request is still on it, so dismiss it yourself if the pull request is opened again'
const CANNOT_TAKE_BACK_LINE =
  'PRowlet could not take back its request for changes on this pull request; it tries again at the next check'

/**
 * What the newest stored review shows of the request: nothing it can rely on, or whether anything still holds it
 * (`mayTakeBack`). `own` is true when no finding was settled by a cited fix (the owner's dismissals alone settled it).
 */
async function evidenceOf(
  env: RequestPassEnv,
  row: StoredChangeRequest,
  pull: PullFacts,
  levels: RequestLevels,
): Promise<RequestStepFacts['evidence']> {
  try {
    const record = env.store.getLatestReviewRecord(row.repo, row.number)
    if (record === null) return 'none'
    // a later review counts only when it read the commit the pull request is at now: another commit proves nothing
    if (
      record.jobId !== row.jobId &&
      !(record.jobId > row.jobId && record.headSha === pull.headSha)
    ) {
      return 'none'
    }
    // nor does a review of the diff against another branch than the one it is to merge into now
    if (!sameBase(record.coverage.baseRef, pull.baseRef)) return 'none'
    // a note counts only while it still exists and a review is given it; unreadable notes count for nothing
    const noted = record.findings.some((finding) => finding.noteAside !== undefined)
    const noteIds = noted ? await env.approval.readNoteIds(row.repo) : null
    const dismissals = env.store.listDismissals(row.repo, row.number)
    const standing = requestStandingFromRecord(row, record, dismissals, noteIds)
    if (standing === null) return 'none'
    const facts = {
      standing,
      asking: asksInRecord(record, dismissals, noteIds, levels),
      // the request's own review is what it rests on: only a later one has to show that nothing new is there
      deepReadFailed: record.jobId !== row.jobId && deepReadFailed(record),
      scanHeld:
        scanHeldAt(env.store.listReviewRecords(row.repo, row.number), pull.headSha) !== null,
    }
    const why = takeBackWhy(standing)
    const own = why === 'owner_dismissed'
    const later = why === 'can_follow' ? { later: true as const } : {}
    if (!mayTakeBack(facts)) return { requesting: true, own, ...later }
    // nor on a commit that a review already on the pull request says the scan matched
    const seen = await findViewerReviews(env.http, row.repo, row.number, env.login, pull.headSha)
    const scanHeld = seen.scanHeld || seen.pending.kind === 'unreadable'
    return { requesting: !mayTakeBack({ ...facts, scanHeld }), own, ...later }
  } catch {
    return 'none'
  }
}

function notice(
  env: RequestPassEnv,
  row: StoredChangeRequest,
  pull: PullFacts,
  sentence: string,
  episode: string,
): boolean {
  const base = needsYouNotification(
    {
      jobId: row.jobId,
      repo: row.repo,
      number: row.number,
      headSha: row.headSha,
      title: pull.title,
    },
    sentence,
    env.clock.now(),
    false,
  )
  const raised = env.store.raiseNotification({ ...base, episode }) !== null
  if (raised) env.counts.notified++
  return raised
}

/** Reads what a `writing` row can be found by: its marked review. Found: it stands. Not found: it is given up once it can no longer land. */
async function reconcile(
  env: RequestPassEnv,
  row: StoredChangeRequest,
  pull: PullFacts,
): Promise<void> {
  // a cut list cannot show that the review is not there
  const reviews = await listAllReviews(env.http, row.repo, row.number)
  const earlier = env.store.changeRequestIds(row.repo, row.number)
  const look =
    reviews === null ? 'ambiguous' : lookOwnRequestReview(reviews, env.login, row.headSha, earlier)
  // two marked requests on the head cannot be told apart: that is no more a list that shows the review missing
  if (reviews === null || look === 'ambiguous') {
    // a pull request with more reviews than are read, or whose reviews keep failing, is not looked at for ever
    if (!env.dry && env.clock.now() - row.loggedAt >= REQUEST_UNREADABLE_GIVE_UP_MS) {
      if (env.store.settleChangeRequest(row.jobId, 'not_found', env.clock.now())) {
        env.log({
          repo: row.repo,
          number: row.number,
          headSha: row.headSha,
          detail: UNREADABLE_LINE,
        })
        notice(env, row, pull, REQUEST_NOTICES.unreadable, `request_unreadable:${row.jobId}`)
      }
    }
    return
  }
  const id = typeof look === 'number' ? look : null
  const now = env.clock.now()
  if (id !== null) {
    if (env.dry) return
    if (env.store.recordChangeRequest(row.jobId, id, now)) {
      env.log({ repo: row.repo, number: row.number, headSha: row.headSha, detail: RECONCILED_LINE })
    }
    return
  }
  // a person dismissed it on GitHub before the record was written: it is settled as any dismissal on GitHub is, with the block
  const dismissed = findOwnDismissedRequest(reviews, env.login, row.headSha, earlier)
  if (dismissed !== null) {
    if (env.dry) return
    if (env.store.recordChangeRequest(row.jobId, dismissed, now)) {
      if (env.store.settleChangeRequest(row.jobId, 'already_dismissed', now)) {
        env.log({
          repo: row.repo,
          number: row.number,
          headSha: row.headSha,
          detail: GONE_LINES.already_dismissed,
        })
      }
    }
    return
  }
  const lost = givesUp({
    now,
    loggedAt: row.loggedAt,
    headMoved: pull.headSha !== row.headSha,
    closed: pull.state !== 'open',
  })
  if (!lost || env.dry) return
  if (env.store.settleChangeRequest(row.jobId, 'not_found', now)) {
    env.log({ repo: row.repo, number: row.number, headSha: row.headSha, detail: LOST_LINE })
    notice(env, row, pull, REQUEST_NOTICES.lost, `request_lost:${row.jobId}`)
  }
}

/**
 * Takes the request back for `why`. A dry run only counts it. Returns `stop` when the failure says every other read and
 * write would fail too (a rate limit, the network, the sign-in).
 */
async function clear(
  env: RequestPassEnv,
  row: StoredChangeRequest,
  pull: PullFacts,
  why: ClearWhy,
  reReviewAfter: boolean,
): Promise<'done' | 'stop'> {
  if (env.dry) {
    env.counts.wouldClear++
    return 'done'
  }
  const result = await clearRequest(
    {
      http: env.http,
      writer: env.approval.writer,
      store: env.store,
      now: env.clock.now(),
      viewer: env.login,
      pausedNow: () => env.store.getState().paused,
    },
    row,
    why,
    pull.headSha,
  )
  switch (result.kind) {
    case 'cleared':
      env.counts.cleared++
      env.log({ repo: row.repo, number: row.number, headSha: null, detail: CLEARED_LINES[why] })
      if (reReviewAfter) await env.queueReReview(row)
      return 'done'
    case 'settled':
    case 'unreadable':
    case 'paused':
    case 'moved': // the next pass reads the new head and decides again
      return 'done'
    case 'unsure':
      notice(env, row, pull, REQUEST_NOTICES.unsure, `request_unsure:${row.jobId}`)
      // not provable now: look again at the slow pace, not on every pass
      env.store.deferChangeRequest(
        row.jobId,
        nextHoldCheck({ heldAt: row.loggedAt }, env.clock.now()),
      )
      return 'done'
    case 'failed':
      if (result.refused) {
        // the owner is told once, and the history says it once
        if (notice(env, row, pull, REQUEST_NOTICES.refused, `request_refused:${row.jobId}`)) {
          env.log({
            repo: row.repo,
            number: row.number,
            headSha: null,
            detail: CANNOT_TAKE_BACK_LINE,
          })
        }
        // a refusal will not pass by itself: try again with a growing wait, at most once a day after the first day
        const now = env.clock.now()
        env.store.deferChangeRequest(row.jobId, nextRefusedCheck(row.refusedAt ?? now, now))
        return 'done'
      }
      env.log({ repo: row.repo, number: row.number, headSha: null, detail: CANNOT_TAKE_BACK_LINE })
      if (SHARED_FAULT.has(result.failure)) return 'stop'
      return 'done'
  }
}

/** Whether the retention sweep first found the pull request closed at least the retention time ago. */
function closedTooLong(env: RequestPassEnv, row: StoredChangeRequest): boolean {
  const rows = env.store
    .listPullRetention()
    .filter((one) => asciiLower(one.repo) === asciiLower(row.repo) && one.number === row.number)
  return pullsPastRetention(env.clock.now(), env.keepReviewDays ?? 0, rows).length > 0
}

/**
 * One live row of one pull request: decides and applies its step. `got` is the pull request as read this pass. Never
 * throws; `stop` says the rest of the pass would fail the same way.
 */
export async function stepRequest(
  env: RequestPassEnv,
  row: StoredChangeRequest,
  pull: PullFacts,
): Promise<'done' | 'stop'> {
  try {
    let paused: boolean
    try {
      paused = env.store.getState().paused
    } catch {
      return 'done'
    }
    const state = pull.merged ? 'merged' : pull.state
    const settings =
      row.state === 'standing' && !pull.merged ? await env.approval.readSettings(row.repo) : null
    // A request the owner dismissed by hand, or replaced with a review of their own, is no longer there to watch: the row
    // is settled before anything is said of it. Reviews that cannot be read leave the row as it is.
    if (settings !== null && !paused && !env.dry && pull.repositoryId === row.repositoryId) {
      const gone = await settleIfGone(
        { http: env.http, store: env.store, viewer: env.login, now: env.clock.now() },
        row,
      )
      if (gone.kind === 'settled') {
        env.log({ repo: row.repo, number: row.number, headSha: null, detail: GONE_LINES[gone.why] })
        return 'done'
      }
    }
    const facts: RequestStepFacts = {
      row,
      paused,
      pull: {
        state,
        headSha: pull.headSha,
        draft: pull.draft,
        repositoryId: pull.repositoryId ?? '',
      },
      settings:
        settings === null
          ? 'unreadable'
          : {
              stop:
                !settings.requestChanges ||
                settings.publish !== 'post' ||
                onSkipList(settings, { labels: pull.labels, authorLogin: pull.author.login }),
            },
      evidence:
        settings !== null && !paused
          ? await evidenceOf(env, row, pull, settings.requestLevels)
          : 'none',
      headSettled: env.headSettled,
      closedTooLong: state === 'closed' && closedTooLong(env, row),
    }
    const step = decideRequestStep(facts)
    switch (step.kind) {
      case 'reconcile':
        await reconcile(env, row, pull)
        return 'done'
      case 'unprovable':
        if (!env.dry) {
          notice(env, row, pull, REQUEST_NOTICES.unprovable, `request_unprovable:${row.jobId}`)
        }
        return 'done'
      case 'settle':
        if (env.dry) return 'done'
        if (env.store.settleChangeRequest(row.jobId, step.why, env.clock.now())) {
          if (step.why === 'closed') {
            notice(env, row, pull, REQUEST_NOTICES.stayed_closed, `request_closed:${row.jobId}`)
            env.log({
              repo: row.repo,
              number: row.number,
              headSha: null,
              detail: STAYED_CLOSED_LINE,
            })
          }
        }
        return 'done'
      case 'clear':
        return await clear(env, row, pull, step.why, step.reReviewAfter)
      case 're_review':
        if (!env.dry) await env.queueReReview(row)
        return 'done'
      case 'keep':
        if (!env.dry) {
          // nothing to do for a commit that was read against the base the pull request has; for another base, one review
          if (state === 'open' && !pull.draft && env.headSettled) await env.queueReReview(row)
          env.store.deferChangeRequest(
            row.jobId,
            nextHoldCheck({ heldAt: row.loggedAt }, env.clock.now()),
          )
        }
        return 'done'
      case 'wait':
        return 'done'
    }
  } catch {
    return 'done'
  }
}

/** The most given-up rows looked at in one pass. */
const LOST_LOOKS_PER_PASS = 20

const ADOPTED_LINE =
  'PRowlet found a request for changes of its own on the pull request that it had given up looking for, and is watching it'

/**
 * Looks once, with the whole reviews list, at every row given up as "no request found" in the last 24 hours: a request
 * GitHub made after all (its answer was a refusal, or never came) stands on the pull request with no row to say so. One
 * that is the viewer's latest opinion, marked and headlined as PRowlet's own, on the head the row logged and known to no
 * row is adopted: the row stands again with its review id, the owner is told the earlier notice was wrong, and it is taken
 * back like any other. A cut list, an unreadable one or two candidates change nothing. Never throws; a dry run writes nothing.
 */
export async function adoptLostRequests(
  env: Pick<RequestPassEnv, 'http' | 'store' | 'clock' | 'dry' | 'login' | 'log' | 'counts'>,
): Promise<void> {
  if (env.dry) return
  try {
    const now = env.clock.now()
    for (const row of env.store.listLostChangeRequests(
      now - REQUEST_GIVE_UP_MS,
      LOST_LOOKS_PER_PASS,
    )) {
      try {
        if (env.store.liveChangeRequest(row.repo, row.number) !== null) continue
        const reviews = await listAllReviews(env.http, row.repo, row.number)
        if (reviews === null) continue
        const known = env.store.changeRequestIds(row.repo, row.number)
        const look = findOrphanRequest(reviews, env.login, known, row.headSha)
        if (look.kind !== 'found') continue
        if (!env.store.adoptLostChangeRequest(row.jobId, look.reviewId, env.clock.now())) continue
        env.log({ repo: row.repo, number: row.number, headSha: row.headSha, detail: ADOPTED_LINE })
        // raised as a notice for the owner, but nothing waits on them, so the reminder pick leaves its episode out
        const base = needsYouNotification(
          {
            jobId: row.jobId,
            repo: row.repo,
            number: row.number,
            headSha: row.headSha,
            title: `${row.repo}#${row.number}`,
          },
          REQUEST_NOTICES.adopted,
          env.clock.now(),
          false,
        )
        if (
          env.store.raiseNotification({
            ...base,
            episode: `${REQUEST_ADOPTED_EPISODE}${row.jobId}`,
          }) !== null
        ) {
          env.counts.notified++
        }
      } catch {
        // one row that cannot be looked at does not stop the others
      }
    }
  } catch {
    // the rows could not be listed: the next pass tries again
  }
}
