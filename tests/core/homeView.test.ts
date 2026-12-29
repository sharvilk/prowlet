// What Home shows beyond the lists, from fixed rows: each number and the cases where one is left out, the alert's growth
// condition, the per-hour chart, the groups for every reason PRowlet records, and the reads behind them on a real store.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { REVIEW_STARTED } from '../../src/core/rowFigures.js'
import { engineReason, failureSentence } from '../../src/core/history.js'
import {
  CHART_HOURS,
  GROUP_ROWS,
  listedJobIds,
  GROWTH_MIN_ARRIVED,
  groupNeedsYou,
  groupOf,
  homeDocument,
  homeView,
  median,
} from '../../src/core/homeView.js'
import type { HomeGroupKey, HomeInput } from '../../src/core/homeView.js'
import type { NewNotification } from '../../src/core/notifications.js'
import {
  NEEDS_YOU_SUMMARIES,
  unlistedExtensionSentence,
} from '../../src/core/publication-policy.js'
import type { NeedsYouReason } from '../../src/core/publication-types.js'
import {
  INBOX_CANDIDATE_LIMIT,
  INBOX_VERSION,
  inboxDocument,
  NO_NOTIFICATIONS,
  readInbox,
} from '../../src/core/views.js'
import type { InboxItem } from '../../src/core/views.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { NO_FIGURES } from '../../src/core/rowFigures.js'
import { hourStart, startOfLocalDay } from '../../src/core/zonedTime.js'

const NOW = Date.parse('2026-11-25T21:20:00Z')
const MIN = 60_000
const HOUR = 60 * MIN

let nextId = 1
const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: nextId++,
  jobId: null,
  kind: 'needs_you',
  repo: 'acme/api',
  number: nextId,
  title: 'A change',
  why: null,
  counts: null,
  at: NOW - HOUR,
  raisedAt: NOW - HOUR,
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
  outcomes24h: NO_NOTIFICATIONS,
  finished: { commented: [], requested: [], approved: [], noFindings: [], failed: [] },
  finishedByRepo: [],
  watched: [],
  today: NO_NOTIFICATIONS,
  endedToday: NO_NOTIFICATIONS,
  cost: { reviews: 0, costUsd: null, partial: false },
  dailyCap: null,
  authorOf: () => null,
  figuresOf: () => NO_FIGURES,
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
    note_set_aside: 'other',
  }

  for (const [reason, group] of Object.entries(EXPECTED)) {
    it(`puts ${reason} in ${group}`, () => {
      const sentence = NEEDS_YOU_SUMMARIES[reason as NeedsYouReason]
      assert.equal(groupOf({ kind: 'needs_you', why: sentence, counts: null }), group)
    })
  }

  it('puts the sentence that names an unlisted extension in the same group as the fixed one', () => {
    for (const ext of ['yml', 'png', 'x']) {
      assert.equal(
        groupOf({ kind: 'needs_you', why: unlistedExtensionSentence(ext), counts: null }),
        'sensitive',
      )
    }
    assert.equal(
      groupOf({ kind: 'needs_you', why: 'The change touches a `.yml` file.', counts: null }),
      'other',
    )
  })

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

  it('puts a draft by its worst finding: blockers, then majors, then everything lighter', () => {
    const draft = (counts: InboxItem['counts']): HomeGroupKey =>
      groupOf({ kind: 'draft_ready', why: null, counts })
    assert.equal(draft({ blocker: 1, major: 4 }), 'blockers')
    assert.equal(draft({ major: 2, nit: 9 }), 'majors')
    assert.equal(draft({ minor: 1 }), 'minors')
    assert.equal(draft({ nit: 3, question: 1 }), 'minors')
    assert.equal(draft({ blocker: 0, major: 0, minor: 1 }), 'minors')
  })

  it('puts a draft with no recorded severity in its own group, not with the minor ones', () => {
    const draft = (counts: InboxItem['counts']): HomeGroupKey =>
      groupOf({ kind: 'draft_ready', why: null, counts })
    assert.equal(draft({ blocker: 0, major: 0 }), 'unrated')
    assert.equal(draft({}), 'unrated')
    assert.equal(draft(null), 'unrated')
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
      () => NO_FIGURES,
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

  it('has a row for every item while so few wait that Home lists them one by one', () => {
    const items = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        item({ kind: 'draft_ready', counts: { major: 1 }, number: i + 1, jobId: i + 1 }),
      )
    const rows = (count: number) =>
      groupNeedsYou(
        items(count),
        () => null,
        () => NO_FIGURES,
      )[0]
    assert.deepEqual([rows(10)?.rows.length, rows(10)?.more], [10, 0])
    assert.deepEqual([rows(11)?.rows.length, rows(11)?.more], [GROUP_ROWS, 7])
    // their figures are read for the same rows
    assert.deepEqual([listedJobIds(items(10)).length, listedJobIds(items(11)).length], [10, 4])
  })

  it('shows the oldest rows first, at most four, and says how many more; the author is asked for the shown rows only', () => {
    const asked: string[] = []
    // more than Home lists one by one
    const others = Array.from({ length: 4 }, () =>
      item({ kind: 'draft_ready', counts: { nit: 1 } }),
    )
    const items = Array.from({ length: 7 }, (_, i) =>
      item({
        kind: 'draft_ready',
        counts: { blocker: 1 },
        number: 100 + i,
        at: NOW - (i + 1) * MIN,
        repo: i < 5 ? 'acme/api' : 'acme/web',
      }),
    )
    const [group] = groupNeedsYou(
      [...items, ...others],
      (repo, number) => {
        if (number !== null && number >= 100) asked.push(`${repo}#${number}`)
        return 'sam'
      },
      () => NO_FIGURES,
    )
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
    const [group] = groupNeedsYou(
      items,
      () => null,
      () => NO_FIGURES,
    )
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
      () => NO_FIGURES,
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

  it('counts the last-hour figures from just after an hour ago: exactly an hour ago is out, a millisecond later is in', () => {
    const home = homeView(
      input({
        arrivedAt: [NOW - HOUR, NOW - HOUR + 1],
        reviewed: [
          { at: NOW - HOUR, waitMs: 1 },
          { at: NOW - HOUR + 1, waitMs: 1 },
        ],
        needsYou: [item({ at: NOW - HOUR }), item({ at: NOW - HOUR + 1 })],
      }),
    )
    assert.equal(home.kpis.reviewed.arrivedLastHour, 1)
    assert.equal(home.kpis.reviewed.lastHour, 1)
    assert.equal(home.kpis.needsYou.newLastHour, 1)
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

  it('is set at exactly twice the reviews and not just under it', () => {
    const atTwice = homeView(
      input({ queuedAt: [NOW], arrivedAt: arrived(6), reviewed: finished(3) }),
    )
    assert.deepEqual(atTwice.growing, { arrived: 6, reviewed: 3, hours: 3 })
    const justUnder = homeView(
      input({ queuedAt: [NOW], arrivedAt: arrived(7), reviewed: finished(4) }),
    )
    assert.equal(justUnder.growing, null)
  })

  it('counts an arrival at exactly three hours ago out and one a millisecond later in', () => {
    const base = arrived(5)
    const out = homeView(input({ queuedAt: [NOW], arrivedAt: [...base, NOW - 3 * HOUR] }))
    assert.equal(out.growing, null)
    const inside = homeView(input({ queuedAt: [NOW], arrivedAt: [...base, NOW - 3 * HOUR + 1] }))
    assert.deepEqual(inside.growing, { arrived: 6, reviewed: 0, hours: 3 })
  })

  it('counts a review finished at exactly three hours ago out and one a millisecond later in', () => {
    const six = arrived(6)
    const recent = finished(3)
    const out = homeView(
      input({
        queuedAt: [NOW],
        arrivedAt: six,
        reviewed: [...recent, { at: NOW - 3 * HOUR, waitMs: 1 }],
      }),
    )
    assert.deepEqual(out.growing, { arrived: 6, reviewed: 3, hours: 3 })
    const inside = homeView(
      input({
        queuedAt: [NOW],
        arrivedAt: six,
        reviewed: [...recent, { at: NOW - 3 * HOUR + 1, waitMs: 1 }],
      }),
    )
    assert.equal(inside.growing, null)
  })

  it('looks at the last three hours only', () => {
    const old = Array.from({ length: 10 }, () => NOW - 4 * HOUR)
    assert.equal(homeView(input({ queuedAt: [NOW], arrivedAt: old })).growing, null)
  })
})

describe('the chart', () => {
  it('has eleven hourly buckets ending with the hour in progress, each with its count of arrived and reviewed', () => {
    const home = homeView(
      input({
        arrivedAt: [NOW - 5 * MIN, NOW - 25 * MIN, NOW - 80 * MIN, NOW - 11 * HOUR],
        reviewed: [{ at: NOW - 10 * MIN, waitMs: 1 }],
      }),
    )
    assert.equal(home.chart.length, CHART_HOURS)
    assert.deepEqual(
      home.chart.map((b) => b.label),
      [
        '11:00',
        '12:00',
        '13:00',
        '14:00',
        '15:00',
        '16:00',
        '17:00',
        '18:00',
        '19:00',
        '20:00',
        '21:00',
      ],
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
        [0, 0],
        [0, 0],
        [0, 0],
        [0, 0],
        [2, 0],
        [1, 1],
      ],
    )
  })

  it('marks only the hour in progress as partial', () => {
    const home = homeView(input())
    assert.deepEqual(
      home.chart.map((b) => b.partial),
      [false, false, false, false, false, false, false, false, false, false, true],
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

describe('the repositories of the sidebar', () => {
  it('lists a repository once whatever case the settings, a notice and a finished row spell it in', () => {
    const home = homeView(
      input({
        needsYou: [item({ id: 1, repo: 'Acme/API' }), item({ id: 2, repo: 'Acme/API', number: 9 })],
        finishedByRepo: [
          { repo: 'acme/api', n: 3 },
          { repo: 'ACME/Api', n: 1 },
        ],
        watched: ['acme/api', 'acme/web'],
      }),
    )
    assert.deepEqual(
      home.repos.map((r) => [r.repo.toLowerCase(), r.waiting, r.finished]),
      [
        ['acme/api', 2, 4],
        ['acme/web', 0, 0],
      ],
    )
    assert.equal(home.repos.length, 2)
    assert.equal(
      home.repos[0]?.repo,
      'Acme/API',
      "the stored spelling wins over the settings' lower case",
    )
  })
})

describe('the counts', () => {
  it('gives the last day by list and what ended each way today', () => {
    const home = homeView(
      input({
        needsYou: [item(), item()],
        outcomes24h: {
          draft_ready: 9,
          needs_you: 8,
          no_findings: 7,
          approved: 6,
          posted: 5,
          requested: 0,
          failed: 4,
        },
        today: {
          draft_ready: 3,
          needs_you: 2,
          no_findings: 1,
          approved: 12,
          posted: 11,
          requested: 0,
          failed: 10,
        },
      }),
    )
    assert.equal(home.kpis.needsYou.total, 2)
    assert.deepEqual(home.outcomes24h, {
      commented: 5,
      requested: 0,
      approved: 6,
      noFindings: 7,
      failed: 4,
    })
    assert.deepEqual(home.doneToday, {
      commented: 11,
      requested: 0,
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
          reviewing: [
            {
              repo: 'acme/api',
              number: 1,
              title: 't',
              at: NOW - 3 * MIN,
              url: null,
              ...NO_FIGURES,
            },
          ],
        }),
      ),
    )
    assert.equal(doc.kpis.queue.oldestQueuedAt, new Date(NOW - MIN).toISOString())
    assert.equal(doc.reviewing[0]?.at, new Date(NOW - 3 * MIN).toISOString())
    assert.equal(doc.chart[0]?.start, '2026-11-25T11:00:00.000Z')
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

  it('counts the oldest waiting review of a dry-run job put back in the queue from its revival', () => {
    addJob(newJob(), NOW - 3 * 24 * HOUR)
    const claimed = store.claimNext(NOW - 3 * 24 * HOUR + MIN)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', NOW - 3 * 24 * HOUR + 2 * MIN, 1, true)
    assert.equal(store.requeueDryReviews(NOW - 5 * MIN), 1)
    const { home } = read()
    assert.equal(home.kpis.queue.queued, 1)
    assert.equal(home.kpis.queue.oldestQueuedAt, NOW - 5 * MIN)
  })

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
    assert.equal(view.home.outcomes24h.approved, 15)
    assert.equal(view.home.doneToday.approved, 15)
  })

  it('starts "today" at the owner midnight', () => {
    raise({ kind: 'approved', number: 5, counts: null }, Date.parse('2026-11-25T00:30:00Z'))
    raise({ kind: 'approved', number: 6, counts: null }, Date.parse('2026-11-24T23:30:00Z'))
    const { home } = read()
    assert.equal(home.doneToday.approved, 1)
    assert.equal(home.outcomes24h.approved, 2)
  })

  it('does not look at more than the candidate limit of waiting rows to group, and says so', () => {
    for (let n = 1; n <= INBOX_CANDIDATE_LIMIT + 1; n++) {
      raise(
        { kind: 'needs_you', counts: null, number: n, summary: NEEDS_YOU_SUMMARIES.fork },
        NOW - 2 * HOUR - n,
      )
    }
    const view = read()
    assert.equal(view.truncated, true)
    assert.equal(view.home.kpis.needsYou.total, INBOX_CANDIDATE_LIMIT)
    assert.equal(
      view.home.groups.reduce((sum, g) => sum + g.count, 0),
      INBOX_CANDIDATE_LIMIT,
    )
  })

  it('does not count what the first start listed as requests found, even after the owner promotes it', () => {
    addJob(newJob({ number: 1, state: 'backlog' }), NOW - 30 * HOUR)
    addJob(newJob({ number: 2, state: 'backlog' }), NOW - 30 * HOUR)
    assert.equal(store.promoteBacklog('acme/api', 1, NOW - 10 * MIN), true)
    addJob(newJob({ number: 3 }), NOW - 20 * MIN)
    const { home } = read()
    // Created inside the window for this test, so only what it is decides.
    assert.equal(home.kpis.reviewed.arrivedLastHour, 1)
    assert.equal(
      home.chart.reduce((sum, b) => sum + b.arrived, 0),
      1,
    )
  })

  it('counts a job superseded before it ran as found', () => {
    addJob(newJob({ number: 1, headSha: 'a'.repeat(40) }), NOW - 30 * MIN)
    addJob(newJob({ number: 1, headSha: 'c'.repeat(40) }), NOW - 20 * MIN)
    assert.deepEqual(
      store.listJobs(['superseded']).map((j) => j.headSha[0]),
      ['a'],
    )
    assert.equal(read().home.kpis.reviewed.arrivedLastHour, 2)
  })

  it('does not count a dry run as reviewed, in the number, the chart, the growth ratio or the median', () => {
    addJob(newJob({ number: 1 }), NOW - 50 * MIN)
    addJob(newJob({ number: 2, headSha: 'c'.repeat(40) }), NOW - 40 * MIN)
    const wet = store.claimNext(NOW - 30 * MIN)
    // the start the wait is counted to
    store.addEvent(
      {
        kind: 'review_started',
        repo: wet!.repo,
        number: wet!.number,
        headSha: wet!.headSha,
        detail: REVIEW_STARTED,
      },
      NOW - 30 * MIN,
    )
    store.finish(wet!.id, 'done', NOW - 25 * MIN, 0, false)
    const dry = store.claimNext(NOW - 20 * MIN)
    store.finish(dry!.id, 'done', NOW - 15 * MIN, 0, true)
    const { home } = read()
    assert.equal(home.kpis.reviewed.lastHour, 1)
    assert.equal(home.kpis.wait.reviews, 1)
    assert.equal(
      home.chart.reduce((sum, b) => sum + b.reviewed, 0),
      1,
    )
  })

  it('measures a promoted job from when it was promoted: not the median, and not the oldest wait or the found-ago', () => {
    addJob(newJob({ number: 1, state: 'backlog' }), NOW - 40 * HOUR)
    store.promoteBacklog('acme/api', 1, NOW - 10 * MIN)
    addJob(newJob({ number: 2, headSha: 'c'.repeat(40) }), NOW - 25 * MIN)
    const queued = read().home
    assert.equal(queued.kpis.queue.oldestQueuedAt, NOW - 25 * MIN)
    assert.deepEqual(
      queued.next.map((j) => [j.number, j.at]),
      [
        [1, NOW - 10 * MIN],
        [2, NOW - 25 * MIN],
      ],
    )
    const claimed = store.claimNext(NOW - 5 * MIN)
    assert.equal(claimed?.number, 1)
    store.finish(claimed!.id, 'done', NOW - 4 * MIN, 0)
    assert.deepEqual(read().home.kpis.wait, { medianMs: null, reviews: 0 })
  })

  it('keeps the inbox document at version 2 with the home block in it', () => {
    assert.equal(INBOX_VERSION, 2)
    const doc = inboxDocument(read())
    assert.equal(doc.version, 2)
    assert.ok(doc.home.kpis.needsYou !== undefined && doc.home.kpis.queue !== undefined)
  })

  it('starts "today" at the owner midnight on a day the clocks change', () => {
    const LA = 'America/Los_Angeles'
    // 2026-03-08 is 23 hours long in Los Angeles; it is 12:00 PDT.
    const spring = Date.parse('2026-03-08T19:00:00Z')
    raise({ kind: 'approved', number: 5, counts: null }, Date.parse('2026-03-08T08:30:00Z'))
    raise({ kind: 'approved', number: 6, counts: null }, Date.parse('2026-03-08T07:30:00Z'))
    const read2 = (now: number, zone: string) =>
      readInbox(store, { held: true, pid: 1 }, zone, now, null).home
    assert.equal(read2(spring, LA).doneToday.approved, 1)
    assert.equal(startOfLocalDay(spring, LA), Date.parse('2026-03-08T08:00:00Z'))
    // 2026-11-01 is 25 hours long; it is 12:00 PST.
    const fall = Date.parse('2026-11-01T20:00:00Z')
    raise({ kind: 'approved', number: 7, counts: null }, Date.parse('2026-11-01T07:30:00Z'))
    raise({ kind: 'approved', number: 8, counts: null }, Date.parse('2026-11-01T06:30:00Z'))
    assert.equal(read2(fall, LA).doneToday.approved, 1)
    assert.equal(startOfLocalDay(fall, LA), Date.parse('2026-11-01T07:00:00Z'))
  })
})
