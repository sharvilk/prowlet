// The view models: what PRowlet knows, as plain data, computed from the state database's rows and
// nothing else. Every function here is pure (no clock, no I/O, no printing; `now` is an argument), so the
// terminal screens, `--json` and any later viewer show the same facts.
//
//   store rows ──► inboxView ─────► what needs you, what just finished, health
//              ├─► pullView ──────► everything recorded about one pull request
//              ├─► activityView ──► the history, newest first
//              ├─► usageView ─────► attempts and sums
//              └─► healthView ────► service, holds, queue, today
//
// Outside text: a pull request's title is the only text a stranger wrote. It is cleaned the way the
// notifier cleans it (invisible and control characters out, one line, cut) and secrets are redacted; it
// is never used to build a link. Every other string is PRowlet's own fixed wording (a notification's
// summary, an event's detail) and is cleaned as well, as a precaution.

import { isIdleOwnNotice } from './ownWords.js'
import { waitCheck, waitInForce } from './usageLimit.js'
import type { WaitCheck } from './usageLimit.js'
import type { OwnMode } from './ownMode.js'
import { isOwnPull } from './publication-policy.js'
import { breakerHold, readBreaker } from './breaker.js'
import { minutesLeft } from './firstReviewWait.js'
import { turnOrder } from './ownQueue.js'
import { waitingFacts } from './queueWaits.js'
import type { WaitsFor } from './queueWaits.js'
import { describeLinks, describeSettings, resolveUnpinnedConfig } from './config.js'
import type { ProwletConfig } from './config.js'
import { failureSentence, watchFailureDetail } from './history.js'
import { HOME_FINISHED_ROWS, homeDocument, homeView, NEXT_JOBS, listedJobIds } from './homeView.js'
import type { FinishedLists, HomeDocument, HomeFinished, HomeJob, HomeView } from './homeView.js'
import { cleanLine, DEFAULT_HEADLINE_STYLE, heldHeadline, LIMITS } from './notifyEvent.js'
import type { FindingCounts, HeadlineStyle, NotifyKind } from './notifyEvent.js'
import type { StoredNotification } from './notifications.js'
import { MAX_SUMMARY_CHARS, pullRequestUrl } from './notifications.js'
import { redactHomePaths, redactSecrets } from './redact.js'
import { readStoredReserve } from './reserve.js'
import type { StoredReserve } from './reserve.js'
import { quietUntil, reviewPlaces } from './scheduler.js'
import type { QuietHours } from './scheduler.js'
import { conditionKey, conditionStands } from './touched.js'
import { attemptsOf, isPartialAttempt, totalsOf } from './usageReport.js'
import { NO_FIGURES, figuresFrom, waitingSince } from './rowFigures.js'
import type { FiguresOf, RowFigures } from './rowFigures.js'
import type { ReviewRunFacts } from './watch-ports.js'
import type { UsageAttempt } from './usageReport.js'
import type { UsageTotals } from './usage.js'
import type { FindingsView } from './findingDismissals.js'
import type { NotificationCounts, OwnReview, StoredOutcome, WatchStore } from './watch-ports.js'
import type {
  WatchFailure,
  EventKind,
  QueuedJob,
  QueueState,
  StoredEvent,
  StoredPassUsage,
  WatchState,
} from './watch-types.js'
import { localDay, startOfLocalDay } from './zonedTime.js'

/** The version of the JSON `prowlet inbox --json` prints; it changes only when a field is removed or its meaning changes. */
export const INBOX_VERSION = 2

/** One day in milliseconds. */
export const DAY_MS = 24 * 60 * 60 * 1000

/** How long a finished review stays under "recent": a day. */
export const RECENT_WINDOW_MS = DAY_MS
/** The most rows "recent" shows, whatever the window holds. */
export const RECENT_MAX = 10
/** How many of the newest notification rows `recent` reads; older rows are not looked at. */
export const INBOX_ROWS = 500
/** What a pull request's own page reads: its newest notification rows and its newest history rows. */
export const PULL_NOTIFICATION_ROWS = 500
export const PULL_EVENT_ROWS = 500

/**
 * Rows read one past `cap` (oldest first, as the store lists them): the newest `cap` of them, and whether the extra
 * row shows that older ones were left out.
 */
export function newestWithCut<T>(rows: T[], cap: number): { rows: T[]; cut: boolean } {
  if (cap <= 0) return { rows: [], cut: rows.length > 0 }
  return { rows: rows.slice(-cap), cut: rows.length > cap }
}
/**
 * The most waiting rows the inbox looks at: the newest 1000 untouched draft-ready and needs-you rows. Older
 * ones are not shown, and `truncated` says so. Rows that no longer wait on the owner still take a place: a
 * superseded one, and a condition notice that no longer stands but was reminded or had nobody to send to.
 */
export const INBOX_CANDIDATE_LIMIT = 1000

const WAITING_KINDS: readonly NotifyKind[] = ['draft_ready', 'needs_you']
/** A review's own result: a later one settles an item that waited on the owner, even for the same head (a review asked for again). */
const RESULT_KINDS: readonly NotifyKind[] = ['approved', 'no_findings', 'posted']
const RECENT_KINDS: readonly NotifyKind[] = ['approved', 'no_findings', 'posted', 'failed']
const OUTSIDE_TEXT_MAX = 1000
const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/

/** A pull request's title or any stored line, made safe to show: one line, no invisible characters, no secrets, cut. */
export function cleanText(text: unknown, max: number): string {
  const first = cleanLine(text, OUTSIDE_TEXT_MAX)
  return cleanLine(redactHomePaths(redactSecrets(first).text).text, max)
}

const ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"' }

/**
 * Stored finding text carries the escaping GitHub's Markdown needs (a backslash before punctuation, `&lt;`, `&gt;`,
 * `&amp;`, `&quot;`). The window shows text, not Markdown, so the escaping is undone once for display; the result is
 * only ever drawn as a text node.
 */
export function unescapeMarkdown(text: string): string {
  return text
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/&(lt|gt|amp|quot);/g, (_all, name: string) => ENTITIES[name] ?? '')
}

/** The longest finding title a terminal shows. */
export const SHOWN_TITLE_MAX = 300

/** A finding's stored title as text for a terminal or a page that shows text: GitHub's escaping undone once, then cleaned. Never for anything written to GitHub. */
export function plainTitle(title: string): string {
  return cleanText(unescapeMarkdown(title), SHOWN_TITLE_MAX)
}

/** A finding's text split at its first line: that line cleaned and cut to `max`, then the rest of the text trimmed. The Markdown escaping in it is undone for display. */
export function splitFirstLine(text: string, max: number): { first: string; rest: string } {
  const plain = unescapeMarkdown(text)
  const at = plain.indexOf('\n')
  return at < 0
    ? { first: cleanText(plain, max), rest: '' }
    : { first: cleanText(plain.slice(0, at), max), rest: plain.slice(at + 1).trim() }
}

/**
 * The address of a pull request on GitHub, built from the stored repository and number only; null when
 * either is not a plain `owner/name` and a positive whole number.
 */
export function pullRequestLink(repo: string | null, number: number | null): string | null {
  if (repo === null || number === null) return null
  if (!isPlainRepo(repo) || !Number.isSafeInteger(number) || number < 1) return null
  return pullRequestUrl(repo, number)
}

/** A plain `owner/name`: the allowed characters only, and neither part is `.` or `..`. */
export function isPlainRepo(repo: string): boolean {
  return REPO.test(repo) && !repo.split('/').some((part) => part === '.' || part === '..')
}

/** A stored repository made safe to show: as stored when it is a plain `owner/name`, else cleaned like any outside text. */
function cleanRepo(repo: string | null): string | null {
  if (repo === null) return null
  return isPlainRepo(repo) ? repo : cleanText(repo, LIMITS.repo)
}

// ---------------------------------------------------------------------------------------------
// health

export type HealthInput = {
  state: WatchState
  /** Who holds the lock of a running service, as the lock file reports it. */
  lock: { held: false } | { held: true; pid: number }
  /** The jobs in the states `reviewing`, `queued`, `backlog` and `failed` (others are ignored). */
  jobs: readonly QueuedJob[]
  /** Reviews started today (claimed), in the owner's time zone. */
  reviewsToday: number
  /** Pass rows that include today's (older ones are ignored). */
  usage: readonly StoredPassUsage[]
  /** How many reviews ended in failure in the last 24 hours (dry runs left out). */
  failedLastDay: number
  zone: string
  now: number
  /** The settings that hold reviews by the clock or the day's count; absent means neither is set. */
  schedule?: { quietHours: QuietHours | null; dailyCap: number | null; reviewsAtOnce?: number }
}

export type HealthView = {
  service: { running: boolean; pid: number | null }
  /** `reviews_at_once`, only when it is 2 or more. */
  places?: number
  /** When the last watch pass ran (ms); null before any. */
  lastCheckAt: number | null
  /** What went wrong in the last watch pass (a rate limit, a sign-in that GitHub refused, no network), in PRowlet's own sentence, and when; null when the last pass worked. */
  lastFailure: { sentence: string; at: number; kind: WatchFailure['kind'] } | null
  /** When the oldest review now running was claimed (ms); null when none is running. */
  reviewingSince: number | null
  /** Reviewing is paused: by the owner, or by PRowlet because the usage limit kept coming back. */
  paused: { by: 'you' | 'prowlet'; since: number | null } | null
  /** An administrator switched Claude off for the account. */
  adminSwitchedOff: boolean
  /** Reviews are held after failing in a row; `until` is null while the next review is the test. */
  breaker: { until: number | null } | null
  /** Reviews wait for the Claude usage limit to end; `nextCheck` and `checking` say when Claude is asked meanwhile. */
  usageLimit: ({ until: number } & WaitCheck) | null
  /** Reviews wait out a rate-limit throttle. */
  throttle: { until: number } | null
  /** Background checks wait for GitHub requests to come back; only while a service is running. */
  reserve: StoredReserve | null
  /** No review starts until the quiet hours end. */
  quietHours: { until: number } | null
  /** Today's reviews reached `max_reviews_per_day`; the next one starts after midnight. */
  dailyCap: { cap: number } | null
  /** The service stopped while a review was running. */
  interrupted: boolean
  /** `failed` counts every job still in the failed state, however old. */
  queue: { reviewing: number; queued: number; backlog: number; failed: number }
  /** How many reviews ended in failure in the last 24 hours: the count of the window's Failed list, which is what is told. */
  failedLastDay: number
  /** The zone the owner's days are counted in (`schedule.time_zone`); the window shows every time in it. */
  zone: string
  today: {
    reviews: number
    attempts: number
    outputTokens: number | null
    costUsd: number | null
    /** Some figure was not reported or is partial. */
    partial: boolean
  }
}

/** The failures as a line that counts the queue ends: nothing when there is none. */
export const failedWords = ({ failedLastDay }: Pick<HealthView, 'failedLastDay'>): string =>
  failedLastDay === 0 ? '' : ` · ${failedLastDay} failed in the last 24 h`

const countState = (jobs: readonly QueuedJob[], state: QueueState): number =>
  jobs.filter((j) => j.state === state).length

export function healthView(input: HealthInput): HealthView {
  const { state, lock, jobs, now } = input
  const day = localDay(now, input.zone)
  const attempts = attemptsOf(input.usage).filter((a) => localDay(a.at, input.zone) === day)
  const used = totalsOf(attempts)
  const breaker = readBreaker(state.breaker)
  const usageLimit = state.usageLimit
  const queue = {
    reviewing: countState(jobs, 'reviewing'),
    queued: countState(jobs, 'queued'),
    backlog: countState(jobs, 'backlog'),
    failed: countState(jobs, 'failed'),
  }
  const cap = input.schedule?.dailyCap ?? null
  const places = reviewPlaces(input.schedule ?? {})
  const quietEnd = quietUntil(now, input.schedule?.quietHours ?? null, input.zone)
  return {
    service: { running: lock.held, pid: lock.held ? lock.pid : null },
    zone: input.zone,
    ...(places > 1 ? { places } : {}),
    lastCheckAt: state.lastPassAt,
    lastFailure:
      state.lastFailure === null
        ? null
        : {
            sentence: watchFailureDetail(state.lastFailure),
            at: state.lastFailure.at,
            kind: state.lastFailure.kind,
          },
    reviewingSince: jobs
      .filter((j) => j.state === 'reviewing')
      .reduce<number | null>(
        (oldest, j) => (oldest === null ? j.updatedAt : Math.min(oldest, j.updatedAt)),
        null,
      ),
    paused: state.paused
      ? { by: state.pausedFor === 'usage-limit' ? 'prowlet' : 'you', since: state.pausedAt }
      : null,
    adminSwitchedOff: state.adminPause !== null,
    breaker: breaker.raised ? { until: breakerHold(breaker, now) } : null,
    usageLimit: waitInForce(usageLimit, now)
      ? {
          until: usageLimit.until,
          // only a running service asks, and none does while reviews are paused
          ...(lock.held && !state.paused
            ? waitCheck(usageLimit, now, {
                reviewing: queue.reviewing > 0,
                quietUntil: (at) => quietUntil(at, input.schedule?.quietHours ?? null, input.zone),
              })
            : {}),
        }
      : null,
    throttle:
      state.throttle !== null && state.throttle.until > now
        ? { until: state.throttle.until }
        : null,
    reserve: lock.held ? readStoredReserve(state.requestReserve, now) : null,
    quietHours: quietEnd === null ? null : { until: quietEnd },
    dailyCap: cap !== null && input.reviewsToday >= cap ? { cap } : null,
    interrupted: !lock.held && queue.reviewing > 0,
    queue,
    failedLastDay: input.failedLastDay,
    today: {
      reviews: input.reviewsToday,
      attempts: used.attempts,
      outputTokens: used.outputTokens,
      costUsd: used.costUsd,
      partial: used.unreportedPasses > 0 || used.partialPasses > 0,
    },
  }
}

/** The store reads `readHealth` makes. */
export type HealthStore = Pick<
  WatchStore,
  'getState' | 'listJobs' | 'reviewsOn' | 'listUsage' | 'countNotificationsSince'
>

/** `healthView` over what the store holds: the one place that decides which rows health is made from. */
export function readHealth(
  store: HealthStore,
  lock: HealthInput['lock'],
  zone: string,
  now: number,
  schedule?: HealthInput['schedule'],
): HealthView {
  return healthView({
    state: store.getState(),
    lock,
    jobs: store.listJobs(['queued', 'backlog', 'reviewing', 'failed']),
    reviewsToday: store.reviewsOn(localDay(now, zone)),
    usage: store.listUsage(now - 2 * DAY_MS),
    failedLastDay: store.countNotificationsSince(now - HOME_WINDOW_MS).failed,
    zone,
    now,
    ...(schedule === undefined ? {} : { schedule }),
  })
}

// ---------------------------------------------------------------------------------------------
// where a review stands

/** What the place in line of a queued review is worked out from. */
export type QueueLine = Pick<WatchState, 'login' | 'followUpReadyAt' | 'ownHeldSince'> &
  Partial<Pick<WatchState, 'bigWait' | 'restWait'>> & {
    /** `reviews_at_once` of a running service; absent means 1. */
    places?: number
  }

/**
 * A pull request's review right now: waiting in the queue (`place` is its turn, 1 for the next one claimed) or being
 * reviewed. A pull request with neither has none (null).
 */
export type ReviewNow =
  | {
      state: 'queued'
      place: number
      held?: 'paused' | 'usage_limit'
      /** Whole minutes left before a first review whose head has not stood still yet may start; absent when it is not waiting. */
      waitMinutes?: number
      /** The owner's own pull request, which gives way to every colleague's. */
      own?: true
      /** With two or more places: why it cannot start beside the reviews under way. */
      waits?: WaitsFor
    }
  | { state: 'reviewing' }

/** Why a queued review is not starting: reviews are paused, or the Claude usage limit has not reset; null when nothing holds them. */
export function reviewHold(state: WatchState, now: number): 'paused' | 'usage_limit' | null {
  if (state.paused) return 'paused'
  const limit = state.usageLimit
  return limit !== null && !limit.cleared && limit.until > now ? 'usage_limit' : null
}

/** The queued jobs in the order the store claims them: jobs that never failed first (the owner's asks ahead), then the ones that failed, the one that failed longest ago first, then oldest first. */
export function claimOrder(jobs: readonly QueuedJob[]): QueuedJob[] {
  return jobs
    .filter((j) => j.state === 'queued')
    .sort(
      (a, b) =>
        Number(a.lastFailedAt !== null) - Number(b.lastFailedAt !== null) ||
        (a.lastFailedAt ?? 0) - (b.lastFailedAt ?? 0) ||
        Number(b.promoted) - Number(a.promoted) ||
        a.createdAt - b.createdAt ||
        a.id - b.id,
    )
}

/**
 * The review of one pull request from the jobs, which may be any list that holds every queued and reviewing job:
 * a job being reviewed wins over a queued one. The place counts the queued jobs claimed before this one, in the
 * store's claim order: jobs that never failed first (the ones the owner asked for ahead of the rest), then the ones
 * that failed, the one that failed longest ago first, then oldest first (`claimOrder`).
 */
export function reviewNow(
  jobs: readonly QueuedJob[],
  repo: string,
  number: number,
  held: 'paused' | 'usage_limit' | null = null,
  /** The queued first reviews still waiting for their head to stand still, with the time each may start, and the time now. */
  wait?: { until: ReadonlyMap<number, number>; now: number },
  /** What says which jobs are the owner's own and give way; without it none does. */
  state?: QueueLine,
): ReviewNow | null {
  if (jobs.some((j) => j.state === 'reviewing' && j.repo === repo && j.number === number)) {
    return { state: 'reviewing' }
  }
  // jobs still waiting for their head to stand still come after the ready ones: they are not claimed in their turn
  const queued = turnOrder(
    claimOrder(jobs),
    state ?? { login: null, followUpReadyAt: null, ownHeldSince: {} },
    wait?.until ?? new Map(),
    wait?.now ?? 0,
  )
  const at = queued.findIndex((j) => j.repo === repo && j.number === number)
  if (at < 0) return null
  const readyAt = wait?.until.get(queued[at]?.id ?? -1)
  const facts = waitingFacts(queued[at] as QueuedJob, jobs, {
    login: state?.login ?? null,
    bigWait: state?.bigWait ?? null,
    restWait: state?.restWait ?? [],
    places: state?.places ?? 1,
  })
  return {
    state: 'queued',
    place: at + 1,
    ...(facts.own ? { own: true as const } : {}),
    ...(facts.waits === undefined ? {} : { waits: facts.waits }),
    ...(held === null ? {} : { held }),
    ...(readyAt === undefined || wait === undefined
      ? {}
      : { waitMinutes: minutesLeft(readyAt, wait.now) }),
  }
}

// ---------------------------------------------------------------------------------------------
// inbox

export type InboxItem = {
  /** On a row of the owner's own unposted reviews: whether a review of it is posted. */
  own?: OwnMode
  /** The notification row's id; stable for as long as the row is kept. */
  id: number
  /** The job whose review wrote the row; null for a notice with none. Not part of `/api/inbox`. */
  jobId: number | null
  kind: NotifyKind
  /** The repository name as stored (cleaned when it is not a plain `owner/name`); null for a notice about PRowlet itself. */
  repo: string | null
  number: number | null
  /** The pull request's title, cleaned: outside text. For a notice about PRowlet, its fixed title. */
  title: string
  /** Why it needs you, or what happened: PRowlet's own sentence; null when it has none. */
  why: string | null
  counts: FindingCounts | null
  /** The words for a pull request left for the owner, when `[notify] headline` gives it its own; absent otherwise. */
  headline?: string
  /** When it began waiting (or, under recent, when it ended), in ms since the epoch. */
  at: number
  /** When PRowlet recorded it, in ms: `at` is later when the notification could not go out at once. Not part of `/api/inbox`. */
  raisedAt: number
  ageMs: number
  /** `https://github.com/<owner>/<repo>/pull/<number>`, built from `repo` and `number`; null when there is no pull request. */
  url: string | null
  /** The pull request's review right now (queued, with its place, or reviewing); null when none is. */
  review: ReviewNow | null
}

/** The most of the owner's own unposted reviews a view lists. */
export const OWN_REVIEWS_MAX = 20
/** What a row of one says where a notice says what happened. */
export const OWN_UNPOSTED_HEADLINE = 'Reviewed, not posted'

/** "2 findings", "No findings"; null when the job does not say. */
export const ownFindingWords = (findings: number | null): string | null =>
  findings === null
    ? null
    : findings === 0
      ? 'No findings'
      : `${findings} ${findings === 1 ? 'finding' : 'findings'}`

export type InboxInput = {
  /** The owner's own reviews that sent nothing to GitHub (`listOwnReviews`, one past the most listed). */
  own?: readonly OwnReview[]
  /** Whether a review of the owner's own pull request in this repository is posted; absent when the caller has no settings. */
  ownPosts?: (repo: string) => boolean
  /** The newest notification rows, in any order (`listRecent(INBOX_ROWS)`): `recent` reads them. */
  notifications: readonly StoredNotification[]
  /**
   * The candidate waiting rows, newest first, asked for with one more than the limit
   * (`listInboxCandidates(INBOX_CANDIDATE_LIMIT + 1)`): the newest `INBOX_CANDIDATE_LIMIT` are looked at, and a row
   * past them only says that older ones exist. `isWaiting` still decides.
   */
  waiting: readonly StoredNotification[]
  /** What can supersede the candidates, however many newer rows exist (`listSupersedingNotifications(waiting)`). */
  superseding: readonly StoredNotification[]
  /** Jobs that are `queued`, `reviewing` or `backlog`; any other state is ignored. */
  jobs: readonly QueuedJob[]
  state: WatchState
  now: number
  /** The queued first reviews still waiting for their head to stand still, by job id, with the time each may start; absent when the caller has none. */
  firstWaits?: ReadonlyMap<number, number>
  /** `[notify] headline`; absent means the default. */
  headline?: HeadlineStyle
  /** What Home reads beyond the lists; absent in a caller that has none (every figure then counts nothing). */
  home?: HomeSource
}

/** The records behind Home's numbers (`readInbox` reads them with bounded queries). */
export type HomeSource = {
  zone: string
  /** When requests were found in the last day; jobs that entered as backlog (the first start's listing) are left out. */
  arrivedAt: readonly number[]
  /** The reviews finished in the last day, dry runs left out. */
  reviewed: readonly { at: number; waitMs: number | null }[]
  outcomes24h: NotificationCounts
  /** The newest finished reviews of each kind in the last day, from the same rows `outcomes24h` counts (`HOME_FINISHED_ROWS` of each). */
  finished: Record<
    'posted' | 'requested' | 'approved' | 'no_findings' | 'failed',
    readonly StoredNotification[]
  >
  /** Finished reviews in the last day by repository. */
  finishedByRepo: readonly { repo: string; n: number }[]
  /** The repositories the settings name, listed even when nothing is waiting or finished there. */
  watched: readonly string[]
  today: NotificationCounts
  /** The reviews that ended since the owner's day began, one per review. */
  endedToday: NotificationCounts
  dailyCap: number | null
  /** Who wrote a pull request, from its newest job; asked for the rows Home lists only. */
  authorOf: (repo: string, number: number) => string | null
  /** The times and costs of the jobs behind the rows, read for all of them at once; absent means none is known. */
  runsOf?: (jobIds: readonly number[]) => ReviewRunFacts
}

export const NO_NOTIFICATIONS: NotificationCounts = {
  draft_ready: 0,
  needs_you: 0,
  no_findings: 0,
  approved: 0,
  posted: 0,
  requested: 0,
  failed: 0,
}

export type InboxView = {
  version: typeof INBOX_VERSION
  generatedAt: number
  counts: {
    needsYou: number
    /** Items not listed: their pull request moved on, or a newer notice for the same condition stands. */
    superseded: number
    /**
     * The part of `superseded` that a newer commit or a newer review replaced. A condition raised twice shows once and
     * is not counted here: nothing replaced it.
     */
    replaced: number
  }
  /** More candidates than `INBOX_CANDIDATE_LIMIT` exist: the oldest are not looked at, so not shown. */
  truncated: boolean
  /** More finished reviews than `RECENT_MAX` fall in the last day: the older ones are not listed. */
  recentTruncated: boolean
  needsYou: InboxItem[]
  recent: InboxItem[]
  /**
   * The owner's own pull requests whose newest review was not posted, newest first, whether or not a notice was raised;
   * they count for nothing. Absent when there is none. Its items have a negative id: no command dismisses one.
   */
  own?: InboxItem[]
  /** More than `OWN_REVIEWS_MAX` exist; absent otherwise. */
  ownTruncated?: true
  health: HealthView
  /** What Home shows beyond the lists: the five numbers, growth, the chart, true counts and the groups. */
  home: HomeView
}

const stamp = (n: StoredNotification): number => n.notifiedAt ?? n.createdAt

const homeWaits = ({ own, waits }: { own: boolean; waits?: WaitsFor }) => ({
  ...(own ? { own: true as const } : {}),
  ...(waits === undefined ? {} : { waits }),
})

/** One notification as an inbox item; `jobs` and `held` add the pull request's review state. */
export function itemOf(
  n: StoredNotification,
  now: number,
  jobs: readonly QueuedJob[] = [],
  held: 'paused' | 'usage_limit' | null = null,
  firstWaits?: ReadonlyMap<number, number>,
  style: HeadlineStyle = DEFAULT_HEADLINE_STYLE,
  state?: QueueLine,
): InboxItem {
  const at = stamp(n)
  const why =
    n.summary === null || n.summary === '' ? null : cleanText(n.summary, MAX_SUMMARY_CHARS)
  const own = heldHeadline(style, {
    kind: n.kind,
    summary: why,
    pull: n.repo !== null && n.number !== null,
    draft: n.reviewId !== null,
  })
  return {
    id: n.id,
    jobId: n.jobId,
    kind: n.kind,
    repo: cleanRepo(n.repo),
    number: n.number,
    title: cleanText(n.title, LIMITS.prTitle),
    why,
    ...(own === null ? {} : { headline: own }),
    counts: n.counts,
    at,
    raisedAt: n.createdAt,
    ageMs: Math.max(0, now - at),
    url: pullRequestLink(n.repo, n.number),
    review:
      n.repo === null || n.number === null
        ? null
        : reviewNow(
            jobs,
            n.repo,
            n.number,
            held,
            firstWaits === undefined ? undefined : { until: firstWaits, now },
            state,
          ),
  }
}

/** Newest first; the row id breaks a tie. */
const newestFirst = (a: StoredNotification, b: StoredNotification): number =>
  stamp(b) - stamp(a) || b.id - a.id

const samePull = (a: StoredNotification, b: StoredNotification): boolean =>
  a.repo !== null && a.repo === b.repo && a.number === b.number

/**
 * A waiting item is still waiting when it has not been touched since it was sent (`lastTouchedAt` is null
 * or earlier). A dry run's row is never waiting. The service writes `lastTouchedAt` when it checks an item:
 * at its 4-hour reminder, then by its touch sweep (hourly for a day after it was sent, then every 6 hours).
 */
function isWaiting(n: StoredNotification, state: WatchState): boolean {
  if (n.dry || !WAITING_KINDS.includes(n.kind) || isIdleOwnNotice(n)) return false
  if (conditionKey(n) !== null) return conditionStands(n, state)
  return n.lastTouchedAt === null || n.lastTouchedAt < stamp(n)
}

/**
 * The pull request moved on after the item: a later notice about it for another head, a later item that
 * waits on the owner, a later review result (approved, no findings, a Comment posted), or a job queued or being reviewed later for another head (a backlog entry
 * is not a review on its way, so it replaces nothing). The store alone says so; whether the
 * owner handled the item or GitHub closed the pull request is known once one of the service's checks (the
 * 4-hour reminder or the touch sweep) found it touched.
 */
function isSuperseded(
  n: StoredNotification,
  all: readonly StoredNotification[],
  jobs: readonly QueuedJob[],
): boolean {
  if (n.repo === null || n.number === null) return false
  const later = all.some(
    (m) =>
      m.id > n.id &&
      !m.dry &&
      m.kind !== 'reminder' &&
      samePull(n, m) &&
      (WAITING_KINDS.includes(m.kind) ||
        RESULT_KINDS.includes(m.kind) ||
        (m.headSha !== null && m.headSha !== n.headSha)),
  )
  if (later) return true
  return jobs.some(
    (j) =>
      j.repo === n.repo &&
      j.number === n.number &&
      j.headSha !== n.headSha &&
      j.createdAt > stamp(n) &&
      (j.state === 'queued' || j.state === 'reviewing'),
  )
}

/**
 * A condition raised twice before the service marked the first notice touched leaves two standing rows
 * for the same thing; the newest one stays. `rows` is newest first.
 */
function dropRepeatedConditions(rows: readonly StoredNotification[]): StoredNotification[] {
  const seen = new Set<string>()
  return rows.filter((n) => {
    const key = conditionKey(n)
    if (key === null) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The finished reviews Home lists, each as the pull request's review stands now. */
function finishedOf(
  source: HomeSource | undefined,
  now: number,
  jobs: readonly QueuedJob[],
  hold: 'paused' | 'usage_limit' | null,
  state: WatchState,
  figuresOf: FiguresOf,
  firstWaits?: ReadonlyMap<number, number>,
): FinishedLists {
  const rows = (kind: keyof NonNullable<HomeSource>['finished']): HomeFinished[] =>
    (source?.finished[kind] ?? []).slice(0, HOME_FINISHED_ROWS).map((n) => {
      const item = itemOf(n, now, jobs, hold, firstWaits, undefined, state)
      return {
        id: item.id,
        kind: item.kind,
        repo: item.repo,
        number: item.number,
        title: item.title,
        why: item.why,
        counts: item.counts,
        at: item.at,
        url: item.url,
        review: item.review,
        ...figuresOf(item.jobId, item.raisedAt),
      }
    })
  return {
    commented: rows('posted'),
    requested: rows('requested'),
    approved: rows('approved'),
    noFindings: rows('no_findings'),
    failed: rows('failed'),
  }
}

function ownItem(
  r: OwnReview,
  now: number,
  jobs: readonly QueuedJob[],
  hold: 'paused' | 'usage_limit' | null,
  state: QueueLine,
  firstWaits?: ReadonlyMap<number, number>,
): InboxItem {
  const repo = cleanRepo(r.repo) ?? r.repo
  return {
    id: -r.jobId,
    jobId: r.jobId,
    kind: 'no_findings',
    repo,
    number: r.number,
    title: cleanText(r.title, LIMITS.prTitle),
    why: ownFindingWords(r.findings),
    counts: null,
    headline: OWN_UNPOSTED_HEADLINE,
    at: r.at,
    raisedAt: r.at,
    ageMs: Math.max(0, now - r.at),
    url: pullRequestLink(r.repo, r.number),
    review: reviewNow(
      jobs,
      r.repo,
      r.number,
      hold,
      firstWaits === undefined ? undefined : { until: firstWaits, now },
      state,
    ),
  }
}

export function inboxView(input: InboxInput, health: HealthView): InboxView {
  const { notifications, jobs, state, now } = input
  const hold = reviewHold(state, now)
  const firstWaits = input.firstWaits
  const waiting = input.waiting
    .slice(0, INBOX_CANDIDATE_LIMIT)
    .filter((n) => isWaiting(n, state))
    .sort(newestFirst)
  const deduped = dropRepeatedConditions(waiting)
  const live = deduped.filter((n) => !isSuperseded(n, input.superseding, jobs))
  const recentAll = notifications
    .filter((n) => !n.dry && RECENT_KINDS.includes(n.kind) && now - stamp(n) <= RECENT_WINDOW_MS)
    .sort(newestFirst)
  const recent = recentAll.slice(0, RECENT_MAX)
  const source = input.home
  // a stopped service reads nothing, so nothing waits for its places
  const line = { ...state, places: health.service.running ? (health.places ?? 1) : 1 }
  const own = (input.own ?? []).slice(0, OWN_REVIEWS_MAX).map((r) => ({
    ...ownItem(r, now, jobs, hold, line, firstWaits),
    ...(input.ownPosts === undefined
      ? {}
      : { own: input.ownPosts(r.repo) ? ('post' as const) : ('private' as const) }),
  }))
  const needsYou = live.map((n) => itemOf(n, now, jobs, hold, firstWaits, input.headline, line))
  const queued = turnOrder(claimOrder(jobs), state, firstWaits ?? new Map(), now)
  const reviewing = jobs.filter((j) => j.state === 'reviewing')
  // every row's figures from one read: the jobs behind the waiting items, the finished rows, the line and the owner's own
  const shownJobs = [
    ...listedJobIds(needsYou),
    ...Object.values(source?.finished ?? {}).flatMap((rows) =>
      rows.slice(0, HOME_FINISHED_ROWS).map((n) => n.jobId),
    ),
    ...(input.own ?? []).slice(0, OWN_REVIEWS_MAX).map((r) => r.jobId),
    ...[...reviewing, ...queued.slice(0, NEXT_JOBS)].map((j) => j.id),
  ].filter((id): id is number => id !== null)
  const figuresOf = figuresFrom(source?.runsOf?.(shownJobs) ?? { jobs: [], usage: [] }, now)
  const homeJob = (j: QueuedJob): HomeJob => ({
    repo: cleanRepo(j.repo) ?? j.repo,
    number: j.number,
    title: cleanText(j.title, LIMITS.prTitle),
    at: j.state === 'reviewing' ? j.updatedAt : waitingSince(j),
    url: pullRequestLink(j.repo, j.number),
    ...(j.state === 'queued' ? homeWaits(waitingFacts(j, jobs, line)) : {}),
    ...figuresOf(j.id),
  })
  const home = homeView({
    now,
    zone: source?.zone ?? 'UTC',
    needsYou,
    queuedAt: queued.map(waitingSince),
    backlog: jobs.filter((j) => j.state === 'backlog').length,
    reviewing: reviewing.map(homeJob),
    next: queued.slice(0, NEXT_JOBS).map(homeJob),
    nextMore: Math.max(0, queued.length - NEXT_JOBS),
    arrivedAt: source?.arrivedAt ?? [],
    reviewed: source?.reviewed ?? [],
    outcomes24h: source?.outcomes24h ?? NO_NOTIFICATIONS,
    finished: finishedOf(source, now, jobs, hold, state, figuresOf, input.firstWaits),
    finishedByRepo: (source?.finishedByRepo ?? []).map((r) => ({
      repo: cleanRepo(r.repo) ?? r.repo,
      n: r.n,
    })),
    watched: source?.watched ?? [],
    today: source?.today ?? NO_NOTIFICATIONS,
    endedToday: source?.endedToday ?? NO_NOTIFICATIONS,
    cost: {
      reviews: health.today.reviews,
      costUsd: health.today.costUsd,
      partial: health.today.partial,
    },
    dailyCap: source?.dailyCap ?? null,
    figuresOf,
    authorOf: (repo, number) => {
      const author = source?.authorOf(repo, number) ?? null
      return author === null ? null : cleanText(author, LIMITS.repo)
    },
  })
  return {
    version: INBOX_VERSION,
    generatedAt: now,
    counts: {
      needsYou: live.length,
      superseded: waiting.length - live.length,
      replaced: deduped.length - live.length,
    },
    truncated: input.waiting.length > INBOX_CANDIDATE_LIMIT,
    recentTruncated: recentAll.length > RECENT_MAX,
    ...(own.length === 0
      ? {}
      : { own: own.map((item) => ({ ...item, ...figuresOf(item.jobId) })) }),
    ...((input.own?.length ?? 0) > OWN_REVIEWS_MAX ? { ownTruncated: true as const } : {}),
    needsYou,
    recent: recent.map((n) => itemOf(n, now, jobs, hold, firstWaits, input.headline, line)),
    health,
    home,
  }
}

/** The store reads `readInbox` makes. */
export type InboxStore = HealthStore &
  Pick<
    WatchStore,
    | 'listRecent'
    | 'listInboxCandidates'
    | 'listOwnReviews'
    | 'listSupersedingNotifications'
    | 'listArrivals'
    | 'listFinishedReviews'
    | 'countNotificationsSince'
    | 'countReviewsEndedSince'
    | 'countFinishedByRepoSince'
    | 'listNotificationsOfKindSince'
    | 'listPullJobs'
    | 'listReviewRuns'
  >

/** Home's figures look back this far (the tab counts, the median wait and the chart's data). */
export const HOME_WINDOW_MS = DAY_MS

/** `inboxView` over what the store holds: `prowlet inbox` and the local API both read the inbox through here. */
export function readInbox(
  store: InboxStore,
  lock: HealthInput['lock'],
  zone: string,
  now: number,
  /** The owner's daily review cap (`schedule.daily_cap`); null for none. */
  dailyCap: number | null = null,
  /** The newest `INBOX_ROWS` notification rows when the caller has read them already. */
  rows: readonly StoredNotification[] = store.listRecent(INBOX_ROWS),
  /** The repositories the settings name (`owner/name`), so the sidebar lists them even when they are quiet. */
  watched: readonly string[] = [],
  /** The queued first reviews still waiting for their head to stand still (`firstReviewWaits`), by job id. */
  firstWaits?: ReadonlyMap<number, number>,
  /** `schedule.quiet_hours`, so the health block says when they hold reviews. */
  quietHours: QuietHours | null = null,
  /** `[notify] headline`; absent means the default. */
  headline?: HeadlineStyle,
  /** `ownPostsOf` the settings; absent leaves the owner's own rows without it. */
  ownPosts?: (repo: string) => boolean,
  /** `schedule.reviews_at_once`; absent means 1. */
  reviewsAtOnce = 1,
): InboxView {
  const health = readHealth(store, lock, zone, now, { quietHours, dailyCap, reviewsAtOnce })
  const waiting = store.listInboxCandidates(INBOX_CANDIDATE_LIMIT + 1)
  const state = store.getState()
  const dayStart = startOfLocalDay(now, zone)
  return inboxView(
    {
      notifications: rows,
      waiting,
      superseding: store.listSupersedingNotifications(waiting),
      jobs: store.listJobs(['queued', 'backlog', 'reviewing']),
      ...(state.login === null
        ? {}
        : { own: store.listOwnReviews(state.login, OWN_REVIEWS_MAX + 1) }),
      state,
      now,
      ...(firstWaits === undefined ? {} : { firstWaits }),
      ...(headline === undefined ? {} : { headline }),
      ...(ownPosts === undefined ? {} : { ownPosts }),
      home: {
        zone,
        arrivedAt: store.listArrivals(now - HOME_WINDOW_MS),
        reviewed: store.listFinishedReviews(now - HOME_WINDOW_MS),
        outcomes24h: store.countNotificationsSince(now - HOME_WINDOW_MS),
        finished: {
          posted: store.listNotificationsOfKindSince(
            'posted',
            now - HOME_WINDOW_MS,
            HOME_FINISHED_ROWS,
          ),
          requested: store.listNotificationsOfKindSince(
            'requested',
            now - HOME_WINDOW_MS,
            HOME_FINISHED_ROWS,
          ),
          approved: store.listNotificationsOfKindSince(
            'approved',
            now - HOME_WINDOW_MS,
            HOME_FINISHED_ROWS,
          ),
          no_findings: store.listNotificationsOfKindSince(
            'no_findings',
            now - HOME_WINDOW_MS,
            HOME_FINISHED_ROWS,
          ),
          failed: store.listNotificationsOfKindSince(
            'failed',
            now - HOME_WINDOW_MS,
            HOME_FINISHED_ROWS,
          ),
        },
        finishedByRepo: store.countFinishedByRepoSince(now - HOME_WINDOW_MS),
        watched,
        today: store.countNotificationsSince(dayStart),
        endedToday: store.countReviewsEndedSince(dayStart),
        dailyCap,
        authorOf: (repo, number) => store.listPullJobs(repo, number, 1)[0]?.author ?? null,
        runsOf: (ids) => store.listReviewRuns(ids),
      },
    },
    health,
  )
}

/** An absolute time as ISO 8601 text, the way `prowlet usage --json` writes it. */
const iso = (ms: number): string => new Date(ms).toISOString()
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms))

/** `HealthView` with every absolute time as ISO 8601 text. */
export type HealthDocument = Omit<
  HealthView,
  | 'lastCheckAt'
  | 'lastFailure'
  | 'reviewingSince'
  | 'paused'
  | 'breaker'
  | 'usageLimit'
  | 'throttle'
  | 'reserve'
  | 'quietHours'
> & {
  lastCheckAt: string | null
  lastFailure: { sentence: string; at: string } | null
  reviewingSince: string | null
  paused: { by: 'you' | 'prowlet'; since: string | null } | null
  breaker: { until: string | null } | null
  usageLimit: { until: string; nextCheckAt?: string; checking?: true } | null
  throttle: { until: string } | null
  reserve: (Omit<StoredReserve, 'until'> & { until: string }) | null
  quietHours: { until: string } | null
}

const waitDocument = ({
  until,
  nextCheck,
  checking,
}: NonNullable<HealthView['usageLimit']>): NonNullable<HealthDocument['usageLimit']> => ({
  until: iso(until),
  ...(nextCheck === undefined ? {} : { nextCheckAt: iso(nextCheck) }),
  ...(checking === undefined ? {} : { checking }),
})

export function healthDocument(health: HealthView): HealthDocument {
  return {
    ...health,
    lastCheckAt: isoOrNull(health.lastCheckAt),
    lastFailure:
      health.lastFailure === null
        ? null
        : { sentence: health.lastFailure.sentence, at: iso(health.lastFailure.at) },
    reviewingSince: isoOrNull(health.reviewingSince),
    paused:
      health.paused === null ? null : { ...health.paused, since: isoOrNull(health.paused.since) },
    breaker: health.breaker === null ? null : { until: isoOrNull(health.breaker.until) },
    usageLimit: health.usageLimit === null ? null : waitDocument(health.usageLimit),
    throttle: health.throttle === null ? null : { until: iso(health.throttle.until) },
    reserve:
      health.reserve === null ? null : { ...health.reserve, until: iso(health.reserve.until) },
    quietHours: health.quietHours === null ? null : { until: iso(health.quietHours.until) },
  }
}

/** The document `prowlet inbox --json` prints: the view with every absolute time as ISO 8601 text; `ageMs` stays a number. */
/** An item as `/api/inbox` shows it: the time as ISO 8601 text, and no job. */
type ItemDocument = Omit<InboxItem, 'at' | 'raisedAt' | 'jobId'> & {
  at: string
  /** When an approval that still stands was given: only on such a recent item, and only where the reader asked for it. */
  approvedAt?: string
}

export type InboxDocument = Omit<
  InboxView,
  'generatedAt' | 'needsYou' | 'recent' | 'own' | 'health' | 'home'
> & {
  generatedAt: string
  home: HomeDocument
  needsYou: ItemDocument[]
  recent: ItemDocument[]
  own?: ItemDocument[]
  health: HealthDocument
}

/**
 * The recent approvals that still stand, each with the time it was given. That is when its notification was raised, not
 * when it went out: one that could not be sent goes out later, and the approval is then no news. The menu bar and the
 * window both say "just approved" from this.
 */
export function standingApprovals(
  view: InboxView,
  isSettled: (jobId: number) => boolean,
): ReadonlyMap<number, number> {
  const standing = view.recent.filter(
    (item) => item.kind === 'approved' && (item.jobId === null || !isSettled(item.jobId)),
  )
  // a head approved again after its first approval was dismissed has two notices on one job: only the newer stands
  const newest = new Map<number, number>()
  for (const { id, jobId } of standing) {
    if (jobId !== null) newest.set(jobId, Math.max(id, newest.get(jobId) ?? id))
  }
  return new Map(
    standing
      .filter(({ id, jobId }) => jobId === null || newest.get(jobId) === id)
      .map((item) => [item.id, item.raisedAt]),
  )
}

/** A job's title as the Usage attempts show it. */
export const shownTitle = (title: string): string => cleanText(title, LIMITS.prTitle)

const recentDocument =
  (approvals: ReadonlyMap<number, number>) =>
  (i: InboxItem): ItemDocument => {
    const at = approvals.get(i.id)
    return at === undefined ? itemDocument(i) : { ...itemDocument(i), approvedAt: iso(at) }
  }

const itemDocument = (i: InboxItem): ItemDocument => ({
  id: i.id,
  kind: i.kind,
  repo: i.repo,
  number: i.number,
  title: i.title,
  why: i.why,
  ...(i.headline === undefined ? {} : { headline: i.headline }),
  counts: i.counts,
  at: iso(i.at),
  ageMs: i.ageMs,
  url: i.url,
  review: i.review,
  ...(i.own === undefined ? {} : { own: i.own }),
})

export function inboxDocument(
  view: InboxView,
  approvals: ReadonlyMap<number, number> = new Map(),
): InboxDocument {
  const { own, ...rest } = view
  return {
    ...rest,
    generatedAt: iso(view.generatedAt),
    needsYou: view.needsYou.map(itemDocument),
    recent: view.recent.map(recentDocument(approvals)),
    ...(own === undefined ? {} : { own: own.map(itemDocument) }),
    health: healthDocument(view.health),
    home: homeDocument(view.home),
  }
}

// ---------------------------------------------------------------------------------------------
// one pull request

export type PullInput = {
  repo: string
  number: number
  notifications: readonly StoredNotification[]
  jobs: readonly QueuedJob[]
  /** Every queued and reviewing job of any pull request, for the place in line; `jobs` stands in when absent. */
  queue?: readonly QueuedJob[]
  outcomes: readonly StoredOutcome[]
  events: readonly StoredEvent[]
  state: WatchState
  now: number
  /** The queued first reviews still waiting for their head to stand still (`firstReviewWaits`), by job id, with the time each may start. */
  firstWaits?: ReadonlyMap<number, number>
  /** The findings that hold its approval and the owner's dismissals, from the newest review record; null or absent when there is none. */
  findings?: FindingsView | null
  /** `[notify] headline`; absent means the default. */
  headline?: HeadlineStyle
  /** Given for the owner's own pull request (`ownModeOf`). */
  own?: OwnMode | undefined
  /** `schedule.reviews_at_once`; absent means 1. */
  places?: number
  /** Each job's times and cost (`figuresFrom`); absent means none is known. */
  figuresOf?: FiguresOf
}

export type PullView = {
  repo: string
  number: number
  url: string | null
  /** The owner's own pull request, and whether its review is posted; absent for anybody else's. */
  own?: OwnMode
  /** The newest title any record carries, cleaned. */
  title: string | null
  /** Its review right now: queued (with its place) or being reviewed; null when neither. */
  review: ReviewNow | null
  /** The job states, newest first. */
  jobs: (RowFigures & {
    id: number
    state: QueueState
    headSha: string
    at: number
    failure: string | null
    /** How many times a review of this commit was started. */
    attempts: number
    /** The review that finished it was a dry run: nothing was posted. */
    dry: boolean
    /** How many findings the review that finished it kept, as the job row records it; null until one finished. */
    findings: number | null
    /** How the job was found: by the first-start search or by a notification. */
    source: QueuedJob['source']
  })[]
  /** What the finished reviews did, newest first; `withdrawn` is an approval that PRowlet has since taken back or that no longer stands. */
  outcomes: { kind: StoredOutcome['kind']; headSha: string; at: number; withdrawn: boolean }[]
  /** Notifications about it, newest first; `waiting` is true while one still waits on you. */
  notifications: (InboxItem & { waiting: boolean; commit: string | null; dry: boolean })[]
  /** The history rows about it, newest first. */
  activity: ActivityRow[]
  /** The findings that hold its approval, with their ids, and the ones the owner dismissed; null when it has no review record. */
  findings: FindingsView | null
}

export function pullView(input: PullInput): PullView {
  const { repo, number, now } = input
  const mine = input.notifications
    .filter((n) => n.repo === repo && n.number === number)
    .sort(newestFirst)
  const jobs = input.jobs
    .filter((j) => j.repo === repo && j.number === number)
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
  const newestJob = jobs[0]
  const newestNotification = mine[0]
  return {
    repo,
    number,
    ...(input.own === undefined ? {} : { own: input.own }),
    url: pullRequestLink(repo, number),
    title:
      newestJob !== undefined
        ? cleanText(newestJob.title, LIMITS.prTitle)
        : newestNotification !== undefined
          ? cleanText(newestNotification.title, LIMITS.prTitle)
          : null,
    review: reviewNow(
      input.queue ?? input.jobs,
      repo,
      number,
      reviewHold(input.state, now),
      input.firstWaits === undefined ? undefined : { until: input.firstWaits, now },
      { ...input.state, places: input.places ?? 1 },
    ),
    jobs: jobs.map((j) => ({
      id: j.id,
      state: j.state,
      headSha: j.headSha,
      at: j.updatedAt,
      failure:
        j.state === 'failed' || j.state === 'dropped'
          ? failureSentence(j.failure, isOwnPull(j.author, input.state.login))
          : null,
      attempts: j.attempts,
      dry: j.dry,
      findings: j.findings,
      source: j.source,
      ...(input.figuresOf?.(j.id) ?? NO_FIGURES),
    })),
    outcomes: input.outcomes
      .filter((o) => o.repo === repo && o.number === number)
      .sort((a, b) => b.outcomeAt - a.outcomeAt || b.jobId - a.jobId)
      .map((o) => ({
        kind: o.kind,
        headSha: o.postedHead,
        at: o.outcomeAt,
        withdrawn: o.kind === 'approved' && o.approvalSettled,
      })),
    notifications: mine.map((n) => ({
      ...itemOf(n, now, [], null, undefined, input.headline),
      commit: n.headSha,
      dry: n.dry,
      waiting: isWaiting(n, input.state) && !isSuperseded(n, input.notifications, input.jobs),
    })),
    activity: activityView(
      input.events.filter((e) => e.repo === repo && e.number === number),
      Number.MAX_SAFE_INTEGER,
    ),
    findings: input.findings ?? null,
  }
}

/** The findings of a pull request with every time as ISO 8601 text. */
export type FindingsDocument = Omit<FindingsView, 'holding' | 'gone'> & {
  holding: (Omit<FindingsView['holding'][number], 'dismissed' | 'key'> & {
    dismissed: { reason: string; at: string } | null
  })[]
  gone: (Omit<FindingsView['gone'][number], 'at' | 'key'> & { at: string })[]
}

/** `PullView` with every absolute time as ISO 8601 text. */
export type PullDocument = Omit<
  PullView,
  'jobs' | 'outcomes' | 'notifications' | 'activity' | 'findings'
> & {
  findings: FindingsDocument | null
  jobs: (Omit<PullView['jobs'][number], 'at'> & { at: string })[]
  outcomes: (Omit<PullView['outcomes'][number], 'at'> & { at: string })[]
  notifications: (Omit<PullView['notifications'][number], 'at'> & { at: string })[]
  activity: ActivityDocument[]
}

export function pullDocument(view: PullView): PullDocument {
  const at = <T extends { at: number }>(row: T): Omit<T, 'at'> & { at: string } => ({
    ...row,
    at: iso(row.at),
  })
  return {
    ...view,
    jobs: view.jobs.map(at),
    outcomes: view.outcomes.map(at),
    notifications: view.notifications.map(at),
    activity: view.activity.map(at),
    findings:
      view.findings === null
        ? null
        : {
            head: view.findings.head,
            ...(view.findings.own === true ? { own: true as const } : {}),
            holding: view.findings.holding.map(({ key: _key, dismissed, ...finding }) => ({
              ...finding,
              dismissed: dismissed === null ? null : { ...dismissed, at: iso(dismissed.at) },
            })),
            gone: view.findings.gone.map(({ key: _key, ...entry }) => ({
              ...entry,
              at: iso(entry.at),
            })),
          },
  }
}

// ---------------------------------------------------------------------------------------------
// activity

export type ActivityRow = {
  id: number
  at: number
  /** What kind of thing happened; the window sorts rows into its filter chips by it. */
  kind: EventKind
  repo: string | null
  number: number | null
  headSha: string | null
  /** PRowlet's own sentence. */
  detail: string
}

/**
 * The longest history sentence a reply carries: `cleanText` reads no more of a line, and a pull request's page with its
 * most rows (`PULL_EVENT_ROWS`), each this long, stays under the server's limit for one answer. A review's line says
 * what became of it, its id and why first, so a longer one loses its last details; `prowlet log` prints it whole.
 */
export const HISTORY_DETAIL_MAX = OUTSIDE_TEXT_MAX

/** The newest `limit` history rows, newest first. */
export function activityView(events: readonly StoredEvent[], limit: number): ActivityRow[] {
  return [...events]
    .sort((a, b) => b.at - a.at || b.id - a.id)
    .slice(0, limit)
    .map((e) => ({
      id: e.id,
      at: e.at,
      kind: e.kind,
      repo: e.repo,
      number: e.number,
      headSha: e.headSha,
      detail: cleanText(e.detail, HISTORY_DETAIL_MAX),
    }))
}

export type ActivityDocument = Omit<ActivityRow, 'at'> & { at: string }

export function activityDocument(rows: readonly ActivityRow[]): ActivityDocument[] {
  return rows.map((row) => ({ ...row, at: iso(row.at) }))
}

// ---------------------------------------------------------------------------------------------
// usage

export type UsageView = {
  attempts: UsageAttempt[]
  totals: {
    today: UsageTotals & { attempts: number }
    last7Days: UsageTotals & { attempts: number }
    allTime: UsageTotals & { attempts: number }
  }
}

/** All attempts (newest first) with the sums for today (the owner's calendar day), the last 7 days and all time. */
export function usageView(rows: readonly StoredPassUsage[], zone: string, now: number): UsageView {
  const all = attemptsOf(rows)
  const day = localDay(now, zone)
  return {
    attempts: all,
    totals: {
      today: totalsOf(all.filter((a) => localDay(a.at, zone) === day)),
      last7Days: totalsOf(all.filter((a) => a.at >= now - 7 * DAY_MS)),
      allTime: totalsOf(all),
    },
  }
}

/** One owner-local calendar day of the Usage chart. */
export type UsageDay = {
  /** `YYYY-MM-DD` in the owner's zone. */
  day: string
  attempts: number
  /** Attempts that ran to their end. */
  reviews: number
  outputTokens: number | null
  costUsd: number | null
  /** A figure is missing or understated, or the day is not over. */
  partial: boolean
}

/** The days shown in the cost chart. */
export const USAGE_CHART_DAYS = 30

/** What the Usage screen draws beyond the totals: reviews per period, the cost per local day and the tokens by pass. */
export type UsageExtras = {
  reviews: { today: number; last7Days: number; last30Days: number }
  daily: UsageDay[]
  passes: { pass: string; outputTokens: number }[]
}

/** The start of the oldest day the chart shows: the owner's local midnight `USAGE_CHART_DAYS - 1` days before today's. */
export function usageChartStart(now: number, zone: string): number {
  const noon = startOfLocalDay(now, zone) + DAY_MS / 2
  return startOfLocalDay(noon - (USAGE_CHART_DAYS - 1) * DAY_MS, zone)
}

/**
 * The pass rows of the attempts that began at or after `since`. A row is read from the store by when its pass ended, so
 * a read that starts a day earlier (no attempt runs that long) holds every pass of an attempt that straddles `since`;
 * this keeps the attempt whole or leaves it out, never splits it.
 */
export function attemptsStartingFrom(
  rows: readonly StoredPassUsage[],
  since: number,
): StoredPassUsage[] {
  const started = new Map<string, number>()
  for (const row of rows) {
    const key = `${row.jobId}:${row.attempt}`
    started.set(key, Math.min(started.get(key) ?? row.at, row.at))
  }
  return rows.filter((row) => (started.get(`${row.jobId}:${row.attempt}`) as number) >= since)
}

/**
 * Reviews per period, cost per owner-local day for the last `USAGE_CHART_DAYS` days (oldest first, today last) and the
 * output tokens per pass; all from the pass rows read, which must reach back that many days.
 */
export function usageExtras(
  rows: readonly StoredPassUsage[],
  zone: string,
  now: number,
): UsageExtras {
  const attempts = attemptsOf(rows)
  const today = localDay(now, zone)
  const noon = startOfLocalDay(now, zone) + DAY_MS / 2
  const days: UsageDay[] = []
  for (let back = USAGE_CHART_DAYS - 1; back >= 0; back--) {
    const day = localDay(noon - back * DAY_MS, zone)
    const mine = attempts.filter((a) => localDay(a.at, zone) === day)
    const total = totalsOf(mine)
    days.push({
      day,
      attempts: mine.length,
      reviews: mine.filter((a) => a.outcome === 'done').length,
      outputTokens: total.outputTokens,
      costUsd: mine.length === 0 ? 0 : total.costUsd,
      partial: day === today || mine.some(isPartialAttempt),
    })
  }
  const reviewsIn = (from: number): number =>
    attempts.filter((a) => a.outcome === 'done' && a.at >= from).length
  const byPass = new Map<string, number>()
  for (const row of rows) {
    if (row.outputTokens === null) continue
    const name = cleanText(row.pass, LIMITS.repo)
    byPass.set(name, (byPass.get(name) ?? 0) + row.outputTokens)
  }
  return {
    reviews: {
      today: attempts.filter((a) => a.outcome === 'done' && localDay(a.at, zone) === today).length,
      last7Days: reviewsIn(now - 7 * DAY_MS),
      last30Days: reviewsIn(0),
    },
    daily: days,
    passes: [...byPass]
      .map(([pass, outputTokens]) => ({ pass, outputTokens }))
      .filter((p) => p.outputTokens > 0)
      .sort((a, b) => b.outputTokens - a.outputTokens || a.pass.localeCompare(b.pass)),
  }
}

/** One attempt with its time as ISO 8601 text, as `prowlet usage --json` writes it. */
export type UsageAttemptDocument = Omit<UsageAttempt, 'at' | 'jobId'> & { at: string }

export function usageAttemptDocument({
  jobId: _job,
  ...attempt
}: UsageAttempt): UsageAttemptDocument {
  return { ...attempt, at: iso(attempt.at) }
}

// ---------------------------------------------------------------------------------------------
// settings

const clock = (minute: number): string =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`

/**
 * The settings in force, for the window to show and never to change. Only values the owner wrote or the defaults:
 * a webhook is reported as set or not (its address can carry a secret), and no path or token is in it.
 */
export function settingsDocument(config: ProwletConfig): {
  account: string
  watch: {
    allow: 'list' | 'all'
    safetyNetMinutes: number
    repos: {
      pattern: string
      teams: boolean | null
      approve: boolean | null
      publish: string | null
    }[]
    skipLabels: string[]
    skipAuthors: string[]
  }
  schedule: {
    timeZone: string
    dailyCap: number | null
    quietHours: string | null
    waitForInteractive: boolean
    whenInteractiveUnknown: 'run' | 'wait'
    reviewsAtOnce: number
    reviewBudgetUsd: number | null
    reviewModel: string | null
  }
  notify: { macos: boolean; webhook: boolean; headline: HeadlineStyle }
  clonesMaxGib: number | null
  windowPort: number
  other: string[]
  /** The `config.toml` keys, written as the file writes them, whose value is not the default. */
  changed: string[]
} {
  const { watch, schedule } = config
  const quiet = schedule.quietHours
  return {
    account: cleanText(config.github.account, LIMITS.repo),
    watch: {
      allow: watch.allow,
      safetyNetMinutes: watch.safetyNetMinutes,
      repos: watch.repos.map((r) => ({
        pattern: cleanText(r.pattern, LIMITS.repo),
        teams: r.settings.teams ?? null,
        approve: r.settings.approve ?? null,
        publish: r.settings.publish ?? null,
      })),
      skipLabels: watch.skipLabels.map((label) => cleanText(label, LIMITS.repo)),
      skipAuthors: watch.skipAuthors.map((author) => cleanText(author, LIMITS.repo)),
    },
    schedule: {
      timeZone: cleanText(schedule.timeZone, LIMITS.repo),
      dailyCap: schedule.dailyCap,
      quietHours:
        quiet === null ? null : `${clock(quiet.startMinute)} to ${clock(quiet.endMinute)}`,
      waitForInteractive: schedule.waitForInteractive,
      whenInteractiveUnknown: schedule.whenInteractiveUnknown,
      reviewsAtOnce: reviewPlaces(schedule),
      reviewBudgetUsd: schedule.reviewBudgetUsd,
      reviewModel:
        schedule.reviewModel === null ? null : cleanText(schedule.reviewModel, LIMITS.repo),
    },
    notify: {
      macos: config.notify.macos,
      webhook: config.notify.webhook !== '',
      headline: config.notify.headline,
    },
    clonesMaxGib: config.clones.maxGib,
    windowPort: config.window.port,
    other: [describeLinks(config) ?? [], describeSettings(config)]
      .flat()
      .map((line) => cleanText(line, LIMITS.repo)),
    changed: changedKeys(config),
  }
}

/** The settings the window lists one by one, by `config.toml` key, as plain values to compare with the defaults. */
function listedValues(
  config: Pick<ProwletConfig, 'watch' | 'schedule' | 'notify' | 'clones' | 'window'>,
): Record<string, unknown> {
  const { watch, schedule } = config
  return {
    'watch.allow': watch.allow,
    'watch.safety_net_search_minutes': watch.safetyNetMinutes,
    repos: watch.repos.map((r) => [r.pattern, r.settings]),
    'skip.labels': watch.skipLabels,
    'skip.authors': watch.skipAuthors,
    'schedule.time_zone': schedule.timeZone,
    'schedule.max_reviews_per_day': schedule.dailyCap,
    'schedule.quiet_hours': schedule.quietHours,
    'schedule.wait_for_interactive': schedule.waitForInteractive,
    'schedule.interactive_unknown': schedule.whenInteractiveUnknown,
    'schedule.reviews_at_once': reviewPlaces(schedule),
    'schedule.review_budget_usd': schedule.reviewBudgetUsd,
    'schedule.review_model': schedule.reviewModel,
    'notify.macos': config.notify.macos,
    'notify.webhook': config.notify.webhook !== '',
    'notify.headline': config.notify.headline,
    'clones.max_gib': config.clones.maxGib,
    'window.port': config.window.port,
  }
}

/** The listed keys whose value differs from what an empty `config.toml` gives (the time zone is compared with the zone in force's own default, the system's). */
function changedKeys(config: ProwletConfig): string[] {
  const empty = resolveUnpinnedConfig('', Intl.DateTimeFormat().resolvedOptions().timeZone)
  const mine = listedValues(config)
  if (!empty.ok) return Object.keys(mine)
  const base = listedValues(empty.config)
  return Object.keys(mine).filter((key) => JSON.stringify(mine[key]) !== JSON.stringify(base[key]))
}
