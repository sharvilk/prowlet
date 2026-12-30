// What Home shows beyond the lists: the five numbers, whether the queue is growing, the per-hour chart, the true
// counts of the last day, and Needs you grouped by the reason PRowlet recorded. Pure, like the rest of the views: every
// time is an argument and every figure is made from rows the store holds (see `readInbox` in views.ts for the reads).
//
//   needs-you items ─► groupNeedsYou ─► groups (by worst finding, or by the fixed sentence of the reason)
//   job and review times ─► median wait, per-hour buckets, growth
//   notification counts ─► tab counts (last 24 hours) and "Done today" (the owner's calendar day)

import type { WaitsFor } from './queueWaits.js'
import { engineReason, failureSentence } from './history.js'
import {
  NEEDS_YOU_SUMMARIES,
  SCAN_UNREAD_SUMMARY,
  isUnlistedExtensionSentence,
} from './publication-policy.js'
import type { FindingCounts, NotifyKind } from './notifyEvent.js'
import type { NeedsYouReason } from './publication-types.js'
import type { ReviewNow } from './views.js'
import type { FiguresOf, RowFigures } from './rowFigures.js'
import type { NotificationCounts } from './watch-ports.js'
import { hourStart, localParts } from './zonedTime.js'

const MIN = 60_000
const HOUR = 60 * MIN

/** The part of an inbox item Home groups and lists (an `InboxItem` of views.ts has all of it). */
export type HomeItem = {
  id: number
  kind: NotifyKind
  repo: string | null
  number: number | null
  title: string
  why: string | null
  counts: FindingCounts | null
  at: number
  url: string | null
  /** The job whose review wrote the row, and when the row was recorded: what its figures are read by. */
  jobId: number | null
  raisedAt: number
}

/** The hours the chart shows, the last one the hour in progress. */
export const CHART_HOURS = 11
/** The window "the queue is growing" looks at, in hours. */
export const GROWTH_HOURS = 3
/** Fewest requests in that window before growth is worth saying. */
export const GROWTH_MIN_ARRIVED = 6
/** Requests found must be at least this many times the reviews finished in that window. */
export const GROWTH_RATIO = 2
/** The most rows a group lists; the rest are counted. */
export const GROUP_ROWS = 4
/** Up to so many waiting items Home lists them one by one instead of folded, so then every one of them has a row. */
export const UNFOLDED_ITEMS = 10
const rowsPerGroup = (waiting: number): number =>
  waiting <= UNFOLDED_ITEMS ? UNFOLDED_ITEMS : GROUP_ROWS
/** The most repositories a group's meta line names. */
export const GROUP_REPOS = 3
/** The most queued jobs "next" lists. */
export const NEXT_JOBS = 3

/** The most finished reviews of each kind Home lists; the list screen holds the rest. */
export const HOME_FINISHED_ROWS = 10
/** The most repositories the sidebar names; the rest are counted. */
export const HOME_REPOS = 50

/** One finished review as Home lists it, with where the pull request's review stands now. */
export type HomeFinished = Omit<HomeItem, 'jobId' | 'raisedAt'> &
  RowFigures & { review: ReviewNow | null }

/** The five lists of what ended, each the newest rows of its kind in the last 24 hours (`requested` is the requests for changes, never counted as Comments). */
export type FinishedLists = Record<
  'commented' | 'requested' | 'approved' | 'noFindings' | 'failed',
  HomeFinished[]
>

/** One repository's counts for the sidebar: items waiting on the owner now, and reviews finished in the last 24 hours. */
export type HomeRepo = { repo: string; waiting: number; finished: number }

export type HomeGroupKey =
  | 'blockers'
  | 'majors'
  | 'minors'
  | 'unrated'
  | 'sensitive'
  | 'too_big'
  | 'disagreed'
  | 'forks'
  | 'other'

/** Groups in the order Home lists them: drafts by worst finding, then your call by reason. */
export const GROUP_ORDER: readonly HomeGroupKey[] = [
  'blockers',
  'majors',
  'minors',
  'unrated',
  'sensitive',
  'too_big',
  'disagreed',
  'forks',
  'other',
]

/** Which part of Needs you a group belongs to. */
export const GROUP_PART: Record<HomeGroupKey, 'draft' | 'call'> = {
  blockers: 'draft',
  majors: 'draft',
  minors: 'draft',
  unrated: 'draft',
  sensitive: 'call',
  too_big: 'call',
  disagreed: 'call',
  forks: 'call',
  other: 'call',
}

/** Where each reason PRowlet records for a pull request that needs the owner goes; every reason has a place (the type checks it). */
const REASON_GROUP: Record<NeedsYouReason, HomeGroupKey> = {
  malformed_facts: 'other',
  malformed_verdict: 'other',
  no_lenses: 'other',
  files_unknown: 'other',
  unknown_gate: 'other',
  unknown_author: 'other',
  unknown_viewer: 'other',
  untrusted_author: 'other',
  fork: 'forks',
  teams_not_listable: 'other',
  repository_mismatch: 'other',
  head_moved: 'other',
  pretrust_hit: 'forks',
  too_big: 'too_big',
  gate_reasons: 'other',
  inconsistent_verdict: 'disagreed',
  gate_stop: 'other',
  steered_tool_call: 'forks',
  sensitive_files: 'sensitive',
  files_not_ordinary: 'sensitive',
  note_set_aside: 'other',
}

/** The reasons a review never ran for, whose sentence is the engine's: only these belong to a group. */
const ENGINE_GROUP: readonly [Parameters<typeof engineReason>[0], HomeGroupKey][] = [
  ['too-big', 'too_big'],
  ['prompt-too-large', 'too_big'],
  ['files-too-large', 'too_big'],
  ['review-md-hit', 'forks'],
  ['scan-overflow', 'forks'],
]

/** The recorded sentence of each reason that has a group, to the group. A needs-you row keeps the sentence, not the code. */
const SENTENCE_GROUP: ReadonlyMap<string, HomeGroupKey> = new Map([
  ...(Object.entries(REASON_GROUP) as [NeedsYouReason, HomeGroupKey][]).map(
    ([reason, group]): [string, HomeGroupKey] => [NEEDS_YOU_SUMMARIES[reason], group],
  ),
  [SCAN_UNREAD_SUMMARY, REASON_GROUP.pretrust_hit],
  ...ENGINE_GROUP.flatMap(([kind, group]): [string, HomeGroupKey][] => [
    [failureSentence(engineReason(kind)), group],
    [failureSentence(engineReason(kind), true), group],
  ]),
])

/** The group of one waiting item: a draft by its worst finding (`unrated` when no severity was recorded); a needs-you item by its recorded sentence, `other` when it is not one of the known ones. */
export function groupOf(item: Pick<HomeItem, 'kind' | 'why' | 'counts'>): HomeGroupKey {
  if (item.kind === 'draft_ready') {
    const c = item.counts
    if ((c?.blocker ?? 0) > 0) return 'blockers'
    if ((c?.major ?? 0) > 0) return 'majors'
    if ((c?.minor ?? 0) + (c?.nit ?? 0) + (c?.question ?? 0) > 0) return 'minors'
    return 'unrated'
  }
  if (item.why === null) return 'other'
  if (isUnlistedExtensionSentence(item.why)) return REASON_GROUP.files_not_ordinary
  return SENTENCE_GROUP.get(item.why) ?? 'other'
}

export type HomeRow = RowFigures & {
  id: number
  repo: string | null
  number: number | null
  title: string
  /** Who wrote the pull request, as the job recorded it; null when PRowlet has no job for it. */
  author: string | null
  at: number
  url: string | null
}

export type HomeGroup = {
  key: HomeGroupKey
  part: 'draft' | 'call'
  count: number
  /** The repositories with the most items, at most `GROUP_REPOS`. */
  repos: { repo: string; count: number }[]
  oldestAt: number
  /** The oldest items first, at most `GROUP_ROWS`, or all of them while Home lists them one by one. */
  rows: HomeRow[]
  more: number
}

const oldestOf = (items: readonly HomeItem[]): HomeItem[] =>
  [...items].sort((a, b) => a.at - b.at || a.id - b.id)

/** The jobs behind the rows `groupNeedsYou` lists, so their figures are read for those and not for every waiting item. */
export function listedJobIds(items: readonly HomeItem[]): number[] {
  const by = new Map<HomeGroupKey, HomeItem[]>()
  for (const item of items) by.set(groupOf(item), [...(by.get(groupOf(item)) ?? []), item])
  return [...by.values()].flatMap((members) =>
    oldestOf(members)
      .slice(0, rowsPerGroup(items.length))
      .flatMap((m) => (m.jobId === null ? [] : [m.jobId])),
  )
}

/** The waiting items grouped; a group with nothing in it is left out. `authorOf` is asked for the listed rows only. */
export function groupNeedsYou(
  items: readonly HomeItem[],
  authorOf: (repo: string, number: number) => string | null,
  figuresOf: FiguresOf,
): HomeGroup[] {
  const by = new Map<HomeGroupKey, HomeItem[]>()
  for (const item of items) {
    const key = groupOf(item)
    const list = by.get(key)
    if (list === undefined) by.set(key, [item])
    else list.push(item)
  }
  const groups: HomeGroup[] = []
  for (const key of GROUP_ORDER) {
    const members = by.get(key)
    if (members === undefined) continue
    const oldest = oldestOf(members)
    const repos = new Map<string, number>()
    for (const m of members) if (m.repo !== null) repos.set(m.repo, (repos.get(m.repo) ?? 0) + 1)
    groups.push({
      key,
      part: GROUP_PART[key],
      count: members.length,
      repos: [...repos.entries()]
        .map(([repo, count]) => ({ repo, count }))
        .sort((a, b) => b.count - a.count || (a.repo < b.repo ? -1 : 1))
        .slice(0, GROUP_REPOS),
      oldestAt: (oldest[0] as HomeItem).at,
      rows: oldest.slice(0, rowsPerGroup(items.length)).map((m) => ({
        id: m.id,
        repo: m.repo,
        number: m.number,
        title: m.title,
        author: m.repo !== null && m.number !== null ? authorOf(m.repo, m.number) : null,
        at: m.at,
        url: m.url,
        ...figuresOf(m.jobId, m.raisedAt),
      })),
      more: Math.max(0, members.length - rowsPerGroup(items.length)),
    })
  }
  return groups
}

/** The middle of the values (the mean of the two middle ones for an even count); null for none. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

export type HomeJob = RowFigures & {
  repo: string
  number: number
  title: string
  /** When the review was claimed (reviewing) or the request was found (next). */
  at: number
  url: string | null
  /** A queued review of the owner's own pull request, which gives way to every colleague's. */
  own?: true
  /** With two or more places: why a queued one cannot start beside the reviews under way. */
  waits?: WaitsFor
}

export type HomeInput = {
  now: number
  zone: string
  /** The items that wait on the owner. */
  needsYou: readonly HomeItem[]
  /** When each queued job began waiting: its creation, or for a job the owner asked for or promoted from the backlog, the time it was last asked for. */
  queuedAt: readonly number[]
  backlog: number
  reviewing: readonly HomeJob[]
  /** The next queued jobs in claim order, at most `NEXT_JOBS`, and how many more are queued. */
  next: readonly HomeJob[]
  nextMore: number
  /** When requests were found in the last day. */
  arrivedAt: readonly number[]
  /** The reviews finished in the last day (dry runs left out). */
  reviewed: readonly { at: number; waitMs: number | null }[]
  outcomes24h: NotificationCounts
  /** The newest finished reviews of each kind (at most `HOME_FINISHED_ROWS`), so a tab's rows come from the same rows its count does. */
  finished: FinishedLists
  /** Finished reviews of the last 24 hours by repository, and the repositories the settings name (they are listed even with nothing). */
  finishedByRepo: readonly { repo: string; n: number }[]
  watched: readonly string[]
  today: NotificationCounts
  /** The reviews that ended since the owner's day began, one per review, by what they left. */
  endedToday: NotificationCounts
  cost: { reviews: number; costUsd: number | null; partial: boolean }
  dailyCap: number | null
  authorOf: (repo: string, number: number) => string | null
  figuresOf: FiguresOf
}

export type ChartBucket = {
  /** The hour's start (ms) and its clock reading in the owner's zone, `HH:MM`. */
  start: number
  label: string
  arrived: number
  reviewed: number
  /** True for the hour still in progress, whose figures are not final. */
  partial: boolean
}

export type HomeView = {
  kpis: {
    needsYou: { total: number; drafts: number; yourCall: number; newLastHour: number }
    queue: { queued: number; backlog: number; oldestQueuedAt: number | null }
    reviewed: { lastHour: number; arrivedLastHour: number }
    /** Median from a request being found to its review ending, over the reviews of the last 24 hours; null when none counts. */
    wait: { medianMs: number | null; reviews: number }
    today: { reviews: number; costUsd: number | null; partial: boolean; dailyCap: number | null }
  }
  /** Requests are arriving much faster than reviews finish: the last `hours` hours' figures; null when they are not. */
  growing: { arrived: number; reviewed: number; hours: number } | null
  /** True counts of what ended in the last 24 hours, by list (what waits on the owner now is `kpis.needsYou.total`). */
  outcomes24h: {
    commented: number
    requested: number
    approved: number
    noFindings: number
    failed: number
  }
  /** The newest finished reviews of each kind in the last 24 hours (its count is in `outcomes24h`). */
  finished: FinishedLists
  /**
   * What ended in each way since the owner's day began. `draftsLeft` and `yourCall` are reviews that ended today
   * leaving the owner a draft or the call (not posted, not approved); the window shows them as "Left to you".
   */
  doneToday: {
    commented: number
    requested: number
    approved: number
    draftsLeft: number
    noFindings: number
    yourCall: number
    failed: number
  }
  /**
   * The reviews that ended since the owner's day began, one per review, by what each left. `doneToday` counts every
   * notice of the day, so a review whose approval was then held shows in two of its rows; this does not. The window's
   * "Ended today" and "Left to you" read this.
   */
  endedToday: {
    commented: number
    requested: number
    approved: number
    draftsLeft: number
    noFindings: number
    yourCall: number
    failed: number
  }
  /** Every repository with something waiting or finished in the last day, and every repository the settings name: busiest first, at most `HOME_REPOS`. */
  repos: HomeRepo[]
  /** Repositories left out of `repos` by the cap. */
  reposMore: number
  groups: HomeGroup[]
  reviewing: HomeJob[]
  next: HomeJob[]
  nextMore: number
  chart: ChartBucket[]
}

const pad = (n: number): string => String(n).padStart(2, '0')

function chartOf(
  arrivedAt: readonly number[],
  reviewed: readonly { at: number }[],
  now: number,
  zone: string,
): ChartBucket[] {
  const first = hourStart(now, zone) - (CHART_HOURS - 1) * HOUR
  return Array.from({ length: CHART_HOURS }, (_, i) => {
    const start = first + i * HOUR
    const end = start + HOUR
    const p = localParts(start, zone)
    return {
      start,
      label: `${pad(p.hour)}:${pad(p.minute)}`,
      arrived: arrivedAt.filter((t) => t >= start && t < end).length,
      reviewed: reviewed.filter((r) => r.at >= start && r.at < end).length,
      partial: end > now,
    }
  })
}

function reposOf(
  waiting: readonly HomeItem[],
  finished: readonly { repo: string; n: number }[],
  watched: readonly string[],
): { repos: HomeRepo[]; reposMore: number } {
  // One key for a repository whatever its case in the settings, a notice or a finished row; the name shown keeps the
  // stored case when any source has one (the settings' patterns are lower case).
  const by = new Map<string, HomeRepo>()
  const entry = (repo: string): HomeRepo => {
    const key = repo.toLowerCase()
    let found = by.get(key)
    if (found === undefined) {
      found = { repo, waiting: 0, finished: 0 }
      by.set(key, found)
    } else if (found.repo === key && repo !== key) {
      found.repo = repo
    }
    return found
  }
  for (const repo of watched) entry(repo)
  for (const item of waiting) if (item.repo !== null) entry(item.repo).waiting += 1
  for (const row of finished) entry(row.repo).finished += row.n
  const all = [...by.values()].sort(
    (a, b) =>
      b.waiting - a.waiting ||
      b.finished - a.finished ||
      (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0),
  )
  return { repos: all.slice(0, HOME_REPOS), reposMore: Math.max(0, all.length - HOME_REPOS) }
}

export function homeView(input: HomeInput): HomeView {
  const { now } = input
  const items = input.needsYou
  const since = (ms: number) => (t: number) => t > now - ms && t <= now
  const lastHour = since(HOUR)
  const inGrowthWindow = since(GROWTH_HOURS * HOUR)
  const arrivedWindow = input.arrivedAt.filter(inGrowthWindow).length
  const reviewedWindow = input.reviewed.filter((r) => inGrowthWindow(r.at)).length
  const growing =
    input.queuedAt.length > 0 &&
    arrivedWindow >= GROWTH_MIN_ARRIVED &&
    arrivedWindow >= GROWTH_RATIO * reviewedWindow
      ? { arrived: arrivedWindow, reviewed: reviewedWindow, hours: GROWTH_HOURS }
      : null
  const waits = input.reviewed.flatMap((r) => (r.waitMs === null ? [] : [r.waitMs]))
  const c = input.outcomes24h
  const d = input.today
  const e = input.endedToday
  return {
    kpis: {
      needsYou: {
        total: items.length,
        drafts: items.filter((i) => i.kind === 'draft_ready').length,
        yourCall: items.filter((i) => i.kind === 'needs_you').length,
        newLastHour: items.filter((i) => lastHour(i.at)).length,
      },
      queue: {
        queued: input.queuedAt.length,
        backlog: input.backlog,
        oldestQueuedAt: input.queuedAt.length === 0 ? null : Math.min(...input.queuedAt),
      },
      reviewed: {
        lastHour: input.reviewed.filter((r) => lastHour(r.at)).length,
        arrivedLastHour: input.arrivedAt.filter(lastHour).length,
      },
      wait: { medianMs: median(waits), reviews: waits.length },
      today: { ...input.cost, dailyCap: input.dailyCap },
    },
    growing,
    outcomes24h: {
      commented: c.posted,
      requested: c.requested,
      approved: c.approved,
      noFindings: c.no_findings,
      failed: c.failed,
    },
    finished: input.finished,
    doneToday: {
      commented: d.posted,
      requested: d.requested,
      approved: d.approved,
      draftsLeft: d.draft_ready,
      noFindings: d.no_findings,
      yourCall: d.needs_you,
      failed: d.failed,
    },
    endedToday: {
      commented: e.posted,
      requested: e.requested,
      approved: e.approved,
      draftsLeft: e.draft_ready,
      noFindings: e.no_findings,
      yourCall: e.needs_you,
      failed: e.failed,
    },
    ...reposOf(items, input.finishedByRepo, input.watched),
    groups: groupNeedsYou(items, input.authorOf, input.figuresOf),
    reviewing: [...input.reviewing],
    next: [...input.next],
    nextMore: input.nextMore,
    chart: chartOf(input.arrivedAt, input.reviewed, now, input.zone),
  }
}

/** `HomeView` with every absolute time as ISO 8601 text. */
export type HomeDocument = Omit<
  HomeView,
  'kpis' | 'groups' | 'reviewing' | 'next' | 'chart' | 'finished'
> & {
  finished: Record<keyof FinishedLists, (Omit<HomeFinished, 'at'> & { at: string })[]>
  kpis: Omit<HomeView['kpis'], 'queue'> & {
    queue: Omit<HomeView['kpis']['queue'], 'oldestQueuedAt'> & { oldestQueuedAt: string | null }
  }
  groups: (Omit<HomeGroup, 'oldestAt' | 'rows'> & {
    oldestAt: string
    rows: (Omit<HomeRow, 'at'> & { at: string })[]
  })[]
  reviewing: (Omit<HomeJob, 'at'> & { at: string })[]
  next: (Omit<HomeJob, 'at'> & { at: string })[]
  chart: (Omit<ChartBucket, 'start'> & { start: string })[]
}

const iso = (ms: number): string => new Date(ms).toISOString()

export function homeDocument(home: HomeView): HomeDocument {
  const job = (j: HomeJob): Omit<HomeJob, 'at'> & { at: string } => ({ ...j, at: iso(j.at) })
  return {
    ...home,
    kpis: {
      ...home.kpis,
      queue: {
        ...home.kpis.queue,
        oldestQueuedAt:
          home.kpis.queue.oldestQueuedAt === null ? null : iso(home.kpis.queue.oldestQueuedAt),
      },
    },
    groups: home.groups.map((g) => ({
      ...g,
      oldestAt: iso(g.oldestAt),
      rows: g.rows.map((r) => ({ ...r, at: iso(r.at) })),
    })),
    finished: Object.fromEntries(
      Object.entries(home.finished).map(([key, rows]) => [
        key,
        rows.map((r) => ({ ...r, at: iso(r.at) })),
      ]),
    ) as HomeDocument['finished'],
    reviewing: home.reviewing.map(job),
    next: home.next.map(job),
    chart: home.chart.map((b) => ({ ...b, start: iso(b.start) })),
  }
}
