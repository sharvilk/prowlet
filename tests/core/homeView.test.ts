// What Home shows beyond the lists, from fixed rows: each number and the cases where one is left out, the alert's growth
// condition, the per-hour chart, the groups for every reason PRowlet records, and the reads behind them on a real store.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { engineReason, failureSentence } from '../../src/core/history.js'
import {
  CHART_HOURS,
  GROUP_ROWS,
  GROWTH_MIN_ARRIVED,
  groupNeedsYou,
  groupOf,
  hourStart,
  homeDocument,
  homeView,
  median,
} from '../../src/core/homeView.js'
import type { HomeGroupKey, HomeInput } from '../../src/core/homeView.js'
import type { NewNotification } from '../../src/core/notifications.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import type { NeedsYouReason } from '../../src/core/publication-types.js'
import { INBOX_CANDIDATE_LIMIT, NO_NOTIFICATIONS, readInbox } from '../../src/core/views.js'
import type { InboxItem } from '../../src/core/views.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'

const NOW = Date.parse('2026-11-25T21:20:00Z')
const MIN = 60_000
const HOUR = 60 * MIN

let nextId = 1
const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: nextId++,
  kind: 'needs_you',
  repo: 'acme/api',
  number: nextId,
  title: 'A change',
  why: null,
  counts: null,
  at: NOW - HOUR,
  ageMs: HOUR,
  url: 'https://github.com/acme/api/pull/1',
  review: null,
  ...over,
})

const input = (over: Partial<HomeInput> = {}): HomeInput => ({
  now: NOW,
  zone: 'UTC',
  needsYou: [],
  queuedAt: [],
  backlog: 0,
  reviewing: [],
  next: [],
  nextMore: 0,
  arrivedAt: [],
  reviewed: [],
  last24h: NO_NOTIFICATIONS,
  today: NO_NOTIFICATIONS,
  cost: { reviews: 0, costUsd: null, partial: false },
  dailyCap: null,
  authorOf: () => null,
  ...over,
})

describe('the group of a waiting item', () => {
  // Written out on purpose: a reason moved to another group must fail here, not follow the code.
  const EXPECTED: Record<NeedsYouReason, HomeGroupKey> = {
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
  }

  for (const [reason, group] of Object.entries(EXPECTED)) {
    it(`puts ${reason} in ${group}`, () => {
      const sentence = NEEDS_YOU_SUMMARIES[reason as NeedsYouReason]
      assert.equal(groupOf({ kind: 'needs_you', why: sentence, counts: null }), group)
    })
  }

  it('puts the engine reasons a review never ran for in their groups, and any other sentence in Other', () => {
    const why = (kind: Parameters<typeof engineReason>[0]): string | null =>
      failureSentence(engineReason(kind))
    const of = (text: string | null): HomeGroupKey =>
      groupOf({ kind: 'needs_you', why: text, counts: null })
    assert.equal(of(why('too-big')), 'too_big')
    assert.equal(of(why('prompt-too-large')), 'too_big')
    assert.equal(of(why('review-md-hit')), 'forks')
    assert.equal(of(why('outside-read')), 'other')
    assert.equal(of(why('unreadable-tree')), 'other')
    assert.equal(of('Something PRowlet has never said'), 'other')
    assert.equal(of(null), 'other')
  })

  it('puts a draft by its worst finding: blockers, then majors, then everything lighter or unknown', () => {
    const draft = (counts: InboxItem['counts']): HomeGroupKey =>
      groupOf({ kind: 'draft_ready', why: null, counts })
    assert.equal(draft({ blocker: 1, major: 4 }), 'blockers')
    assert.equal(draft({ major: 2, nit: 9 }), 'majors')
    assert.equal(draft({ minor: 1 }), 'minors')
    assert.equal(draft({ nit: 3, question: 1 }), 'minors')
    assert.equal(draft({ blocker: 0, major: 0 }), 'minors')
    assert.equal(draft(null), 'minors')
  })

  it('ignores the sentence of a draft: it is grouped by findings', () => {
    assert.equal(
      groupOf({
        kind: 'draft_ready',
        why: NEEDS_YOU_SUMMARIES.sensitive_files,
        counts: { major: 1 },
      }),
      'majors',
    )
  })
})

describe('the groups', () => {
  it('lists drafts first by severity then your call by reason, leaves empty groups out and counts what each holds', () => {
    const groups = groupNeedsYou(
      [
        item({ kind: 'needs_you', why: NEEDS_YOU_SUMMARIES.fork }),
        item({ kind: 'draft_ready', counts: { nit: 1 } }),
        item({ kind: 'draft_ready', counts: { blocker: 1 } }),
        item({ kind: 'needs_you', why: NEEDS_YOU_SUMMARIES.sensitive_files }),
        item({ kind: 'needs_you', why: 'unknown sentence' }),
        item({ kind: 'draft_ready', counts: { blocker: 2 } }),
      ],
      () => null,
    )
    assert.deepEqual(
      groups.map((g) => [g.key, g.part, g.count]),
      [
        ['blockers', 'draft', 2],
        ['minors', 'draft', 1],
        ['sensitive', 'call', 1],
        ['forks', 'call', 1],
        ['other', 'call', 1],
      ],
    )
  })

  it('shows the oldest rows first, at most four, and says how many more; the author is asked for the shown rows only', () => {
    const asked: string[] = []
    const items = Array.from({ length: 7 }, (_, i) =>
      item({
        kind: 'draft_ready',
        counts: { blocker: 1 },
        number: 100 + i,
        at: NOW - (i + 1) * MIN,
        repo: i < 5 ? 'acme/api' : 'acme/web',
      }),
    )
    const [group] = groupNeedsYou(items, (repo, number) => {
      asked.push(`${repo}#${number}`)
      return 'sam'
    })
    assert.equal(group?.count, 7)
    assert.equal(group?.rows.length, GROUP_ROWS)
    assert.deepEqual(
      group?.rows.map((r) => r.number),
      [106, 105, 104, 103],
    )
    assert.equal(group?.more, 3)
    assert.equal(group?.oldestAt, NOW - 7 * MIN)
    assert.equal(asked.length, 4)
    assert.deepEqual(group?.repos, [
      { repo: 'acme/api', count: 5 },
      { repo: 'acme/web', count: 2 },
    ])
    assert.equal(group?.rows[0]?.author, 'sam')
  })

  it('names at most three repositories, the busiest first', () => {
    const items = ['a/a', 'b/b', 'b/b', 'c/c', 'c/c', 'c/c', 'd/d'].map((repo) =>
      item({ kind: 'draft_ready', repo, counts: { major: 1 } }),
    )
    const [group] = groupNeedsYou(items, () => null)
    assert.deepEqual(group?.repos, [
      { repo: 'c/c', count: 3 },
      { repo: 'b/b', count: 2 },
      { repo: 'a/a', count: 1 },
    ])
  })

  it('keeps a notice about PRowlet itself in Other, with no author asked for', () => {
    const [group] = groupNeedsYou(
      [item({ repo: null, number: null, url: null, title: 'Reviews keep failing' })],
      () => assert.fail('asked an author of a notice'),
    )
    assert.equal(group?.key, 'other')
    assert.equal(group?.rows[0]?.author, null)
  })
})

describe('the five numbers', () => {
  it('counts what waits, the drafts and your call, and what arrived in the last hour', () => {
    const home = homeView(
      input({
        needsYou: [
          item({ kind: 'draft_ready', at: NOW - 10 * MIN }),
          item({ kind: 'draft_ready', at: NOW - 3 * HOUR }),
          item({ kind: 'needs_you', at: NOW - 59 * MIN }),
          item({ kind: 'needs_you', at: NOW - HOUR }),
        ],
      }),
    )
    assert.deepEqual(home.kpis.needsYou, { total: 4, drafts: 2, yourCall: 2, newLastHour: 2 })
  })

  it('counts the queue apart from the backlog and names the oldest queued job; with none queued it names no age', () => {
    const queued = homeView(input({ queuedAt: [NOW - 5 * MIN, NOW - 50 * MIN], backlog: 9 }))
    assert.deepEqual(queued.kpis.queue, {
      queued: 2,
      backlog: 9,
      oldestQueuedAt: NOW - 50 * MIN,
    })
    const none = homeView(input({ backlog: 4 }))
    assert.deepEqual(none.kpis.queue, { queued: 0, backlog: 4, oldestQueuedAt: null })
  })

  it('counts the reviews finished and the requests found in the last hour, not the hour before', () => {
    const home = homeView(
      input({
        arrivedAt: [NOW - 2 * HOUR, NOW - 30 * MIN, NOW - 10 * MIN, NOW - 61 * MIN],
        reviewed: [
          { at: NOW - 90 * MIN, waitMs: 1 },
          { at: NOW - 59 * MIN, waitMs: 1 },
        ],
      }),
    )
    assert.deepEqual(home.kpis.reviewed, { lastHour: 1, arrivedLastHour: 2 })
  })

  it('takes the median wait of the reviews that have one, the mean of the middle two for an even count', () => {
    const odd = homeView(
      input({
        reviewed: [
          { at: NOW, waitMs: 3 * HOUR },
          { at: NOW, waitMs: HOUR },
          { at: NOW, waitMs: 2 * HOUR },
        ],
      }),
    )
    assert.deepEqual(odd.kpis.wait, { medianMs: 2 * HOUR, reviews: 3 })
    const even = homeView(
      input({
        reviewed: [
          { at: NOW, waitMs: HOUR },
          { at: NOW, waitMs: 3 * HOUR },
        ],
      }),
    )
    assert.equal(even.kpis.wait.medianMs, 2 * HOUR)
    assert.equal(median([]), null)
  })

  it('leaves the median wait out when no finished review has one (none finished, or each was asked for again)', () => {
    assert.deepEqual(homeView(input()).kpis.wait, { medianMs: null, reviews: 0 })
    const asked = homeView(input({ reviewed: [{ at: NOW, waitMs: null }] }))
    assert.deepEqual(asked.kpis.wait, { medianMs: null, reviews: 0 })
  })

  it('gives the cost, the reviews today and the cap, and leaves the cap out when there is none', () => {
    const home = homeView(
      input({ cost: { reviews: 12, costUsd: 3.5, partial: true }, dailyCap: 40 }),
    )
    assert.deepEqual(home.kpis.today, { reviews: 12, costUsd: 3.5, partial: true, dailyCap: 40 })
    assert.equal(homeView(input()).kpis.today.dailyCap, null)
    assert.equal(homeView(input()).kpis.today.costUsd, null)
  })
})

describe('whether the queue is growing', () => {
  const arrived = (n: number): number[] => Array.from({ length: n }, (_, i) => NOW - (i + 1) * MIN)
  const finished = (n: number): { at: number; waitMs: number }[] =>
    Array.from({ length: n }, (_, i) => ({ at: NOW - (i + 1) * MIN, waitMs: 1 }))

  it('is set when at least six requests came in three hours, twice as many as were reviewed, and something is queued', () => {
    const home = homeView(
      input({ queuedAt: [NOW], arrivedAt: arrived(GROWTH_MIN_ARRIVED), reviewed: finished(3) }),
    )
    assert.deepEqual(home.growing, { arrived: 6, reviewed: 3, hours: 3 })
  })

  it('is not set with fewer than six requests, with reviews keeping up, or with nothing queued', () => {
    assert.equal(
      homeView(input({ queuedAt: [NOW], arrivedAt: arrived(5), reviewed: [] })).growing,
      null,
    )
    assert.equal(
      homeView(input({ queuedAt: [NOW], arrivedAt: arrived(8), reviewed: finished(5) })).growing,
      null,
    )
    assert.equal(homeView(input({ arrivedAt: arrived(20), reviewed: [] })).growing, null)
  })

  it('looks at the last three hours only', () => {
    const old = Array.from({ length: 10 }, () => NOW - 4 * HOUR)
    assert.equal(homeView(input({ queuedAt: [NOW], arrivedAt: old })).growing, null)
  })
})

describe('the chart', () => {
  it('has seven hourly buckets ending with the hour in progress, each with its count of arrived and reviewed', () => {
    const home = homeView(
      input({
        arrivedAt: [NOW - 5 * MIN, NOW - 25 * MIN, NOW - 80 * MIN, NOW - 7 * HOUR],
        reviewed: [{ at: NOW - 10 * MIN, waitMs: 1 }],
      }),
    )
    assert.equal(home.chart.length, CHART_HOURS)
    assert.deepEqual(
      home.chart.map((b) => b.label),
      ['15:00', '16:00', '17:00', '18:00', '19:00', '20:00', '21:00'],
    )
    // NOW is 21:20: the 21:00 bucket holds the last 20 minutes; 20:00 sharp belongs to the 20:00 bucket.
    assert.deepEqual(
      home.chart.map((b) => [b.arrived, b.reviewed]),
      [
        [0, 0],
        [0, 0],
        [0, 0],
        [0, 0],
        [0, 0],
        [2, 0],
        [1, 1],
      ],
    )
  })

  it('cuts the hours on the owner clock, so a zone with a half-hour offset has its hours at :30 UTC', () => {
    const home = homeView(input({ zone: 'Asia/Kolkata' }))
    assert.equal(home.chart.at(-1)?.label, '02:00')
    assert.equal(home.chart.at(-1)?.start, Date.parse('2026-11-25T20:30:00Z'))
    assert.equal(hourStart(NOW, 'Asia/Kolkata'), Date.parse('2026-11-25T20:30:00Z'))
    assert.equal(hourStart(NOW, 'UTC'), Date.parse('2026-11-25T21:00:00Z'))
  })
})

describe('the counts', () => {
  it('gives the last day by list and what ended each way today', () => {
    const home = homeView(
      input({
        needsYou: [item(), item()],
        last24h: {
          draft_ready: 9,
          needs_you: 8,
          no_findings: 7,
          approved: 6,
          posted: 5,
          failed: 4,
        },
        today: {
          draft_ready: 3,
          needs_you: 2,
          no_findings: 1,
          approved: 12,
          posted: 11,
          failed: 10,
        },
      }),
    )
    assert.deepEqual(home.last24h, {
      needsYou: 2,
      changesAsked: 5,
      approved: 6,
      noFindings: 7,
      failed: 4,
    })
    assert.deepEqual(home.doneToday, {
      changesAsked: 11,
      approved: 12,
      draftsLeft: 3,
      noFindings: 1,
      yourCall: 2,
      failed: 10,
    })
  })

  it('writes every time in the document as ISO text', () => {
    const doc = homeDocument(
      homeView(
        input({
          needsYou: [item({ kind: 'draft_ready', counts: { major: 1 } })],
          queuedAt: [NOW - MIN],
          reviewing: [{ repo: 'acme/api', number: 1, title: 't', at: NOW - 3 * MIN, url: null }],
        }),
      ),
    )
    assert.equal(doc.kpis.queue.oldestQueuedAt, new Date(NOW - MIN).toISOString())
    assert.equal(doc.reviewing[0]?.at, new Date(NOW - 3 * MIN).toISOString())
    assert.equal(doc.chart[0]?.start, '2026-11-25T15:00:00.000Z')
    assert.equal(typeof doc.groups[0]?.oldestAt, 'string')
  })
})

describe('readInbox: Home over a real store', () => {
  let store: WatchStore
  beforeEach(async () => {
    store = await openWatchStore(':memory:')
  })
  afterEach(() => store.close())

  const newJob = (over: Partial<NewJob> = {}): NewJob => ({
    repo: 'acme/api',
    number: 1,
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    baseRef: 'main',
    title: 'Retry the upload',
    author: 'sam',
    via: 'user',
    state: 'queued',
    source: 'notification',
    ...over,
  })
  const addJob = (job: NewJob, at: number): void => {
    store.saveCheck(
      {
        repo: job.repo,
        number: job.number,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: at,
        fingerprint: null,
        detail: null,
      },
      job,
    )
  }
  const raise = (over: Partial<NewNotification>, at = NOW - 2 * HOUR): number => {
    const id = store.raiseNotification({
      kind: 'draft_ready',
      jobId: null,
      repo: 'acme/api',
      number: 1,
      headSha: 'a'.repeat(40),
      title: 'Retry the upload',
      summary: null,
      counts: { blocker: 1 },
      reviewId: '7',
      condition: null,
      episode: null,
      dry: false,
      createdAt: at,
      ...over,
    }) as number
    store.markSent(id, at)
    return id
  }
  const read = (dailyCap: number | null = null) =>
    readInbox(store, { held: true, pid: 1 }, 'UTC', NOW, dailyCap)

  it('is empty on an empty store, with no number made up', () => {
    const { home } = read()
    assert.deepEqual(home.groups, [])
    assert.deepEqual(home.kpis.queue, { queued: 0, backlog: 0, oldestQueuedAt: null })
    assert.deepEqual(home.kpis.wait, { medianMs: null, reviews: 0 })
    assert.equal(home.growing, null)
    assert.deepEqual(home.reviewing, [])
    assert.equal(
      home.chart.every((b) => b.arrived === 0 && b.reviewed === 0),
      true,
    )
    assert.equal(home.kpis.today.dailyCap, null)
  })

  it('reads the author from the pull request job, the queue and the running review from the jobs, and the cap from the caller', () => {
    addJob(newJob(), NOW - 3 * HOUR)
    raise({})
    addJob(newJob({ number: 2, title: 'Second', state: 'queued' }), NOW - 20 * MIN)
    addJob(newJob({ number: 3, title: 'Third', state: 'backlog' }), NOW - 10 * MIN)
    const { home } = read(40)
    assert.equal(home.groups[0]?.key, 'blockers')
    assert.equal(home.groups[0]?.rows[0]?.author, 'sam')
    assert.equal(home.kpis.queue.queued, 2)
    assert.equal(home.kpis.queue.backlog, 1)
    assert.equal(home.kpis.queue.oldestQueuedAt, NOW - 3 * HOUR)
    assert.deepEqual(
      home.next.map((j) => j.number),
      [1, 2],
    )
    assert.equal(home.kpis.today.dailyCap, 40)
    const claimed = store.claimNext(NOW - MIN)
    assert.equal(claimed?.number, 1)
    const after = read().home
    assert.deepEqual(
      after.reviewing.map((j) => [j.repo, j.number, j.at]),
      [['acme/api', 1, NOW - MIN]],
    )
    assert.deepEqual(
      after.next.map((j) => j.number),
      [2],
    )
  })

  it('counts true totals for the last day, which the ten newest recent rows could not', () => {
    for (let n = 0; n < 15; n++) {
      raise({ kind: 'approved', number: 100 + n, counts: null, reviewId: '1' }, NOW - 2 * HOUR)
    }
    raise({ kind: 'approved', number: 500, counts: null, reviewId: '1' }, NOW - 30 * HOUR)
    const view = read()
    assert.equal(view.recent.length, 10)
    assert.equal(view.home.last24h.approved, 15)
    assert.equal(view.home.doneToday.approved, 15)
  })

  it('starts "today" at the owner midnight', () => {
    raise({ kind: 'approved', number: 5, counts: null }, Date.parse('2026-11-25T00:30:00Z'))
    raise({ kind: 'approved', number: 6, counts: null }, Date.parse('2026-11-24T23:30:00Z'))
    const { home } = read()
    assert.equal(home.doneToday.approved, 1)
    assert.equal(home.last24h.approved, 2)
  })

  it('does not look at more than the candidate limit of waiting rows to group', () => {
    assert.ok(INBOX_CANDIDATE_LIMIT > GROUP_ROWS)
  })
})
