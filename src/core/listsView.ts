// The list screens' documents: Needs you, one group of it with a preview of each pull request, and the four lists of
// what ended in the last 24 hours. Pure, like the rest of the views: the store reads are arguments, and every figure is
// made from rows PRowlet holds (see `localApi.ts` for the reads and `homeView.ts` for the shared group mapping).
//
//   waiting items ─► groupOf (homeView.ts) ─► rows by group, oldest first ─┬─► needs-you document
//                                                                           └─► one group's page + previews
//   waiting items ─► by author, most waiting first, oldest first ─► people document
//   skipped checks of bot pull requests that asked for you, newest first ─► bots document
//   newest review record's findings ─► kept findings, worst first ─► top finding (a draft's row) / findings (a preview)
//   notifications of one kind in the last day ─► rows, with the true count from the store

import type { OutsideDiff } from './outsideDiff.js'
import { outsideOf } from './outsideDiff.js'
import { failureSentence } from './history.js'
import { GROUP_ORDER, GROUP_PART, groupOf } from './homeView.js'
import type { HomeGroupKey } from './homeView.js'
import type { FindingCounts, NotifyKind } from './notifyEvent.js'
import { APPROVED_WITH_PREFIX, REASON_PREFIX } from './notifications.js'
import type { StoredNotification } from './notifications.js'
import { requestNowOf } from './requestNow.js'
import { tilesOf } from './sinceNow.js'
import type { QueuedJob } from './watch-types.js'
import type { FiguresOf, RowFigures } from './rowFigures.js'
import type { Since, SinceRow, SinceTiles } from './sinceNow.js'
import { cleanText, itemOf, splitFirstLine } from './views.js'
import type { InboxItem, ReviewNow } from './views.js'
import type { RequestNow } from './requestNow.js'
import type {
  NotificationCounts,
  RecordFindings,
  SkippedCheck,
  StoredChangeRequest,
} from './watch-ports.js'

/** The version of every list document; it changes only when a field is removed or its meaning changes. */
export const LISTS_VERSION = 1
/** The most rows the Needs you list carries; the groups and repositories count every waiting item. */
export const NEEDS_YOU_ROWS = 300
/** The most rows one group's page carries, each with its preview. */
export const GROUP_PAGE_ROWS = 50
/** The most rows a list of finished reviews carries. */
export const FINISHED_ROWS = 200
/** The most rows the Backlog list carries; the total counts every pull request waiting there. */
export const BACKLOG_ROWS = 200
/** The most rows the Bots list carries; the total counts every one inside its days. */
export const BOT_ROWS = 200
/**
 * How long a bot's pull request stays listed after PRowlet last read it. A merged or closed one is rarely read again,
 * and its check is never removed, so without this it would be listed for ever.
 */
export const BOT_DAYS = 14
/** The most rows the People list carries in all, the longest waiting first, so the reply stays under its size limit. */
export const PEOPLE_ROWS = 500
/** The most findings a preview lists; the rest are counted. */
export const PREVIEW_FINDINGS = 8
/** The most authors the Needs you document totals. */
export const LIST_AUTHORS = 30
/** The most repositories a chip row names. */
export const LIST_REPOS = 30
/** The most distinct reasons the Approved list names for a pull request kept from approval. */
export const HELD_REASONS = 8

const TITLE_MAX = 200
const FILE_MAX = 200
const LENS_MAX = 60

const SEVERITY_RANK: Record<string, number> = {
  blocker: 0,
  major: 1,
  minor: 2,
  nit: 3,
  question: 4,
}
const rankOf = (severity: string): number =>
  Object.hasOwn(SEVERITY_RANK, severity) ? (SEVERITY_RANK[severity] as number) : 5

export type FinishedName = 'changes' | 'requested' | 'approved' | 'no-findings' | 'failed'

/** Each finished list: the notification kind it lists and the true count of it in `outcomes24h`. */
export const FINISHED_LISTS: Record<
  FinishedName,
  { kind: NotifyKind | 'requested'; count: keyof NotificationCounts }
> = {
  changes: { kind: 'posted', count: 'posted' },
  requested: { kind: 'requested', count: 'requested' },
  approved: { kind: 'approved', count: 'approved' },
  'no-findings': { kind: 'no_findings', count: 'no_findings' },
  failed: { kind: 'failed', count: 'failed' },
}

export const isFinishedName = (name: string): name is FinishedName =>
  Object.hasOwn(FINISHED_LISTS, name)

export const isGroupKey = (key: string): key is HomeGroupKey =>
  (GROUP_ORDER as readonly string[]).includes(key)

export type TopFinding = {
  severity: string
  title: string
  file: string
  line: number | null
  outside?: OutsideDiff
}
export type PreviewFinding = TopFinding & { lens: string }
/** Whose findings a preview shows: the review that wrote the draft, the pull request's newest review (a later one, or a draft that names no job), or none (no record was kept). */
export type PreviewFrom = 'review' | 'newest' | 'none'
export type Preview = {
  /** The kept findings of the pull request's newest review record, worst first, at most `PREVIEW_FINDINGS`. */
  findings: PreviewFinding[]
  /** Kept findings not listed. */
  more: number
  from: PreviewFrom
}

type Found = RecordFindings['findings']

/** The kept findings, worst severity first (the record's own order within a severity). */
function keptFindings(findings: Found): Found {
  return findings
    .map((finding, index) => ({ finding, index }))
    .filter(({ finding }) => finding.kept && finding.noteAside === undefined)
    .sort((a, b) => rankOf(a.finding.severity) - rankOf(b.finding.severity) || a.index - b.index)
    .map(({ finding }) => finding)
}

/** A finding's title is the first line of its text. */
const titleOf = (text: string): string => splitFirstLine(text, TITLE_MAX).first

const topOf = (finding: Found[number]): TopFinding => ({
  severity: finding.severity,
  title: titleOf(finding.text),
  file: cleanText(finding.file, FILE_MAX),
  line: finding.line,
  ...outsideOf(finding.outside),
})

/** The worst kept finding of a review record; null when it kept none. */
export function topFindingOf(record: RecordFindings | null): TopFinding | null {
  const first = record === null ? undefined : keptFindings(record.findings)[0]
  return first === undefined ? null : topOf(first)
}

/** Whose findings the newest record holds, for an item written by `jobId`. */
export function previewFrom(record: RecordFindings | null, jobId: number | null): PreviewFrom {
  if (record === null) return 'none'
  return jobId !== null && jobId === record.jobId ? 'review' : 'newest'
}

/** What a group's page shows beside a pull request: its newest record's kept findings, and whose review they are from. */
export function previewOf(record: RecordFindings | null, jobId: number | null): Preview {
  const kept = record === null ? [] : keptFindings(record.findings)
  return {
    from: previewFrom(record, jobId),
    findings: kept.slice(0, PREVIEW_FINDINGS).map((f) => ({
      ...topOf(f),
      lens: cleanText(f.lens, LENS_MAX),
    })),
    more: Math.max(0, kept.length - PREVIEW_FINDINGS),
  }
}

/** What the list reads from the store for a pull request. */
export type ListDeps = {
  /** Who wrote the pull request, from its newest job. */
  authorOf: (repo: string, number: number) => string | null
  /** The job and findings of its newest review record. */
  recordOf: (repo: string, number: number) => RecordFindings | null
  /** The times and costs of the jobs of the rows a document lists, read for all of them at once: each document asks once. */
  figuresFor: (rows: readonly { jobId: number | null }[]) => FiguresOf
}

const iso = (ms: number): string => new Date(ms).toISOString()

export type ListRow = RowFigures & {
  id: number
  group: HomeGroupKey
  part: 'draft' | 'call'
  repo: string | null
  number: number | null
  title: string
  /** PRowlet's own sentence for why it needs you; null when it recorded none. */
  why: string | null
  /** The words for a held pull request, as on its inbox item; absent when the kind's own apply. */
  headline?: string
  counts: FindingCounts | null
  author: string | null
  /** The worst kept finding of a draft, from the pull request's newest review record; null for anything else or when it kept none. */
  top: TopFinding | null
  /** Where the pull request's review stands now: queued again (with its place) or being reviewed again; null when neither. */
  review: ReviewNow | null
  at: string
  url: string | null
}

export type GroupPageRow = ListRow & { preview: Preview }

export type NeedsYouDocument = {
  version: typeof LISTS_VERSION
  generatedAt: string
  /** The waiting list was cut (older candidates were not looked at). */
  truncated: boolean
  /** Every waiting item. */
  total: number
  drafts: number
  yourCall: number
  /** Every group that has items, in the order the page lists them, with its true count. */
  groups: { key: HomeGroupKey; part: 'draft' | 'call'; count: number }[]
  repos: { repo: string; count: number }[]
  /** Every waiting item by who wrote its pull request, most first and at most `LIST_AUTHORS`; the items with no recorded author come last, as one. */
  authors: { author: string | null; count: number }[]
  /** At most `NEEDS_YOU_ROWS` rows: group order, oldest first within a group. */
  rows: ListRow[]
}

export type GroupPageDocument = {
  version: typeof LISTS_VERSION
  generatedAt: string
  truncated: boolean
  group: HomeGroupKey
  part: 'draft' | 'call'
  /** Every waiting item of the group. */
  total: number
  repos: { repo: string; count: number }[]
  /** At most `GROUP_PAGE_ROWS` rows, oldest first. */
  rows: GroupPageRow[]
}

type Entry = { item: InboxItem; group: HomeGroupKey }

const oldestFirst = (a: Entry, b: Entry): number => a.item.at - b.item.at || a.item.id - b.item.id

function reposOf(entries: readonly Entry[]): { repo: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const { item } of entries) {
    if (item.repo !== null) counts.set(item.repo, (counts.get(item.repo) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([repo, count]) => ({ repo, count }))
    .sort((a, b) => b.count - a.count || (a.repo < b.repo ? -1 : 1))
    .slice(0, LIST_REPOS)
}

/** The author of an item's pull request; null for an item about none, or one with no recorded author. */
const authorFor = (item: InboxItem, deps: ListDeps): string | null => {
  if (item.repo === null || item.number === null) return null
  const author = deps.authorOf(item.repo, item.number)
  return author === '' ? null : author
}

function authorsOf(
  entries: readonly Entry[],
  deps: ListDeps,
): { author: string | null; count: number }[] {
  const counts = new Map<string | null, number>()
  for (const { item } of entries) {
    const author = authorFor(item, deps)
    counts.set(author, (counts.get(author) ?? 0) + 1)
  }
  return [...counts]
    .map(([author, count]) => ({ author, count }))
    .sort(
      (a, b) =>
        Number(a.author === null) - Number(b.author === null) ||
        b.count - a.count ||
        ((a.author as string) < (b.author as string) ? -1 : 1),
    )
    .slice(0, LIST_AUTHORS)
}

const recordFor = (item: InboxItem, deps: ListDeps): RecordFindings | null =>
  item.repo !== null && item.number !== null ? deps.recordOf(item.repo, item.number) : null

/** A draft's row says its worst finding; no other kind of row does, on any screen. */
const topFor = (item: InboxItem, record: RecordFindings | null): TopFinding | null =>
  item.kind === 'draft_ready' ? topFindingOf(record) : null

function rowOf(
  { item, group }: Entry,
  deps: ListDeps,
  record: RecordFindings | null,
  figuresOf: FiguresOf,
): ListRow {
  return {
    id: item.id,
    group,
    part: GROUP_PART[group],
    repo: item.repo,
    number: item.number,
    title: item.title,
    why: item.why,
    ...(item.headline === undefined ? {} : { headline: item.headline }),
    counts: item.counts,
    author: authorFor(item, deps),
    top: topFor(item, record),
    review: item.review,
    at: iso(item.at),
    url: item.url,
    ...figuresOf(item.jobId, item.raisedAt),
  }
}

const entriesOf = (items: readonly InboxItem[]): Entry[] =>
  items.map((item) => ({ item, group: groupOf(item) }))

/** Everything waiting on the owner: counts of every item, and the rows of the oldest in each group. */
export function needsYouDocument(
  items: readonly InboxItem[],
  truncated: boolean,
  deps: ListDeps,
  now: number,
): NeedsYouDocument {
  const entries = entriesOf(items)
  const groups = GROUP_ORDER.flatMap((key) => {
    const count = entries.filter((e) => e.group === key).length
    return count === 0 ? [] : [{ key, part: GROUP_PART[key], count }]
  })
  const listed = GROUP_ORDER.flatMap((key) =>
    entries.filter((e) => e.group === key).sort(oldestFirst),
  ).slice(0, NEEDS_YOU_ROWS)
  const figuresOf = deps.figuresFor(listed.map((e) => e.item))
  return {
    version: LISTS_VERSION,
    generatedAt: iso(now),
    truncated,
    total: entries.length,
    drafts: entries.filter((e) => e.item.kind === 'draft_ready').length,
    yourCall: entries.filter((e) => e.item.kind === 'needs_you').length,
    groups,
    repos: reposOf(entries),
    authors: authorsOf(entries, deps),
    rows: listed.map((e) => rowOf(e, deps, recordFor(e.item, deps), figuresOf)),
  }
}

export type PeopleDocument = {
  version: typeof LISTS_VERSION
  generatedAt: string
  /** The waiting list was cut (older candidates were not looked at). */
  truncated: boolean
  /** Every waiting item. */
  total: number
  /**
   * Most waiting first, then the oldest item first; the items with no recorded author come last. `count` is every
   * waiting item of the author; `rows` holds those among the `PEOPLE_ROWS` longest waiting of all, so it can be shorter.
   */
  authors: { author: string | null; count: number; rows: ListRow[] }[]
}

type Written = { author: string | null; entry: Entry }

/**
 * Everything waiting on the owner, by who wrote the pull request. A record is read only for a draft that is carried,
 * the one kind of row that shows a finding.
 */
export function peopleDocument(
  items: readonly InboxItem[],
  truncated: boolean,
  deps: ListDeps,
  now: number,
): PeopleDocument {
  const waiting = entriesOf(items).sort(oldestFirst)
  const carried = new Set(waiting.slice(0, PEOPLE_ROWS))
  const figuresOf = deps.figuresFor([...carried].map((e) => e.item))
  const written: Written[] = waiting.map((entry) => ({
    author: authorFor(entry.item, deps),
    entry,
  }))
  const groups = new Map<string | null, Entry[]>()
  for (const { author, entry } of written) {
    const group = groups.get(author)
    if (group === undefined) groups.set(author, [entry])
    else group.push(entry)
  }
  const ordered = [...groups].sort(
    ([a, first], [b, second]) =>
      Number(a === null) - Number(b === null) ||
      second.length - first.length ||
      oldestFirst(first[0] as Entry, second[0] as Entry),
  )
  return {
    version: LISTS_VERSION,
    generatedAt: iso(now),
    truncated,
    total: written.length,
    authors: ordered.map(([author, entries]) => ({
      author,
      count: entries.length,
      rows: entries
        .filter((e) => carried.has(e))
        .map((e) => {
          const record = e.item.kind === 'draft_ready' ? recordFor(e.item, deps) : null
          return rowOf(e, { ...deps, authorOf: () => author }, record, figuresOf)
        }),
    })),
  }
}

export type BotsDocument = {
  version: typeof LISTS_VERSION
  generatedAt: string
  /** How far back the list goes, by when PRowlet last read a pull request. */
  days: number
  /** Every pull request from a bot that asked for the owner's review and was read in those days. */
  total: number
  /** There are more than `rows` carries. */
  truncated: boolean
  /** Newest read first, at most `BOT_ROWS`. */
  rows: { repo: string; number: number; why: string; at: string }[]
}

/** The oldest read time the Bots list still shows. */
export const botsSince = (now: number): number => now - BOT_DAYS * 24 * 60 * 60_000

/** The pull requests left alone because a bot opened them: only their name and when they were read are kept. */
export function botsDocument(
  skipped: { total: number; rows: readonly SkippedCheck[] },
  now: number,
): BotsDocument {
  return {
    version: LISTS_VERSION,
    generatedAt: iso(now),
    days: BOT_DAYS,
    total: skipped.total,
    truncated: skipped.total > skipped.rows.length,
    rows: skipped.rows.map((r) => ({
      repo: r.repo,
      number: r.number,
      why: failureSentence('bot_author'),
      at: iso(r.checkedAt),
    })),
  }
}

/** One group of Needs you: its oldest items, each with the findings of its pull request's newest review record. */
export function groupPageDocument(
  group: HomeGroupKey,
  items: readonly InboxItem[],
  truncated: boolean,
  deps: ListDeps,
  now: number,
): GroupPageDocument {
  const entries = entriesOf(items)
    .filter((e) => e.group === group)
    .sort(oldestFirst)
  const listed = entries.slice(0, GROUP_PAGE_ROWS)
  const figuresOf = deps.figuresFor(listed.map((e) => e.item))
  return {
    version: LISTS_VERSION,
    generatedAt: iso(now),
    truncated,
    group,
    part: GROUP_PART[group],
    total: entries.length,
    repos: reposOf(entries),
    rows: listed.map((e) => {
      const record = recordFor(e.item, deps)
      return { ...rowOf(e, deps, record, figuresOf), preview: previewOf(record, e.item.jobId) }
    }),
  }
}

export type FinishedRow = RowFigures & {
  id: number
  kind: NotifyKind
  repo: string | null
  number: number | null
  title: string
  /** What PRowlet recorded: for an approval, whether it carried comments; for a Comment, why it was not an approval; for a failure, why. */
  why: string | null
  counts: FindingCounts | null
  /** An approval that carried comments. */
  withComments: boolean
  author: string | null
  /** Changes asked and Approved only: what happened to the pull request since PRowlet spoke, from what the head-move pass stored; null when it never read the pull request. */
  since?: Since | null
  /** Where the pull request's review stands now: queued again (with its place) or being reviewed again; null when neither. */
  review: ReviewNow | null
  /** The Requested changes list only: whether PRowlet's request stands or was taken back, from the request ledger; null when the ledger has no row for the pull request. */
  request?: RequestState | null
  at: string
  url: string | null
}

/** A request for changes as the ledger says it stands (see `requestNow.ts`), with its time as text. */
export type RequestState = Omit<RequestNow, 'at'> & { at: string }

export function requestStateOf(row: StoredChangeRequest | null): RequestState | null {
  const now = requestNowOf(row)
  return now === null ? null : { ...now, at: iso(now.at) }
}

export type FinishedDocument = {
  version: typeof LISTS_VERSION
  generatedAt: string
  name: FinishedName
  /** The true count of this kind in the last 24 hours (the number Home and the sidebar show). */
  total: number
  /** The true counts of all four lists, for the tabs between them. */
  outcomes: {
    commented: number
    requested: number
    approved: number
    noFindings: number
    failed: number
  }
  /** More rows exist than `rows` carries. */
  truncated: boolean
  /** Newest first, at most `FINISHED_ROWS`. */
  rows: FinishedRow[]
  /** Approved only: the listed rows by what happened to them since (see `sinceNow.ts`). */
  tiles?: SinceTiles
  /** Approved only: pull requests that passed review and were not approved, from the newest Comment rows. */
  held?: {
    count: number
    cut: boolean
    /** How many distinct reasons there are; `reasons` lists at most `HELD_REASONS` of them, the commonest first. */
    reasonCount: number
    reasons: { sentence: string; count: number; pulls: string[] }[]
  }
}

/** The reason on a Comment row whose approval was held back; null for any other row. */
export function heldReason(row: Pick<StoredNotification, 'kind' | 'summary'>): string | null {
  return row.kind === 'posted' && row.summary !== null && row.summary.startsWith(REASON_PREFIX)
    ? row.summary
    : null
}

const HELD_PULLS = 3

/** What was held back from approval: how many of the newest Comment rows say so, and the distinct reasons. */
export function heldFrom(
  postedRows: readonly StoredNotification[],
  postedTotal: number,
): NonNullable<FinishedDocument['held']> {
  const reasons = new Map<string, { count: number; pulls: string[] }>()
  let count = 0
  for (const row of postedRows) {
    const reason = heldReason(row)
    if (reason === null) continue
    count += 1
    const sentence = cleanText(reason, 400)
    const entry = reasons.get(sentence) ?? { count: 0, pulls: [] }
    entry.count += 1
    // the first few pull requests behind a reason, so the owner can open them
    if (row.repo !== null && row.number !== null && entry.pulls.length < HELD_PULLS)
      entry.pulls.push(`${row.repo}#${row.number}`)
    reasons.set(sentence, entry)
  }
  return {
    count,
    cut: postedTotal > postedRows.length,
    reasonCount: reasons.size,
    reasons: [...reasons.entries()]
      .map(([sentence, entry]) => ({ sentence, count: entry.count, pulls: entry.pulls }))
      .sort((a, b) => b.count - a.count || (a.sentence < b.sentence ? -1 : 1))
      .slice(0, HELD_REASONS),
  }
}

/** One list of what ended in the last day: the rows the store returned (newest first) and the true count. */
export function finishedDocument(
  name: FinishedName,
  rows: readonly StoredNotification[],
  counts: NotificationCounts,
  authorOf: ListDeps['authorOf'],
  figuresOf: FiguresOf,
  now: number,
  held?: FinishedDocument['held'],
  sinceOf?: (row: SinceRow & { repo: string; number: number }) => Since | null,
  reviewOf?: (repo: string, number: number) => ReviewNow | null,
  requestOf?: (repo: string, number: number) => StoredChangeRequest | null,
): FinishedDocument {
  const total = counts[FINISHED_LISTS[name].count]
  const withSince =
    sinceOf !== undefined && (name === 'changes' || name === 'requested' || name === 'approved')
  const listed = rows.map((n) => {
    const item = itemOf(n, now)
    const since =
      withSince &&
      (n.kind === 'posted' || n.kind === 'approved') &&
      n.repo !== null &&
      n.number !== null
        ? sinceOf({
            kind: n.kind,
            jobId: n.jobId,
            headSha: n.headSha,
            at: n.createdAt,
            repo: n.repo,
            number: n.number,
          })
        : null
    return { n, item, since }
  })
  return {
    version: LISTS_VERSION,
    generatedAt: iso(now),
    name,
    total,
    outcomes: {
      commented: counts.posted,
      requested: counts.requested,
      approved: counts.approved,
      noFindings: counts.no_findings,
      failed: counts.failed,
    },
    truncated: total > rows.length,
    rows: listed.map(({ item, since }) => {
      return {
        id: item.id,
        kind: item.kind,
        repo: item.repo,
        number: item.number,
        title: item.title,
        why: item.why,
        counts: item.counts,
        withComments:
          item.kind === 'approved' && (item.why?.startsWith(APPROVED_WITH_PREFIX) ?? false),
        author:
          item.repo !== null && item.number !== null ? authorOf(item.repo, item.number) : null,
        ...(withSince ? { since } : {}),
        review:
          reviewOf === undefined || item.repo === null || item.number === null
            ? null
            : reviewOf(item.repo, item.number),
        ...(name === 'requested'
          ? {
              request:
                requestOf === undefined || item.repo === null || item.number === null
                  ? null
                  : requestStateOf(requestOf(item.repo, item.number)),
            }
          : {}),
        at: iso(item.at),
        url: item.url,
        ...figuresOf(item.jobId, item.raisedAt),
      }
    }),
    ...(withSince && name === 'approved'
      ? {
          tiles: tilesOf(
            listed.map(({ item, since }) => ({ repo: item.repo, number: item.number, since })),
          ),
        }
      : {}),
    ...(held === undefined ? {} : { held }),
  }
}

/** Why a pull request is in the backlog, in the words of its row. */
export const BACKLOG_WHY = {
  firstStart: 'Open at the first start',
  later: 'Found later, but already open before the first start',
} as const

export type BacklogRow = {
  id: number
  repo: string
  number: number
  title: string
  author: string | null
  /** One of `BACKLOG_WHY`: how the job came to be held back. */
  why: string
  /** When PRowlet first held the pull request back. */
  at: string
}

export type BacklogDocument = {
  version: typeof LISTS_VERSION
  generatedAt: string
  /** Every pull request in the backlog. */
  total: number
  /** More are waiting than `rows` carries. */
  truncated: boolean
  /** Oldest first, at most `BACKLOG_ROWS`. */
  rows: BacklogRow[]
}

/**
 * The backlog: the jobs the first start's listing held back, which wait until the owner asks. A job the first search
 * listed was open at the first start; one that arrived by notification afterwards was found later but was already
 * open before it.
 */
export function backlogDocument(jobs: readonly QueuedJob[], now: number): BacklogDocument {
  const waiting = jobs
    .filter((j) => j.state === 'backlog')
    .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
  return {
    version: LISTS_VERSION,
    generatedAt: iso(now),
    total: waiting.length,
    truncated: waiting.length > BACKLOG_ROWS,
    rows: waiting.slice(0, BACKLOG_ROWS).map((j) => ({
      id: j.id,
      repo: j.repo,
      number: j.number,
      title: cleanText(j.title, TITLE_MAX),
      author: j.author === '' ? null : cleanText(j.author, 80),
      why: j.source === 'search' ? BACKLOG_WHY.firstStart : BACKLOG_WHY.later,
      at: iso(j.createdAt),
    })),
  }
}
