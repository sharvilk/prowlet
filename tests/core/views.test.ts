// The view models over seeded rows: who waits, in what order, what counts as recent, and what is hidden
// because the pull request moved on.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { StoredNotification } from '../../src/core/notifications.js'
import {
  INBOX_CANDIDATE_LIMIT,
  INBOX_VERSION,
  DAY_MS,
  RECENT_MAX,
  RECENT_WINDOW_MS,
  activityView,
  cleanText,
  healthView,
  inboxDocument,
  inboxView,
  newestWithCut,
  pullRequestLink,
  pullView,
  reviewHold,
  reviewNow,
  USAGE_CHART_DAYS,
  settingsDocument,
  splitFirstLine,
  unescapeMarkdown,
  usageExtras,
  usageChartStart,
  attemptsStartingFrom,
  usageView,
} from '../../src/core/views.js'
import type { HealthInput } from '../../src/core/views.js'
import { INITIAL_BREAKER } from '../../src/core/breaker.js'
import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import type { QueuedJob, StoredEvent, StoredPassUsage } from '../../src/core/watch-types.js'
import { NO_USAGE } from '../../src/core/usage.js'
import { resolveConfig } from '../../src/core/config.js'

const NOW = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'

let nextId = 1
const note = (over: Partial<StoredNotification> = {}): StoredNotification => ({
  id: nextId++,
  kind: 'draft_ready',
  jobId: 1,
  repo: 'acme/api',
  number: 412,
  headSha: 'a'.repeat(40),
  title: 'Add retry to the uploader',
  summary: null,
  counts: null,
  reviewId: '77',
  condition: null,
  episode: null,
  dry: false,
  createdAt: NOW - 3 * HOUR,
  notifiedAt: NOW - 3 * HOUR,
  attempts: 0,
  retryAt: null,
  lastTouchedAt: null,
  reminded: false,
  reminderOf: null,
  touchRetryAt: null,
  ...over,
})

const job = (over: Partial<QueuedJob> = {}): QueuedJob => ({
  id: 9,
  repo: 'acme/api',
  number: 412,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 'Add retry to the uploader',
  author: 'sam',
  via: 'user',
  state: 'queued',
  source: 'notification',
  attempts: 0,
  failure: null,
  findings: null,
  dry: false,
  promoted: false,
  lastFailedAt: null,
  rereview: false,
  ownerRequested: false,
  requestSpent: false,
  asked: 0,
  createdAt: NOW - 2 * HOUR,
  updatedAt: NOW - 2 * HOUR,
  ...over,
})

const healthInput = (over: Partial<HealthInput> = {}): HealthInput => ({
  state: INITIAL_WATCH_STATE,
  lock: { held: false },
  jobs: [],
  reviewsToday: 0,
  usage: [],
  failedLastDay: 0,
  zone: 'America/Los_Angeles',
  now: NOW,
  ...over,
})

const inbox = (
  notifications: StoredNotification[],
  jobs: QueuedJob[] = [],
  state = INITIAL_WATCH_STATE,
): ReturnType<typeof inboxView> =>
  inboxView(
    { notifications, waiting: notifications, superseding: notifications, jobs, state, now: NOW },
    healthView(healthInput({ state })),
  )

describe('inboxView: who is waiting', () => {
  it('lists a sent draft_ready that nobody touched', () => {
    const view = inbox([note()])
    assert.equal(view.version, INBOX_VERSION)
    assert.equal(view.counts.needsYou, 1)
    assert.equal(view.needsYou[0]?.repo, 'acme/api')
    assert.equal(view.needsYou[0]?.ageMs, 3 * HOUR)
    assert.equal(view.needsYou[0]?.at, NOW - 3 * HOUR)
  })

  it('stops listing it once it was touched after it was sent', () => {
    assert.equal(inbox([note({ lastTouchedAt: NOW - HOUR })]).counts.needsYou, 0)
  })

  it('still lists it when the touch is older than the notification', () => {
    assert.equal(inbox([note({ lastTouchedAt: NOW - 4 * HOUR })]).counts.needsYou, 1)
  })

  it('keeps an item whose reminder went out, and ignores the reminder row itself', () => {
    const first = note({ reminded: true })
    const reminder = note({ kind: 'reminder', reminderOf: first.id, createdAt: NOW - HOUR })
    const view = inbox([first, reminder])
    assert.deepEqual(
      view.needsYou.map((i) => i.id),
      [first.id],
    )
  })

  it('never lists a dry run, or kinds that do not wait on you', () => {
    const view = inbox([
      note({ dry: true }),
      note({ kind: 'approved' }),
      note({ kind: 'no_findings', number: 5 }),
      note({ kind: 'failed', number: 6 }),
    ])
    assert.equal(view.counts.needsYou, 0)
  })

  it('lists an item that has not been sent yet, from its creation time', () => {
    const view = inbox([note({ notifiedAt: null, createdAt: NOW - 5 * MIN })])
    assert.equal(view.needsYou[0]?.ageMs, 5 * MIN)
  })
})

describe('inboxView: needs-you versus draft-ready', () => {
  it('carries the kind, the fixed reason and the counts', () => {
    const view = inbox([
      note({
        kind: 'needs_you',
        number: 7,
        reviewId: null,
        summary: 'The diff is too big to review in full',
      }),
      note({ number: 8, counts: { major: 1, nit: 2 }, summary: null }),
    ])
    const byNumber = (n: number) => view.needsYou.find((i) => i.number === n)
    assert.equal(byNumber(7)?.kind, 'needs_you')
    assert.equal(byNumber(7)?.why, 'The diff is too big to review in full')
    assert.equal(byNumber(8)?.kind, 'draft_ready')
    assert.equal(byNumber(8)?.why, null)
    assert.deepEqual(byNumber(8)?.counts, { major: 1, nit: 2 })
  })

  it('lists a notice about PRowlet itself with no pull request and no link', () => {
    const state = { ...INITIAL_WATCH_STATE, adminPause: { at: NOW - HOUR } }
    const admin = note({
      kind: 'needs_you',
      jobId: null,
      repo: null,
      number: null,
      headSha: null,
      reviewId: null,
      title: 'Claude reviews are switched off for this account',
      condition: 'usage_limit',
      episode: 'usage_limit:admin:1',
    })
    const view = inbox([admin], [], state)
    assert.equal(view.needsYou[0]?.repo, null)
    assert.equal(view.needsYou[0]?.url, null)
    assert.equal(inbox([admin]).counts.needsYou, 0)
  })
})

describe('inboxView: ordering', () => {
  it('puts the newest first and breaks a tie by row id', () => {
    const a = note({ number: 1, notifiedAt: NOW - 3 * HOUR })
    const b = note({ number: 2, notifiedAt: NOW - HOUR })
    const c = note({ number: 3, notifiedAt: NOW - HOUR })
    assert.deepEqual(
      inbox([a, b, c]).needsYou.map((i) => i.number),
      [3, 2, 1],
    )
  })
})

describe('inboxView: recent', () => {
  it('holds approved, no_findings and failed within the window, newest first', () => {
    const view = inbox([
      note({ kind: 'approved', number: 1, notifiedAt: NOW - 2 * HOUR }),
      note({ kind: 'no_findings', number: 2, notifiedAt: NOW - HOUR }),
      note({ kind: 'failed', number: 3, notifiedAt: NOW - 10 * MIN, summary: 'The review failed' }),
      note({ kind: 'approved', number: 4, notifiedAt: NOW - RECENT_WINDOW_MS - MIN }),
      note({ kind: 'approved', number: 5, dry: true }),
      note({ kind: 'draft_ready', number: 6, lastTouchedAt: NOW }),
    ])
    assert.deepEqual(
      view.recent.map((i) => i.number),
      [3, 2, 1],
    )
  })

  it('shows a posted Comment review as a finished one', () => {
    const view = inbox([note({ kind: 'posted', number: 8, notifiedAt: NOW - HOUR })])
    assert.deepEqual(
      view.recent.map((i) => [i.kind, i.number]),
      [['posted', 8]],
    )
    assert.equal(view.counts.needsYou, 0)
  })

  it('includes a row exactly at the edge of the window and drops one a millisecond older', () => {
    const view = inbox([
      note({ kind: 'approved', number: 1, notifiedAt: NOW - RECENT_WINDOW_MS }),
      note({ kind: 'approved', number: 2, notifiedAt: NOW - RECENT_WINDOW_MS - 1 }),
    ])
    assert.deepEqual(
      view.recent.map((i) => i.number),
      [1],
    )
    assert.equal(RECENT_WINDOW_MS, DAY_MS)
  })

  it('keeps only the newest few', () => {
    const rows = Array.from({ length: RECENT_MAX + 5 }, (_, i) =>
      note({ kind: 'approved', number: 100 + i, notifiedAt: NOW - (i + 1) * MIN }),
    )
    const view = inbox(rows)
    assert.equal(view.recent.length, RECENT_MAX)
    assert.equal(view.recent[0]?.number, 100)
  })
})

describe('inboxView: recentTruncated', () => {
  const finished = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      note({ kind: 'approved', number: 100 + i, notifiedAt: NOW - (i + 1) * MIN }),
    )
  it('is false at exactly the cap and true one past it', () => {
    assert.equal(inbox(finished(RECENT_MAX)).recentTruncated, false)
    assert.equal(inbox(finished(RECENT_MAX + 1)).recentTruncated, true)
  })

  it('does not count a finished review older than the window', () => {
    const rows = [
      ...finished(RECENT_MAX),
      note({ kind: 'approved', number: 900, notifiedAt: NOW - RECENT_WINDOW_MS - 1 }),
    ]
    assert.equal(inbox(rows).recentTruncated, false)
  })
})

describe('newestWithCut', () => {
  it('keeps the newest rows up to the cap and says when it cut', () => {
    assert.deepEqual(newestWithCut([1, 2, 3], 2), { rows: [2, 3], cut: true })
    assert.deepEqual(newestWithCut([1, 2], 2), { rows: [1, 2], cut: false })
  })

  it('keeps nothing at a cap of zero or below', () => {
    assert.deepEqual(newestWithCut([1, 2], 0), { rows: [], cut: true })
    assert.deepEqual(newestWithCut([], 0), { rows: [], cut: false })
  })
})

describe('inboxView: an empty store', () => {
  it('is all zeros and empty lists', () => {
    const view = inbox([])
    assert.deepEqual(view.counts, { needsYou: 0, superseded: 0, replaced: 0 })
    assert.deepEqual(view.needsYou, [])
    assert.deepEqual(view.recent, [])
    assert.equal(view.health.service.running, false)
  })
})

describe('inboxView: a superseded item', () => {
  it('is hidden and counted when a later notice is about another head', () => {
    const old = note()
    const later = note({ kind: 'approved', headSha: 'c'.repeat(40) })
    const view = inbox([old, later])
    assert.deepEqual(view.counts, { needsYou: 0, superseded: 1, replaced: 1 })
  })

  it('keeps only the newest of two waiting items for the same pull request', () => {
    const old = note({ headSha: 'a'.repeat(40) })
    const fresh = note({ headSha: 'c'.repeat(40) })
    const view = inbox([old, fresh])
    assert.deepEqual(
      view.needsYou.map((i) => i.id),
      [fresh.id],
    )
    assert.equal(view.counts.superseded, 1)
    assert.equal(view.counts.replaced, 1)
  })

  it('is not hidden by a later reminder row for another head', () => {
    const waiting = note()
    const reminder = note({
      kind: 'reminder',
      reminderOf: waiting.id,
      headSha: 'c'.repeat(40),
      createdAt: NOW - HOUR,
    })
    const view = inbox([waiting, reminder])
    assert.deepEqual(
      view.needsYou.map((i) => i.id),
      [waiting.id],
    )
    assert.equal(view.counts.superseded, 0)
  })

  it('is hidden by a later row that is older than the recent window but newer than the item', () => {
    const old = note()
    const later = note({ kind: 'approved', headSha: 'c'.repeat(40) })
    const view = inboxView(
      {
        notifications: [later],
        waiting: [old],
        superseding: [later],
        jobs: [],
        state: INITIAL_WATCH_STATE,
        now: NOW,
      },
      healthView(healthInput()),
    )
    assert.deepEqual(view.counts, { needsYou: 0, superseded: 1, replaced: 1 })
  })

  it('is hidden when a job for another head was queued after it', () => {
    const view = inbox([note()], [job({ headSha: 'd'.repeat(40), createdAt: NOW - HOUR })])
    assert.deepEqual(view.counts, { needsYou: 0, superseded: 1, replaced: 1 })
  })

  it('is not hidden by a job for the same head, an older job, or another pull request', () => {
    const view = inbox(
      [note()],
      [
        job({ id: 1 }),
        job({ id: 2, headSha: 'd'.repeat(40), createdAt: NOW - 5 * HOUR }),
        job({ id: 3, number: 99, headSha: 'd'.repeat(40) }),
      ],
    )
    assert.equal(view.counts.needsYou, 1)
  })

  it('is hidden by a later review result for the same head (a review asked for again), not by a failure or a reminder', () => {
    const old = note({ kind: 'needs_you' })
    assert.deepEqual(inbox([old, note({ kind: 'posted' })]).counts, {
      needsYou: 0,
      superseded: 1,
      replaced: 1,
    })
    assert.deepEqual(inbox([old, note({ kind: 'approved' })]).counts, {
      needsYou: 0,
      superseded: 1,
      replaced: 1,
    })
    assert.deepEqual(inbox([old, note({ kind: 'no_findings' })]).counts, {
      needsYou: 0,
      superseded: 1,
      replaced: 1,
    })
    assert.equal(inbox([old, note({ kind: 'failed' })]).counts.needsYou, 1)
  })

  it('comes back when the review asked for again needs the owner too: only the newer item stands', () => {
    const old = note({ kind: 'needs_you' })
    const again = note({ kind: 'needs_you' })
    assert.deepEqual(
      inbox([old, again]).needsYou.map((i) => i.id),
      [again.id],
    )
  })

  it('is not hidden by a notice about a different pull request', () => {
    const view = inbox([note(), note({ number: 9, headSha: 'c'.repeat(40) })])
    assert.equal(view.needsYou.find((i) => i.number === 412) !== undefined, true)
  })
})

describe('inboxView: truncated', () => {
  it('is false up to the limit and true only when more candidates exist, which are not shown', () => {
    assert.equal(inbox([note()]).truncated, false)
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => note({ id: 5000 - i, number: 1000 + i }))
    assert.equal(inbox(rows(INBOX_CANDIDATE_LIMIT)).truncated, false, 'exactly full: nothing cut')
    const view = inbox(rows(INBOX_CANDIDATE_LIMIT + 1))
    assert.equal(view.truncated, true)
    assert.equal(view.counts.needsYou, INBOX_CANDIDATE_LIMIT)
    assert.equal(inboxDocument(view).truncated, true)
  })
})

describe('inboxView: a condition raised twice', () => {
  const condition = (over: Partial<StoredNotification>): StoredNotification =>
    note({
      kind: 'needs_you',
      jobId: null,
      repo: null,
      number: null,
      headSha: null,
      reviewId: null,
      title: 'Reviews are held',
      ...over,
    })

  it('shows one notice per condition, the newest, and counts the repeat as superseded but not as replaced', () => {
    const state = {
      ...INITIAL_WATCH_STATE,
      breaker: { ...INITIAL_BREAKER, raised: true },
    }
    const older = condition({
      condition: 'breaker',
      episode: 'breaker:1',
      notifiedAt: NOW - 2 * HOUR,
    })
    const newer = condition({ condition: 'breaker', episode: 'breaker:2', notifiedAt: NOW - HOUR })
    const view = inbox([older, newer], [], state)
    assert.deepEqual(
      view.needsYou.map((i) => i.id),
      [newer.id],
    )
    assert.deepEqual(view.counts, { needsYou: 1, superseded: 1, replaced: 0 })
  })

  it('lists the account notice while GitHub still answers as another account, once, and drops it when that clears', () => {
    const mismatch = {
      ...INITIAL_WATCH_STATE,
      lastFailure: {
        kind: 'account_mismatch' as const,
        message: 'another account',
        at: NOW - HOUR,
      },
    }
    const older = condition({
      condition: null,
      episode: 'account_mismatch:1',
      notifiedAt: NOW - 3 * HOUR,
    })
    const newer = condition({
      condition: null,
      episode: 'account_mismatch:2',
      notifiedAt: NOW - HOUR,
    })
    const view = inbox([older, newer], [], mismatch)
    assert.deepEqual(
      view.needsYou.map((i) => i.id),
      [newer.id],
    )
    assert.deepEqual(view.counts, { needsYou: 1, superseded: 1, replaced: 0 })
    const cleared = inbox([older, newer], [], INITIAL_WATCH_STATE)
    assert.deepEqual(cleared.needsYou, [], 'no longer standing, though never marked touched')
  })

  it('lists the unavailable-account notice while the pinned account cannot be used, once, and drops it when that clears', () => {
    const down = {
      ...INITIAL_WATCH_STATE,
      lastFailure: {
        kind: 'account_unavailable' as const,
        message: 'signed out',
        at: NOW - HOUR,
      },
    }
    const older = condition({
      condition: null,
      episode: 'account_unavailable:1',
      notifiedAt: NOW - 3 * HOUR,
    })
    const newer = condition({
      condition: null,
      episode: 'account_unavailable:2',
      notifiedAt: NOW - HOUR,
    })
    const view = inbox([older, newer], [], down)
    assert.deepEqual(
      view.needsYou.map((i) => i.id),
      [newer.id],
    )
    assert.deepEqual(view.counts, { needsYou: 1, superseded: 1, replaced: 0 })
    assert.deepEqual(inbox([newer], [], INITIAL_WATCH_STATE).needsYou, [], 'a pass worked')
    const mismatch = {
      ...down,
      lastFailure: { ...down.lastFailure, kind: 'account_mismatch' as const },
    }
    assert.deepEqual(inbox([newer], [], mismatch).needsYou, [], 'another failure is not this one')
  })

  it('keeps the administrator switch-off apart from the usage-limit pause', () => {
    const state = {
      ...INITIAL_WATCH_STATE,
      adminPause: { at: NOW - HOUR },
      paused: true,
      pausedFor: 'usage-limit' as const,
      pausedAt: NOW - HOUR,
    }
    const admin = condition({ condition: 'usage_limit', episode: 'usage_limit:admin:1' })
    const own = condition({ condition: 'usage_limit', episode: 'usage_limit:1' })
    const view = inbox([admin, own], [], state)
    assert.equal(view.needsYou.length, 2)
  })
})

describe('inboxView: the repository shown', () => {
  it('cleans a stored repository that is not a plain owner/name', () => {
    const view = inbox([note({ repo: 'acme/api\u202e\u0007\nx https://evil.example' })])
    assert.equal(view.needsYou[0]?.repo, 'acme/api x https://evil.example')
    assert.equal(view.needsYou[0]?.url, null)
  })

  it('shows a plain repository as stored', () => {
    assert.equal(inbox([note({ repo: 'Acme/API' })]).needsYou[0]?.repo, 'Acme/API')
  })
})

describe('inboxDocument', () => {
  it('writes absolute times as ISO 8601 and keeps ageMs a number', () => {
    const state = {
      ...INITIAL_WATCH_STATE,
      lastPassAt: NOW - MIN,
      usageLimit: { until: NOW + HOUR, cleared: false },
    } as typeof INITIAL_WATCH_STATE
    const doc = inboxDocument(inbox([note()], [], state))
    assert.equal(doc.generatedAt, '2026-11-25T21:00:00.000Z')
    assert.equal(doc.needsYou[0]?.at, '2026-11-25T18:00:00.000Z')
    assert.equal(doc.needsYou[0]?.ageMs, 3 * HOUR)
    assert.equal(doc.health.lastCheckAt, '2026-11-25T20:59:00.000Z')
    assert.deepEqual(doc.health.usageLimit, { until: '2026-11-25T22:00:00.000Z' })
    assert.equal(doc.version, 2)
  })

  it('leaves the null cases null', () => {
    const doc = inboxDocument(inbox([]))
    assert.equal(doc.health.lastCheckAt, null)
    assert.equal(doc.health.paused, null)
    assert.equal(doc.health.breaker, null)
  })
})

describe('outside text', () => {
  it('cleans a title: one line, no invisible or control characters, no secret', () => {
    const view = inbox([note({ title: `Fix\u202e the\nbug\u0007 ${FAKE_TOKEN} \u200bnow` })])
    const title = view.needsYou[0]?.title ?? ''
    assert.ok(!title.includes(FAKE_TOKEN))
    const hidden = [...title].filter((ch) => {
      const cp = ch.codePointAt(0) ?? 0
      return cp < 0x20 || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x202a && cp <= 0x202e)
    })
    assert.deepEqual(hidden, [])
    assert.match(title, /^Fix the bug REDACTED-/)
  })

  it('cuts a long title', () => {
    assert.ok(cleanText('x'.repeat(5000), 150).length <= 150)
  })

  it('builds the link from the stored repo and number only', () => {
    const view = inbox([note({ title: 'see https://evil.example/pull/1' })])
    assert.equal(view.needsYou[0]?.url, 'https://github.com/acme/api/pull/412')
    assert.equal(pullRequestLink('acme/api', 0), null)
    assert.equal(pullRequestLink('acme/../x', 1), null)
    assert.equal(pullRequestLink('acme/..', 1), null)
    assert.equal(pullRequestLink('../api', 1), null)
    assert.equal(pullRequestLink('./api', 1), null)
    assert.equal(pullRequestLink('acme/.', 1), null)
    assert.equal(pullRequestLink('acme/api?x=1', 1), null)
    assert.equal(pullRequestLink('acme/api/extra', 1), null)
    assert.equal(pullRequestLink(null, 1), null)
  })
})

describe('healthView', () => {
  it('reports a running service, the queue and the holds', () => {
    const state = {
      ...INITIAL_WATCH_STATE,
      lastPassAt: NOW - 40_000,
      paused: true,
      pausedAt: NOW - HOUR,
      pausedFor: 'usage-limit' as const,
      throttle: { streak: 1, until: NOW + MIN },
    }
    const health = healthView(
      healthInput({
        state,
        lock: { held: true, pid: 4123 },
        jobs: [
          job({ state: 'reviewing' }),
          job({ id: 10, state: 'queued' }),
          job({ id: 11, state: 'failed' }),
        ],
        reviewsToday: 3,
      }),
    )
    assert.deepEqual(health.service, { running: true, pid: 4123 })
    assert.equal(health.lastCheckAt, NOW - 40_000)
    assert.deepEqual(health.paused, { by: 'prowlet', since: NOW - HOUR })
    assert.deepEqual(health.throttle, { until: NOW + MIN })
    assert.deepEqual(health.queue, { reviewing: 1, queued: 1, backlog: 0, failed: 1 })
    assert.equal(health.interrupted, false)
    assert.equal(health.today.reviews, 3)
  })

  it('says a review was cut off only when no service runs', () => {
    const jobs = [job({ state: 'reviewing' })]
    assert.equal(healthView(healthInput({ jobs })).interrupted, true)
    assert.equal(healthView(healthInput({ jobs, lock: { held: true, pid: 1 } })).interrupted, false)
  })

  it('says when quiet hours or a reached daily cap hold the reviews', () => {
    const none = healthView(healthInput())
    assert.equal(none.quietHours, null)
    assert.equal(none.dailyCap, null)
    const minute = Math.floor((NOW % (24 * HOUR)) / MIN)
    const quiet = { startMinute: minute, endMinute: (minute + 60) % (24 * 60) }
    const held = healthView(
      healthInput({ zone: 'UTC', reviewsToday: 3, schedule: { quietHours: quiet, dailyCap: 3 } }),
    )
    assert.equal(held.quietHours?.until, NOW - (NOW % MIN) + HOUR)
    assert.deepEqual(held.dailyCap, { cap: 3 })
    const room = healthView(
      healthInput({ reviewsToday: 2, schedule: { quietHours: null, dailyCap: 3 } }),
    )
    assert.equal(room.dailyCap, null)
  })

  it('leaves out an ended throttle and a cleared usage limit', () => {
    const state = {
      ...INITIAL_WATCH_STATE,
      throttle: { streak: 1, until: NOW - 1 },
      usageLimit: {
        until: NOW + HOUR,
        hits: 1,
        relimits: 0,
        cleared: true,
        failedChecks: 0,
        at: NOW - HOUR,
        scope: 'x',
        source: 'reset' as const,
        resetText: null,
      },
    }
    const health = healthView(healthInput({ state }))
    assert.equal(health.throttle, null)
    assert.equal(health.usageLimit, null)
  })
})

describe('activityView and usageView', () => {
  const event = (id: number, at: number, repo: string | null = 'acme/api'): StoredEvent => ({
    id,
    at,
    kind: 'review_done',
    repo,
    number: repo === null ? null : 412,
    headSha: null,
    detail: 'review done: 2 findings',
  })
  const pass = (jobId: number, at: number, outputTokens: number): StoredPassUsage => ({
    jobId,
    attempt: 1,
    pass: 'correctness',
    at,
    outcome: 'done',
    repo: 'acme/api',
    number: 412,
    inputTokens: 1,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.5,
    turns: 1,
    durationMs: 1000,
    apiDurationMs: 900,
    models: [],
  })

  it('lists history newest first and cuts to the limit', () => {
    const rows = activityView(
      [event(1, NOW - 3 * MIN), event(2, NOW - MIN), event(3, NOW - 2 * MIN)],
      2,
    )
    assert.deepEqual(
      rows.map((r) => r.id),
      [2, 3],
    )
    assert.deepEqual(activityView([], 5), [])
  })

  it('sums today, the last 7 days and all time', () => {
    const view = usageView(
      [pass(1, NOW - MIN, 10), pass(2, NOW - 3 * 24 * HOUR, 20), pass(3, NOW - 30 * 24 * HOUR, 40)],
      'UTC',
      NOW,
    )
    assert.equal(view.attempts.length, 3)
    assert.equal(view.totals.today.outputTokens, 10)
    assert.equal(view.totals.last7Days.outputTokens, 30)
    assert.equal(view.totals.allTime.outputTokens, 70)
    assert.equal(NO_USAGE.outputTokens, null)
  })

  it('describes one pull request from every record about it', () => {
    const waiting = note()
    const view = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [waiting, note({ number: 9 })],
      jobs: [job()],
      outcomes: [],
      events: [event(1, NOW - MIN), event(2, NOW - MIN, 'acme/web')],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    assert.equal(view.url, 'https://github.com/acme/api/pull/412')
    assert.equal(view.title, 'Add retry to the uploader')
    assert.equal(view.notifications.length, 1)
    assert.equal(view.notifications[0]?.waiting, true)
    assert.equal(view.activity.length, 1)
    assert.equal(view.jobs[0]?.state, 'queued')
  })
})

describe('the review of a pull request right now', () => {
  const at = (over: Partial<QueuedJob>): QueuedJob => job({ id: nextId++, ...over })

  it('is null with no queued or reviewing job, and counts only those', () => {
    assert.equal(reviewNow([], 'acme/api', 412), null)
    assert.equal(
      reviewNow([at({ state: 'done' }), at({ state: 'backlog' })], 'acme/api', 412),
      null,
    )
  })

  it('says reviewing before queued', () => {
    assert.deepEqual(
      reviewNow([at({ state: 'queued' }), at({ state: 'reviewing' })], 'acme/api', 412),
      {
        state: 'reviewing',
      },
    )
  })

  it('gives the place in the claim order: asked-for first, a failed job behind, then oldest first', () => {
    const jobs = [
      at({ number: 1, createdAt: 1 }),
      at({ number: 2, createdAt: 2, promoted: true }),
      at({ number: 3, createdAt: 3, promoted: true, lastFailedAt: 5 }),
      at({ number: 4, createdAt: 0 }),
    ]
    const place = (n: number): unknown => reviewNow(jobs, 'acme/api', n)
    assert.deepEqual(place(2), { state: 'queued', place: 1 })
    assert.deepEqual(place(4), { state: 'queued', place: 2 })
    assert.deepEqual(place(1), { state: 'queued', place: 3 })
    assert.deepEqual(place(3), { state: 'queued', place: 4 })
    assert.equal(place(99), null)
  })

  it('says what holds a queued review: a pause, or a usage limit that has not reset', () => {
    const jobs = [at({ number: 412, createdAt: 1 })]
    assert.equal(reviewHold(INITIAL_WATCH_STATE, NOW), null)
    assert.equal(reviewHold({ ...INITIAL_WATCH_STATE, paused: true }, NOW), 'paused')
    const limit = (until: number, cleared: boolean) =>
      reviewHold(
        {
          ...INITIAL_WATCH_STATE,
          usageLimit: {
            until,
            hits: 1,
            relimits: 0,
            cleared,
            failedChecks: 0,
            at: NOW - 5,
            scope: 'session',
            source: 'reset',
            resetText: null,
          },
        },
        NOW,
      )
    assert.equal(limit(NOW + 1, false), 'usage_limit')
    assert.equal(limit(NOW + 1, true), null)
    assert.equal(limit(NOW - 1, false), null)
    assert.deepEqual(reviewNow(jobs, 'acme/api', 412, 'paused'), {
      state: 'queued',
      place: 1,
      held: 'paused',
    })
    assert.deepEqual(reviewNow(jobs, 'acme/api', 412), { state: 'queued', place: 1 })
  })

  it('is on the inbox items and the pull request view, and reads the place from the whole queue', () => {
    const mine = at({ number: 412, promoted: true, createdAt: 50 })
    const other = at({ number: 7, promoted: true, createdAt: 10 })
    const view = inbox([note({ kind: 'needs_you' })], [other, mine])
    assert.deepEqual(view.needsYou[0]?.review, { state: 'queued', place: 2 })
    const pull = pullView({
      repo: 'acme/api',
      number: 412,
      notifications: [],
      jobs: [mine],
      queue: [other, mine],
      outcomes: [],
      events: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    })
    assert.deepEqual(pull.review, { state: 'queued', place: 2 })
    const reviewing = inbox([note({ kind: 'needs_you' })], [at({ state: 'reviewing' })])
    assert.deepEqual(reviewing.needsYou[0]?.review, { state: 'reviewing' })
    assert.equal(inbox([note({ kind: 'needs_you' })]).needsYou[0]?.review, null)
  })
})

describe('what the Usage and Activity screens add', () => {
  const pass = (
    jobId: number,
    at: number,
    over: Partial<StoredPassUsage> = {},
  ): StoredPassUsage => ({
    jobId,
    attempt: 1,
    pass: 'correctness',
    at,
    outcome: 'done',
    repo: 'acme/api',
    number: 412,
    inputTokens: 1,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.5,
    turns: 1,
    durationMs: 1000,
    apiDurationMs: 900,
    models: [
      {
        model: 'm',
        inputTokens: 1,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.5,
      },
    ],
    ...over,
  })

  it("carries each history row's kind", () => {
    const rows = activityView(
      [
        {
          id: 1,
          at: NOW,
          kind: 'usage_limit',
          repo: null,
          number: null,
          headSha: null,
          detail: 'x',
        },
      ],
      5,
    )
    assert.equal(rows[0]?.kind, 'usage_limit')
  })

  it('draws 30 local days oldest first with today last, and marks today and a missing figure as partial', () => {
    const rows = [
      pass(1, NOW - MIN),
      pass(2, NOW - 2 * DAY_MS, { costUsd: null, models: [] }),
      pass(3, NOW - 2 * DAY_MS - HOUR, { outcome: 'failed' }),
    ]
    const { daily } = usageExtras(rows, 'UTC', NOW)
    assert.equal(daily.length, USAGE_CHART_DAYS)
    const today = daily[daily.length - 1]
    assert.equal(today?.attempts, 1)
    assert.equal(today?.reviews, 1)
    assert.equal(today?.costUsd, 0.5)
    assert.equal(today?.partial, true)
    const earlier = daily.find((d) => d.attempts === 2)
    assert.ok(earlier !== undefined)
    assert.equal(earlier.reviews, 1)
    assert.equal(earlier.partial, true)
    const quiet = daily[0]
    assert.deepEqual(
      { attempts: quiet?.attempts, cost: quiet?.costUsd, partial: quiet?.partial },
      { attempts: 0, cost: 0, partial: false },
    )
    const days = daily.map((d) => d.day)
    assert.deepEqual([...days].sort(), days)
    assert.equal(new Set(days).size, USAGE_CHART_DAYS)
  })

  it('draws 30 distinct local days across a spring-forward and a fall-back, an attempt at 23:30 local on its own day', () => {
    const zone = 'America/Los_Angeles'
    for (const [local, utc, day] of [
      ['2026-03-08 23:30', '2026-03-09T06:30:00Z', '2026-03-08'],
      ['2026-11-01 23:30', '2026-11-02T07:30:00Z', '2026-11-01'],
    ] as const) {
      const at = Date.parse(utc)
      // `now` a day and a half later, so the chart spans the change either way
      const now = at + 36 * HOUR
      const { daily } = usageExtras([pass(1, at)], zone, now)
      assert.equal(daily.length, USAGE_CHART_DAYS, local)
      assert.equal(new Set(daily.map((d) => d.day)).size, USAGE_CHART_DAYS, local)
      assert.equal(daily.find((d) => d.attempts === 1)?.day, day, local)
    }
  })

  it('starts the read at the oldest chart day and keeps an attempt that straddles it whole', () => {
    const zone = 'America/Los_Angeles'
    const now = Date.parse('2026-12-07T20:00:00Z')
    const since = usageChartStart(now, zone)
    assert.equal(since, Date.parse('2026-11-08T08:00:00Z'))
    const straddling = [pass(1, since - 2 * MIN, { pass: 'trace' }), pass(1, since + 2 * MIN)]
    const inside = [pass(2, since + HOUR)]
    const before = [pass(3, since - HOUR)]
    const kept = attemptsStartingFrom([...straddling, ...inside, ...before], since)
    assert.deepEqual(
      kept.map((r) => r.jobId),
      [2],
      'an attempt that began before the first day is left out whole, not split',
    )
    const started = attemptsStartingFrom([pass(4, since + MIN), pass(4, since + 3 * MIN)], since)
    assert.equal(started.length, 2)
  })

  it('counts reviews as the attempts that ran to their end, per period', () => {
    const rows = [
      pass(1, NOW - MIN),
      pass(2, NOW - 2 * DAY_MS, { outcome: 'failed' }),
      pass(3, NOW - 3 * DAY_MS),
      pass(4, NOW - 20 * DAY_MS),
    ]
    assert.deepEqual(usageExtras(rows, 'UTC', NOW).reviews, {
      today: 1,
      last7Days: 2,
      last30Days: 3,
    })
  })

  it('sums output tokens by pass, largest first, and leaves out a pass that reported none', () => {
    const rows = [
      pass(1, NOW - MIN, { pass: 'trace', outputTokens: 50 }),
      pass(2, NOW - MIN, { pass: 'security', outputTokens: 300 }),
      pass(3, NOW - HOUR, { pass: 'security', outputTokens: 100 }),
      pass(4, NOW - HOUR, { pass: 'gate', outputTokens: null }),
    ]
    assert.deepEqual(usageExtras(rows, 'UTC', NOW).passes, [
      { pass: 'security', outputTokens: 400 },
      { pass: 'trace', outputTokens: 50 },
    ])
  })

  it('lists the settings that differ from an empty config.toml, and no secret', () => {
    const resolved = resolveConfig(
      '[github]\naccount = "octo-owner"\n[schedule]\nmax_reviews_per_day = 5\n[notify]\nwebhook = "https://hooks.example.com/SECRET-PATH-123"\n',
      'UTC',
    )
    assert.ok(resolved.ok)
    const { changed } = settingsDocument(resolved.config)
    assert.ok(changed.includes('schedule.max_reviews_per_day'))
    assert.ok(changed.includes('notify.webhook'))
    assert.equal(changed.includes('window.port'), false)
    assert.equal(JSON.stringify(changed).includes('SECRET-PATH'), false)
  })
})

describe('finding text shown as text', () => {
  it('undoes the Markdown escaping once: backslashes before punctuation and the four entities', () => {
    assert.equal(unescapeMarkdown('release\\_all.sh'), 'release_all.sh')
    assert.equal(unescapeMarkdown('\\*/x.sh'), '*/x.sh')
    assert.equal(
      unescapeMarkdown('&lt;stage&gt; -&gt; a &amp; b &quot;c&quot;'),
      '<stage> -> a & b "c"',
    )
    assert.equal(unescapeMarkdown('a\\\\b'), 'a\\b')
    // once: an escaped ampersand does not turn into the entity it spells
    assert.equal(unescapeMarkdown('&amp;lt;'), '&lt;')
    assert.equal(unescapeMarkdown('a\\nb'), 'a\\nb')
  })

  it('splits a finding into title and body with both unescaped, and keeps a script tag as plain text', () => {
    const { first, rest } = splitFirstLine(
      'Use release\\_all.sh for &lt;stage&gt;\nThe path \\*/x.sh goes -&gt; here &lt;script&gt;alert(1)&lt;/script&gt;',
      300,
    )
    assert.equal(first, 'Use release_all.sh for <stage>')
    assert.equal(rest, 'The path */x.sh goes -> here <script>alert(1)</script>')
  })
})
