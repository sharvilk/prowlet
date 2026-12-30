// What the terminal UI's grouped inbox and dashboard are computed from. Pure: records in, plain figures out.
//
//   inbox needs-you items ──► groupsOf ──► groups (by reason), each with its items
//   jobs + notifications  ──► dashboardData ──► reviewing now, outcomes today, arrived and reviewed per hour
//
// A reason is read only from what the records hold: a draft's finding counts, and the fixed sentence PRowlet wrote
// for an item that needs the owner. A reason no record carries is not a group (see `UNSUPPORTED_GROUPS`).

import { waitingFacts } from './queueWaits.js'
import { engineReason, failureSentence } from './history.js'
import { isRequestSummary } from './notifyEvent.js'
import { NEEDS_YOU_SUMMARIES, SCAN_UNREAD_SUMMARY } from './publication-policy.js'
import type { StoredNotification } from './notifications.js'
import type { InboxItem } from './views.js'
import type { QueuedJob } from './watch-types.js'
import { localDay } from './zonedTime.js'

export type Group = { id: string; title: string; items: InboxItem[] }

/** The groups in the order they are shown. */
const GROUP_TITLES = {
  blockers: 'blockers in drafts',
  majors: 'majors in drafts',
  minors: 'minor and nits only',
  unsized: 'drafts with no severity recorded',
  sensitive: 'sensitive files',
  big: 'too big to review in full',
  untrusted: 'forks and hidden text',
  other: 'needs you, other reasons',
  self: 'about PRowlet itself',
} as const

export type GroupId = keyof typeof GROUP_TITLES

const ORDER = Object.keys(GROUP_TITLES) as GroupId[]

/** Groups the design offers that the records cannot support: no item carries the reason. */
export const UNSUPPORTED_GROUPS: readonly string[] = [
  'passes disagreed (a split between the lenses is settled inside the review and only noted in the draft; it never makes an item that needs you)',
]

const BIG_SENTENCES: readonly string[] = [
  NEEDS_YOU_SUMMARIES.too_big,
  failureSentence(engineReason('too-big')),
  failureSentence(engineReason('too-big'), true),
  failureSentence(engineReason('files-too-large')),
  failureSentence(engineReason('files-too-large'), true),
  failureSentence(engineReason('prompt-too-large')),
  failureSentence(engineReason('prompt-too-large'), true),
]

const UNTRUSTED_SENTENCES: readonly string[] = [
  NEEDS_YOU_SUMMARIES.fork,
  NEEDS_YOU_SUMMARIES.pretrust_hit,
  SCAN_UNREAD_SUMMARY,
  failureSentence(engineReason('review-md-hit')),
  failureSentence(engineReason('review-md-hit'), true),
  failureSentence(engineReason('scan-overflow')),
  failureSentence(engineReason('scan-overflow'), true),
]

function draftGroup(item: InboxItem): GroupId {
  const counts = item.counts
  if ((counts?.blocker ?? 0) > 0) return 'blockers'
  if ((counts?.major ?? 0) > 0) return 'majors'
  if ((counts?.minor ?? 0) > 0 || (counts?.nit ?? 0) > 0) return 'minors'
  return 'unsized'
}

/** Which group an item that needs the owner belongs to. */
export function groupOf(item: InboxItem): GroupId {
  if (item.kind === 'draft_ready') return draftGroup(item)
  if (item.url === null) return 'self'
  const why = item.why ?? ''
  // the sensitive-files sentence carries a note about the kind of file after it
  if (why.startsWith(NEEDS_YOU_SUMMARIES.sensitive_files.replace(/\.$/, ''))) return 'sensitive'
  if (BIG_SENTENCES.includes(why)) return 'big'
  if (UNTRUSTED_SENTENCES.includes(why)) return 'untrusted'
  return 'other'
}

/** The needs-you items as groups, in a fixed order; a group with no item is left out. */
export function groupsOf(needsYou: readonly InboxItem[]): Group[] {
  const by = new Map<GroupId, InboxItem[]>()
  for (const item of needsYou) {
    const id = groupOf(item)
    by.set(id, [...(by.get(id) ?? []), item])
  }
  return ORDER.filter((id) => by.has(id)).map((id) => ({
    id,
    title: GROUP_TITLES[id],
    items: by.get(id) ?? [],
  }))
}

// ---------------------------------------------------------------------------------------------
// dashboard

/** How many hours the arrived-versus-reviewed chart covers. */
export const CHART_HOURS = 12

const HOUR_MS = 3_600_000

export type DashboardData = {
  /** The jobs being reviewed now, oldest first. */
  reviewing: { repo: string; number: number; since: number }[]
  /** `reviews_at_once`, only when it is 2 or more. */
  places?: number
  /** With several places: how many of the owner's own wait so that one place stays free. */
  ownHeld?: number
  /** Queued reviews of the owner's own pull requests, which give way to every colleague's; absent when none. */
  ownWaiting?: number
  /** `max_reviews_per_day`; null when there is none. */
  dailyCap: number | null
  /** Today's results (the owner's local day) from the notifications that are not dry runs. */
  outcomes: {
    approved: number
    comment: number
    requested: number
    noFindings: number
    failed: number
  }
  /** The notification rows read may not reach back to the start of today: the outcome figures are a floor. */
  outcomesPartial: boolean
  /** Per hour, oldest first, the last `CHART_HOURS` hours ending now: jobs that arrived and reviews that finished. */
  hours: { arrived: number; reviewed: number }[]
}

export type DashboardInput = {
  jobs: readonly QueuedJob[]
  /** The login PRowlet acts as, which says whose pull requests are the owner's own. */
  login?: string | null
  /** The newest notification rows, as many as `rowLimit`. */
  notifications: readonly StoredNotification[]
  rowLimit: number
  dailyCap: number | null
  /** `schedule.reviews_at_once` of a running service; absent means 1. */
  places?: number
  zone: string
  now: number
}

const stamp = (n: StoredNotification): number => n.notifiedAt ?? n.createdAt

export function dashboardData(input: DashboardInput): DashboardData {
  const { jobs, notifications, now } = input
  const today = localDay(now, input.zone)
  const { places = 1 } = input
  const line = { login: input.login ?? null, bigWait: null, places }
  // with several places, "after your colleagues' ones" only while a colleague waits
  const own = jobs.filter((j) => j.state === 'queued' && waitingFacts(j, jobs, line).own).length
  const held =
    places < 2
      ? 0
      : jobs.filter(
          (j) => j.state === 'queued' && waitingFacts(j, jobs, line).waits === 'own_place',
        ).length
  const outcomes = { approved: 0, comment: 0, requested: 0, noFindings: 0, failed: 0 }
  for (const n of notifications) {
    if (n.dry || localDay(stamp(n), input.zone) !== today) continue
    if (n.kind === 'approved') outcomes.approved++
    else if (n.kind === 'posted') {
      // a request for changes is a posted review of its own kind, never a Comment
      if (isRequestSummary(n.summary)) outcomes.requested++
      else outcomes.comment++
    } else if (n.kind === 'no_findings') outcomes.noFindings++
    else if (n.kind === 'failed') outcomes.failed++
  }
  const oldest = notifications.reduce<number | null>(
    (low, n) => (low === null || stamp(n) < low ? stamp(n) : low),
    null,
  )
  const hours = Array.from({ length: CHART_HOURS }, () => ({ arrived: 0, reviewed: 0 }))
  const slot = (at: number): number => {
    const ago = Math.floor((now - at) / HOUR_MS)
    return at > now || ago >= CHART_HOURS ? -1 : CHART_HOURS - 1 - ago
  }
  for (const job of jobs) {
    const arrived = slot(job.createdAt)
    if (arrived >= 0) (hours[arrived] as { arrived: number }).arrived++
    if (job.state === 'done' && !job.dry) {
      const reviewed = slot(job.updatedAt)
      if (reviewed >= 0) (hours[reviewed] as { reviewed: number }).reviewed++
    }
  }
  return {
    ...(own === 0 ? {} : { ownWaiting: own }),
    ...(held === 0 ? {} : { ownHeld: held }),
    ...(places > 1 ? { places } : {}),
    reviewing: jobs
      .filter((j) => j.state === 'reviewing')
      .map((j) => ({ repo: j.repo, number: j.number, since: j.updatedAt }))
      .sort((a, b) => a.since - b.since),
    dailyCap: input.dailyCap,
    outcomes,
    outcomesPartial:
      notifications.length >= input.rowLimit &&
      oldest !== null &&
      localDay(oldest, input.zone) === today,
    hours,
  }
}
