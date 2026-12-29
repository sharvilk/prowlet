import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  NO_FIGURES,
  REVIEW_STARTED,
  figuresFrom,
  requestedAt,
  waitingSince,
} from '../../src/core/rowFigures.js'
import type { PassUsage } from '../../src/core/usage.js'
import { readInbox, usageView } from '../../src/core/views.js'
import { failedByDay } from '../../src/core/views.js'
import type { NewJob, WatchStore } from '../../src/core/watch-ports.js'
import {
  LIST_FAILED_SINCE_SQL,
  PULL_AUTHORS_SQL,
  REVIEW_RUN_JOBS_SQL,
  REVIEW_RUN_USAGE_SQL,
  openWatchStore,
} from '../../src/ports/watch-store.js'

const NOW = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const HEAD = 'a'.repeat(40)
const PASSES = ['correctness', 'security'] as const

const pass = (costUsd: number | null): PassUsage['usage'] => ({
  inputTokens: 1,
  outputTokens: 2,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd,
  turns: 1,
  durationMs: 1000,
  apiDurationMs: 900,
  models: [
    {
      model: 'claude-test',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.1,
    },
  ],
})

const newJob = (number: number, over: Partial<NewJob> = {}): NewJob => ({
  repo: 'acme/api',
  number,
  headSha: HEAD,
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 'Retry the upload',
  author: 'riley',
  via: 'user',
  state: 'queued',
  source: 'notification',
  ...over,
})

describe('the figures of a listed pull request', () => {
  let store: WatchStore
  beforeEach(async () => {
    store = await openWatchStore(':memory:')
  })
  afterEach(() => store.close())

  const found = (number: number, at: number, over: Partial<NewJob> = {}): void => {
    store.saveCheck(
      {
        repo: 'acme/api',
        number,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: at,
        fingerprint: null,
        detail: null,
      },
      newJob(number, over),
    )
  }
  const claim = (at: number): number => {
    const job = store.claimNext(at)
    assert.ok(job)
    store.addEvent(
      {
        kind: 'review_started',
        repo: job.repo,
        number: job.number,
        headSha: job.headSha,
        detail: REVIEW_STARTED,
      },
      at,
    )
    return job.id
  }
  const used = (jobId: number, number: number, at: number, ...costs: (number | null)[]): void => {
    store.recordUsage(
      { jobId, repo: 'acme/api', number, outcome: 'done' },
      costs.map((cost, i) => ({ pass: PASSES[i] ?? 'correctness', usage: pass(cost) })),
      at,
    )
  }
  const notify = (jobId: number, number: number, at: number): void => {
    const id = store.raiseNotification({
      kind: 'draft_ready',
      jobId,
      repo: 'acme/api',
      number,
      headSha: HEAD,
      title: 'Retry the upload',
      summary: null,
      counts: { major: 1 },
      reviewId: '77',
      condition: null,
      episode: `e${jobId}-${at}`,
      dry: false,
      createdAt: at,
    })
    assert.ok(id !== null)
    store.markSent(id, at)
  }
  const figures = (ids: number[], now = NOW) => figuresFrom(store.listReviewRuns(ids), now)

  it('a finished review: the wait to its start, its length and what it cost', () => {
    found(1, NOW - 60 * MIN)
    const id = claim(NOW - 50 * MIN)
    used(id, 1, NOW - 42 * MIN, 0.25, 0.5)
    store.finish(id, 'done', NOW - 41 * MIN, 1, false)
    assert.deepEqual(figures([id])(id, NOW - 41 * MIN), {
      waitedMs: 10 * MIN,
      tookMs: 8 * MIN,
      costUsd: 0.75,
      costPartial: false,
    })
  })

  const happened = (kind: 'review_started' | 'requested', at: number, detail: string): void => {
    store.addEvent({ kind, repo: 'acme/api', number: 1, headSha: HEAD, detail }, at)
  }

  it('a big review that stood aside for others: its start is when it began, not when it went on', () => {
    found(1, NOW - 65 * MIN)
    const id = claim(NOW - 60 * MIN)
    happened(
      'review_started',
      NOW - 49 * MIN,
      'the large review goes on: it stood aside for 2 reviews',
    )
    used(id, 1, NOW - 44 * MIN, 0.5)
    store.finish(id, 'done', NOW - 44 * MIN, 1, false)
    const { waitedMs, tookMs } = figures([id])(id, NOW - 44 * MIN)
    assert.deepEqual([waitedMs, tookMs], [5 * MIN, 16 * MIN])
    assert.deepEqual(
      store.listFinishedReviews(0).map((r) => r.waitMs),
      [5 * MIN],
    )
  })

  it('one asked for again: the row of the review before keeps its wait, its length and its cost', () => {
    found(1, NOW - 60 * MIN)
    const id = claim(NOW - 50 * MIN)
    used(id, 1, NOW - 42 * MIN, 1)
    store.finish(id, 'done', NOW - 42 * MIN, 1, false)
    const before = figures([id])(id, NOW - 42 * MIN)
    assert.deepEqual(before, {
      waitedMs: 10 * MIN,
      tookMs: 8 * MIN,
      costUsd: 1,
      costPartial: false,
    })
    assert.equal(store.requestReview('acme/api', 1, NOW - 30 * MIN), 'again')
    // without the history of the ask it is not known which run came before it
    assert.equal(figures([id])(id, NOW - 42 * MIN).waitedMs, null)
    happened('requested', NOW - 30 * MIN, 'you asked for a review again: queued')
    assert.equal(claim(NOW - 20 * MIN), id)
    used(id, 1, NOW - 15 * MIN, 2)
    store.finish(id, 'done', NOW - 15 * MIN, 1, false)
    assert.deepEqual(figures([id])(id, NOW - 42 * MIN), before)
    assert.deepEqual(figures([id])(id, NOW - 15 * MIN), {
      waitedMs: null,
      tookMs: 5 * MIN,
      costUsd: 3,
      costPartial: false,
    })
  })

  it('one that came from the backlog has no wait, also in the row before it was asked for again', () => {
    const base = {
      id: 1,
      title: '',
      state: 'done' as const,
      createdAt: NOW - 60 * MIN,
      updatedAt: NOW,
      revivedAt: null,
      asked: 1,
      promoted: true,
      dry: false,
      starts: [NOW - 50 * MIN],
      asks: [NOW - 30 * MIN],
    }
    const waited = (enteredBacklog: boolean): number | null =>
      figuresFrom({ jobs: [{ ...base, enteredBacklog }], usage: [] }, NOW)(1, NOW - 40 * MIN)
        .waitedMs
    assert.equal(waited(true), null)
    assert.equal(waited(false), 10 * MIN)
  })

  it('a clock set back gives no wait and no length, not none at all', () => {
    found(1, NOW - 10 * MIN)
    const id = claim(NOW - 20 * MIN)
    used(id, 1, NOW - 25 * MIN, 0.5)
    store.finish(id, 'done', NOW - 5 * MIN, 1, false)
    const { waitedMs, tookMs } = figures([id])(id)
    assert.deepEqual([waitedMs, tookMs], [null, null])
  })

  it('one in line has waited until now, took nothing and has cost nothing known', () => {
    found(1, NOW - 7 * MIN)
    const [job] = store.listJobs(['queued'])
    assert.ok(job)
    assert.deepEqual(figures([job.id])(job.id), { ...NO_FIGURES, waitedMs: 7 * MIN })
  })

  it('one being reviewed: so far, from the claim', () => {
    found(1, NOW - 20 * MIN)
    const id = claim(NOW - 3 * MIN)
    assert.deepEqual(figures([id])(id), { ...NO_FIGURES, waitedMs: 17 * MIN, tookMs: 3 * MIN })
  })

  it('one in the backlog, an unknown job and no job are all unknown, never 0', () => {
    found(1, NOW - HOUR, { state: 'backlog' })
    const [job] = store.listJobs(['backlog'])
    assert.ok(job)
    const of = figures([job.id, 999])
    assert.deepEqual(of(job.id), NO_FIGURES)
    assert.deepEqual(of(999), NO_FIGURES)
    assert.deepEqual(of(null), NO_FIGURES)
  })

  it('a review with no start in the history has no times, and keeps its cost', () => {
    found(1, NOW - HOUR)
    const job = store.claimNext(NOW - 30 * MIN)
    assert.ok(job)
    used(job.id, 1, NOW - 20 * MIN, 0.25)
    store.finish(job.id, 'done', NOW - 20 * MIN, 0, false)
    assert.deepEqual(figures([job.id])(job.id), { ...NO_FIGURES, costUsd: 0.25 })
  })

  it('never takes the start of an earlier commit of the same pull request', () => {
    found(1, NOW - 60 * MIN)
    claim(NOW - 50 * MIN)
    found(1, NOW - 40 * MIN, { headSha: 'c'.repeat(40) })
    const newer = store.claimNext(NOW - 30 * MIN)
    assert.equal(newer?.headSha, 'c'.repeat(40))
    store.finish(newer.id, 'failed', NOW - 29 * MIN)
    assert.deepEqual(figures([newer.id])(newer.id), NO_FIGURES)
  })

  it('a review that recorded no pass has no known end, so no length and no cost', () => {
    found(1, NOW - HOUR)
    const id = claim(NOW - 30 * MIN)
    store.finish(id, 'failed', NOW - 29 * MIN)
    assert.deepEqual(figures([id])(id), { ...NO_FIGURES, waitedMs: 30 * MIN })
  })

  it('says the cost is partial when a pass reported none, and null when none did', () => {
    found(1, NOW - HOUR)
    const first = claim(NOW - 30 * MIN)
    used(first, 1, NOW - 20 * MIN, 0.25, null)
    store.finish(first, 'done', NOW - 20 * MIN, 0, false)
    found(2, NOW - HOUR)
    const second = claim(NOW - 15 * MIN)
    used(second, 2, NOW - 10 * MIN, null)
    store.finish(second, 'done', NOW - 10 * MIN, 0, false)
    const of = figures([first, second])
    assert.deepEqual([of(first).costUsd, of(first).costPartial], [0.25, true])
    assert.deepEqual([of(second).costUsd, of(second).costPartial], [null, false])
  })

  it('several attempts: the cost of all, the times of the last', () => {
    found(1, NOW - 60 * MIN)
    const id = claim(NOW - 50 * MIN)
    used(id, 1, NOW - 45 * MIN, 0.25)
    store.requeue(id, NOW - 45 * MIN)
    assert.equal(claim(NOW - 30 * MIN), id)
    used(id, 1, NOW - 26 * MIN, 0.5)
    store.finish(id, 'done', NOW - 26 * MIN, 0, false)
    assert.deepEqual(figures([id])(id), {
      waitedMs: 30 * MIN,
      tookMs: 4 * MIN,
      costUsd: 0.75,
      costPartial: false,
    })
  })

  it('a review taken over after a restart counts from the run that ended it', () => {
    found(1, NOW - 60 * MIN)
    const id = claim(NOW - 50 * MIN)
    store.releaseInterrupted(NOW - 40 * MIN, () => '2026-11-25')
    assert.equal(claim(NOW - 20 * MIN), id)
    assert.equal(figures([id])(id).tookMs, 20 * MIN)
    used(id, 1, NOW - 12 * MIN, 0.25)
    store.finish(id, 'done', NOW - 12 * MIN, 0, false)
    const of = figures([id])(id)
    assert.deepEqual([of.waitedMs, of.tookMs], [40 * MIN, 8 * MIN])
  })

  it('a row of an earlier run keeps its own times while the job is reviewed again', () => {
    found(1, NOW - 90 * MIN)
    const id = claim(NOW - 80 * MIN)
    used(id, 1, NOW - 75 * MIN, 0.25)
    store.finish(id, 'done', NOW - 75 * MIN, 0, false)
    assert.equal(store.requestReview('acme/api', 1, NOW - 10 * MIN), 'again')
    assert.equal(claim(NOW - 5 * MIN), id)
    const of = figures([id])
    const earlier = of(id, NOW - 75 * MIN)
    // the owner asked for it again, so no wait is counted from the request
    assert.deepEqual([earlier.waitedMs, earlier.tookMs], [null, 5 * MIN])
    assert.deepEqual([of(id).waitedMs, of(id).tookMs], [null, 5 * MIN])
    used(id, 1, NOW - MIN, 0.5)
    assert.equal(figures([id])(id, NOW - 75 * MIN).tookMs, 5 * MIN)
  })

  it('the request is the finding of it, or when a dry run was queued again, and unknown for an asked or promoted one', () => {
    const job = { createdAt: 100, revivedAt: null, asked: 0, promoted: false }
    assert.equal(requestedAt(job), 100)
    assert.equal(requestedAt({ ...job, revivedAt: 200 }), 200)
    assert.equal(requestedAt({ ...job, asked: 1 }), null)
    assert.equal(requestedAt({ ...job, promoted: true }), null)
  })

  it('in line since it was found, or since last put there when promoted or queued after a dry run', () => {
    const job = { createdAt: 100, updatedAt: 200, promoted: false, dry: false }
    assert.equal(waitingSince(job), 100)
    assert.equal(waitingSince({ ...job, promoted: true }), 200)
    assert.equal(waitingSince({ ...job, dry: true }), 200)
  })

  it('a time never goes below zero', () => {
    found(1, NOW + MIN)
    const [job] = store.listJobs(['queued'])
    assert.ok(job)
    assert.equal(figures([job.id])(job.id).waitedMs, 0)
  })

  it('Home carries them on every kind of row, several at once', () => {
    found(1, NOW - 60 * MIN)
    const done = claim(NOW - 50 * MIN)
    used(done, 1, NOW - 45 * MIN, 0.25)
    store.finish(done, 'done', NOW - 45 * MIN, 1, false)
    notify(done, 1, NOW - 45 * MIN)
    found(2, NOW - 30 * MIN)
    claim(NOW - 10 * MIN)
    found(3, NOW - 20 * MIN)
    const { home, needsYou } = readInbox(store, { held: true, pid: 1 }, 'UTC', NOW)
    assert.equal(needsYou.length, 1)
    const row = home.groups[0]?.rows[0]
    assert.deepEqual([row?.waitedMs, row?.tookMs, row?.costUsd], [10 * MIN, 5 * MIN, 0.25])
    assert.deepEqual([home.reviewing[0]?.waitedMs, home.reviewing[0]?.tookMs], [20 * MIN, 10 * MIN])
    assert.deepEqual([home.next[0]?.waitedMs, home.next[0]?.tookMs], [20 * MIN, null])
    // the median on Home is of the same wait, request to start
    assert.equal(home.kpis.wait.medianMs, row?.waitedMs)
  })

  it('names the authors of many pull requests at once, the newest job of each', () => {
    found(1, NOW - HOUR, { author: 'riley' })
    found(2, NOW - HOUR, { author: 'sam' })
    found(1, NOW - MIN, { author: 'alex', headSha: 'c'.repeat(40) })
    assert.deepEqual(
      store.listPullAuthors([
        { repo: 'acme/api', number: 1 },
        { repo: 'acme/api', number: 2 },
        { repo: 'acme/api', number: 9 },
      ]),
      [
        { repo: 'acme/api', number: 1, author: 'alex' },
        { repo: 'acme/api', number: 2, author: 'sam' },
      ],
    )
    assert.deepEqual(store.listReviewRuns([]), { jobs: [], usage: [] })
  })

  it('keeps each job id of an attempt for its figures', () => {
    found(1, NOW - HOUR)
    const id = claim(NOW - 30 * MIN)
    used(id, 1, NOW - 20 * MIN, 0.25)
    assert.equal(usageView(store.listUsage(null), 'UTC', NOW).attempts[0]?.jobId, id)
  })
})

describe('failed reviews per day', () => {
  it("cuts the days at the owner's midnight, today last", () => {
    // 2026-11-25 07:59 and 08:01 UTC are either side of midnight in Los Angeles
    const days = failedByDay(
      [Date.parse('2026-11-25T07:59:00Z'), Date.parse('2026-11-25T08:01:00Z')],
      'America/Los_Angeles',
      NOW,
    )
    assert.equal(days.length, 7)
    assert.deepEqual(days.slice(-2), [
      { day: '2026-11-24', failed: 1 },
      { day: '2026-11-25', failed: 1 },
    ])
    assert.equal(days[0]?.day, '2026-11-19')
    assert.equal(days[0]?.failed, 0)
  })
})

describe('what the figures read', () => {
  it('follows the rows asked for through indexes, never a scan of a table', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'prowlet-figures-'))
    try {
      const path = join(dir, 'state.db')
      ;(await openWatchStore(path)).close()
      const db = new DatabaseSync(path)
      try {
        for (const [sql, value] of [
          [REVIEW_RUN_JOBS_SQL, '[1]'],
          [REVIEW_RUN_USAGE_SQL, '[1]'],
          [PULL_AUTHORS_SQL, '[["acme/api",1]]'],
          [LIST_FAILED_SINCE_SQL, 0],
        ] as const) {
          const plan = db
            .prepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(value)
            .map((row) => String(row['detail']))
          const scans = plan.filter((line) => /^SCAN (?!w\b)/.test(line))
          assert.deepEqual(scans, [], plan.join('\n'))
          assert.ok(
            plan.some((line) => /USING|SEARCH/.test(line)),
            plan.join('\n'),
          )
        }
      } finally {
        db.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
