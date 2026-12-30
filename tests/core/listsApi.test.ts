// The list endpoints (`/api/lists/...`) against a real in-memory state database: Needs you with its groups, one group's
// page with a preview, and the four lists of what ended in the last day. Counts must equal the ones Home and the sidebar
// read from `/api/inbox`, a dry run is in no list, and every list is bounded.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { resolveConfig } from '../../src/core/config.js'
import {
  BACKLOG_ROWS,
  BACKLOG_WHY,
  FINISHED_ROWS,
  GROUP_PAGE_ROWS,
  HELD_REASONS,
  LISTS_VERSION,
  NEEDS_YOU_ROWS,
  PREVIEW_FINDINGS,
} from '../../src/core/listsView.js'
import {
  createLocalApi,
  MAX_RESPONSE_CHARS,
  SESSION_COOKIE,
  SESSION_LABEL,
} from '../../src/core/localApi.js'
import type { LocalApiRequest, LocalApiResponse } from '../../src/core/localApi.js'
import { REASON_PREFIX, REQUEST_PREFIX } from '../../src/core/notifications.js'
import type { NewNotification } from '../../src/core/notifications.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import type { KeptFinding, NewReviewRecord, WatchStore } from '../../src/core/watch-ports.js'
import { hmacBase64Url, safeEqual } from '../../src/ports/window.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { NO_NOTES, FAKE_PAGES, fixedClock, NO_ACTIONS } from '../fakes.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const MIN = 60_000
const HOUR = 60 * MIN
const TOKEN = 'T'.repeat(43)
const HEAD = 'b'.repeat(40)

let store: WatchStore
let next = 1
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  next = 1
})
afterEach(() => store.close())

const resolved = resolveConfig('[github]\naccount = "octocat"\n', 'UTC')
assert.ok(resolved.ok)

const handle = createLocalApi({
  version: '1.0.0',
  notes: NO_NOTES,
  token: TOKEN,
  safeEqual,
  sessionMac: hmacBase64Url,
  randomId: () => 'code-abcdefghijklmnop',
  hmac: (key, text) => `h(${key}|${text})`,
  pages: FAKE_PAGES,
  read: () => ({ config: resolved.config, store }),
  lock: {
    inspect: () => Promise.resolve({ held: true as const, pid: 4123 }),
    acquire: () => Promise.reject(new Error('the API never takes the lock')),
  },
  actions: NO_ACTIONS,
  clock: fixedClock(T0),
  refused: () => undefined,
})

const SID = `v1.${T0}.${hmacBase64Url(TOKEN, `${SESSION_LABEL}${T0}`)}`
const get = (target: string, over: Partial<LocalApiRequest> = {}): Promise<LocalApiResponse> =>
  handle({
    method: 'GET',
    target,
    peer: '127.0.0.1',
    port: 4321,
    host: '127.0.0.1:4321',
    origin: undefined,
    cookie: `${SESSION_COOKIE}=${SID}`,
    secFetchSite: undefined,
    fetchMetadata: false,
    authorization: undefined,
    body: () => Promise.resolve(null),
    ...over,
  })
const getJson = async <T>(target: string): Promise<T> => {
  const answer = await get(target)
  assert.equal(answer.status, 200, answer.body)
  return JSON.parse(answer.body) as T
}

type Row = {
  id: number
  group: string
  part: string
  repo: string
  number: number
  title: string
  why: string | null
  author: string | null
  top: { severity: string; title: string; file: string; line: number | null } | null
  at: string
  preview?: {
    findings: { severity: string; lens: string; title: string }[]
    more: number
    from: string
  }
}
type NeedsYou = {
  version: number
  total: number
  drafts: number
  yourCall: number
  truncated: boolean
  groups: { key: string; part: string; count: number }[]
  repos: { repo: string; count: number }[]
  rows: Row[]
}
type Page = { group: string; total: number; rows: Row[]; repos: { repo: string; count: number }[] }
type Finished = {
  version: number
  name: string
  total: number
  truncated: boolean
  outcomes: Record<string, number>
  rows: {
    kind: string
    repo: string
    number: number
    title: string
    why: string | null
    author: string | null
    counts: unknown
    withComments: boolean
    since?: { word: string; asOf: string } | null
  }[]
  held?: {
    count: number
    cut: boolean
    reasonCount: number
    reasons: { sentence: string; count: number }[]
  }
}
type Inbox = {
  counts: { needsYou: number }
  home: {
    outcomes24h: {
      commented: number
      requested: number
      approved: number
      noFindings: number
      failed: number
    }
  }
}

const note = (over: Partial<NewNotification>, sentAt: number | null = T0 - HOUR): number => {
  const n = next++
  const id = store.raiseNotification({
    kind: 'draft_ready',
    jobId: null,
    repo: 'acme/api',
    number: n,
    headSha: HEAD,
    title: `Change ${n}`,
    summary: null,
    counts: { major: 1 },
    reviewId: '77',
    condition: null,
    episode: null,
    dry: false,
    createdAt: T0 - HOUR,
    ...over,
  })
  assert.notEqual(id, null)
  if (sentAt !== null) store.markSent(id as number, sentAt)
  return id as number
}

const finding = (over: Partial<KeptFinding> = {}): KeptFinding => ({
  id: 'f1',
  severity: 'major',
  category: 'correctness',
  file: 'src/a.ts',
  line: 10,
  endLine: null,
  text: 'The limit runs after the insert\nA burst still stores every row.',
  kept: true,
  lens: 'trace',
  verdict: 'stands',
  ...over,
})

const record = (
  jobId: number,
  repo: string,
  number: number,
  findings: KeptFinding[],
): NewReviewRecord => ({
  jobId,
  repo,
  number,
  headSha: HEAD,
  baseSha: 'c'.repeat(40),
  gate: 'REVISE',
  reasons: [],
  findingsText: '',
  findings,
  draftText: null,
  coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
  lenses: [],
  postedKind: 'draft',
  reviewId: 77,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: T0 - HOUR,
})

/** A queued job for the pull request, so it has an author; its head matches the notification's. */
const withJob = (n: number, author: string): void => {
  store.saveCheck(
    {
      repo: 'acme/api',
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 5 * MIN,
      fingerprint: null,
      detail: null,
    },
    {
      repo: 'acme/api',
      number: n,
      headSha: HEAD,
      baseSha: 'c'.repeat(40),
      baseRef: 'main',
      title: `Change ${n}`,
      author,
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
}

describe('/api/lists/needs-you', () => {
  it('lists everything waiting by group, oldest first within a group, with true counts that equal the inbox', async () => {
    const draftMajor = note({ counts: { major: 1 }, createdAt: T0 - 3 * HOUR }, T0 - 3 * HOUR)
    const blockerOld = note(
      { counts: { blocker: 1, major: 2 }, createdAt: T0 - 5 * HOUR },
      T0 - 5 * HOUR,
    )
    const blockerNew = note({ counts: { blocker: 1 }, createdAt: T0 - 2 * HOUR }, T0 - 2 * HOUR)
    const sensitive = note(
      { kind: 'needs_you', counts: null, summary: NEEDS_YOU_SUMMARIES.sensitive_files },
      T0 - HOUR,
    )
    const other = note({
      kind: 'needs_you',
      counts: null,
      summary: 'something PRowlet does not know',
    })
    const fork = note({
      kind: 'needs_you',
      repo: 'acme/web',
      counts: null,
      summary: NEEDS_YOU_SUMMARIES.fork,
    })
    const doc = await getJson<NeedsYou>('/api/lists/needs-you')
    assert.equal(doc.version, LISTS_VERSION)
    assert.equal(doc.total, 6)
    assert.equal(doc.drafts, 3)
    assert.equal(doc.yourCall, 3)
    assert.deepEqual(
      doc.groups.map((g) => [g.key, g.part, g.count]),
      [
        ['blockers', 'draft', 2],
        ['majors', 'draft', 1],
        ['sensitive', 'call', 1],
        ['forks', 'call', 1],
        ['other', 'call', 1],
      ],
    )
    assert.deepEqual(
      doc.rows.map((r) => r.id),
      [blockerOld, blockerNew, draftMajor, sensitive, fork, other],
    )
    assert.deepEqual(doc.repos, [
      { repo: 'acme/api', count: 5 },
      { repo: 'acme/web', count: 1 },
    ])
    const inbox = await getJson<Inbox>('/api/inbox')
    assert.equal(doc.total, inbox.counts.needsYou)
  })

  it('gives a draft its worst kept finding and its author, and a Your call row its recorded sentence', async () => {
    const id = note({ counts: { major: 1, nit: 1 } })
    const pull = next - 1
    withJob(pull, 'octocat')
    store.saveReviewRecord(
      record(1, 'acme/api', pull, [
        finding({ id: 'n', severity: 'nit', text: 'A nit title\nbody', line: null }),
        finding({ id: 'r', severity: 'blocker', kept: false, text: 'Refuted one\nbody' }),
        finding({
          id: 'm',
          severity: 'major',
          text: 'The limit runs after the insert\nbody',
          line: 88,
        }),
      ]),
    )
    note({ kind: 'needs_you', counts: null, summary: NEEDS_YOU_SUMMARIES.too_big })
    const doc = await getJson<NeedsYou>('/api/lists/needs-you')
    const row = doc.rows.find((r) => r.id === id)
    assert.deepEqual(row?.top, {
      severity: 'major',
      title: 'The limit runs after the insert',
      file: 'src/a.ts',
      line: 88,
    })
    assert.equal(row?.author, 'octocat')
    const call = doc.rows.find((r) => r.group === 'too_big')
    assert.equal(call?.top, null)
    assert.equal(call?.why, NEEDS_YOU_SUMMARIES.too_big)
  })

  it('leaves out a dry run, a notice that was touched and an item that finished, and counts none of them', async () => {
    note({ dry: true })
    const touched = note({})
    store.markTouched(touched, T0 - 30 * MIN)
    note({ kind: 'approved', counts: null })
    const doc = await getJson<NeedsYou>('/api/lists/needs-you')
    assert.equal(doc.total, 0)
    assert.deepEqual(doc.rows, [])
  })

  it('carries at most the first NEEDS_YOU_ROWS rows and still counts every waiting item', async () => {
    for (let i = 0; i < NEEDS_YOU_ROWS + 10; i++) note({ counts: { minor: 1 } })
    const doc = await getJson<NeedsYou>('/api/lists/needs-you')
    assert.equal(doc.rows.length, NEEDS_YOU_ROWS)
    assert.equal(doc.total, NEEDS_YOU_ROWS + 10)
    assert.equal(doc.groups[0]?.count, NEEDS_YOU_ROWS + 10)
  })

  it('answers inside the response cap with the rows and records the cap allows', async () => {
    const long = 'x'.repeat(400)
    for (let i = 0; i < NEEDS_YOU_ROWS; i++) {
      note({ title: long, counts: { blocker: 1 } })
      store.saveReviewRecord(
        record(
          i + 1,
          'acme/api',
          next - 1,
          Array.from({ length: 30 }, (_, k) => finding({ id: `f${k}`, text: `${long}\n${long}` })),
        ),
      )
    }
    const answer = await get('/api/lists/needs-you')
    assert.equal(answer.status, 200)
    assert.ok(answer.body.length < MAX_RESPONSE_CHARS, `${answer.body.length} characters`)
    const page = await get('/api/lists/needs-you/blockers')
    assert.equal(page.status, 200)
    assert.ok(page.body.length < MAX_RESPONSE_CHARS, `${page.body.length} characters`)
  })
})

describe('/api/lists/needs-you/<group>', () => {
  it('lists one group, oldest first, each with the kept findings of its newest record, worst first', async () => {
    const a = note({ counts: { blocker: 1, major: 1 }, createdAt: T0 - 4 * HOUR }, T0 - 4 * HOUR)
    const pullA = next - 1
    const b = note({ counts: { blocker: 1 }, createdAt: T0 - 2 * HOUR }, T0 - 2 * HOUR)
    note({ counts: { major: 1 } })
    store.saveReviewRecord(
      record(1, 'acme/api', pullA, [
        finding({ id: '1', severity: 'major', text: 'A major\nx', lens: 'scrutiny' }),
        finding({
          id: '2',
          severity: 'blocker',
          text: 'The blocker\nx',
          file: 'src/b.ts',
          line: 3,
        }),
        finding({ id: '3', severity: 'minor', kept: false, text: 'Refuted\nx' }),
      ]),
    )
    const doc = await getJson<Page>('/api/lists/needs-you/blockers')
    assert.equal(doc.group, 'blockers')
    assert.equal(doc.total, 2)
    assert.deepEqual(
      doc.rows.map((r) => r.id),
      [a, b],
    )
    const first = doc.rows[0] as Row
    assert.deepEqual(
      first.preview?.findings.map((f) => [f.severity, f.title, f.lens]),
      [
        ['blocker', 'The blocker', 'trace'],
        ['major', 'A major', 'scrutiny'],
      ],
    )
    assert.deepEqual(first.preview?.more, 0)
    assert.deepEqual((doc.rows[1] as Row).preview, { findings: [], more: 0, from: 'none' })
    assert.deepEqual(doc.repos, [{ repo: 'acme/api', count: 2 }])
  })

  it('lists at most PREVIEW_FINDINGS findings in a preview and counts the rest, and at most GROUP_PAGE_ROWS rows', async () => {
    for (let i = 0; i < GROUP_PAGE_ROWS + 5; i++) note({ counts: { blocker: 1 } })
    store.saveReviewRecord(
      record(
        1,
        'acme/api',
        1,
        Array.from({ length: PREVIEW_FINDINGS + 3 }, (_, k) => finding({ id: `f${k}` })),
      ),
    )
    const doc = await getJson<Page>('/api/lists/needs-you/blockers')
    assert.equal(doc.total, GROUP_PAGE_ROWS + 5)
    assert.equal(doc.rows.length, GROUP_PAGE_ROWS)
    assert.equal(doc.rows[0]?.preview?.findings.length, PREVIEW_FINDINGS)
    assert.equal(doc.rows[0]?.preview?.more, 3)
  })

  it('says 404 for a group that does not exist and for a list with a part it does not have', async () => {
    assert.equal((await get('/api/lists/needs-you/nonsense')).status, 404)
    assert.equal((await get('/api/lists/needs-you/..')).status, 404)
    assert.equal((await get('/api/lists/approved/blockers')).status, 404)
    assert.equal((await get('/api/lists/other-list')).status, 404)
  })
})

describe('the lists of the last 24 hours', () => {
  const finishedRows = (): void => {
    note(
      { kind: 'posted', counts: { major: 1, minor: 2 }, createdAt: T0 - 10 * MIN },
      T0 - 10 * MIN,
    )
    note(
      {
        kind: 'posted',
        counts: null,
        summary: `${REASON_PREFIX}another reviewer asked for changes.`,
      },
      T0 - 3 * HOUR,
    )
    note(
      {
        kind: 'posted',
        counts: null,
        summary: `${REASON_PREFIX}another reviewer asked for changes.`,
      },
      T0 - 3 * HOUR,
    )
    note({ kind: 'approved', counts: null }, T0 - HOUR)
    note({
      kind: 'approved',
      counts: { minor: 1 },
      summary: 'Approved with 1 minor finding (balanced mode).',
    })
    note({ kind: 'no_findings', counts: null })
    note({ kind: 'failed', counts: null, summary: 'the review did not finish' })
    note({ kind: 'posted', dry: true })
    note({ kind: 'posted', createdAt: T0 - 25 * HOUR }, T0 - 25 * HOUR)
    note({ kind: 'reminder' })
  }

  it('gives each list the true count Home and the sidebar read, and its rows newest first', async () => {
    finishedRows()
    const inbox = await getJson<Inbox>('/api/inbox')
    const changes = await getJson<Finished>('/api/lists/changes')
    const approved = await getJson<Finished>('/api/lists/approved')
    const none = await getJson<Finished>('/api/lists/no-findings')
    const failed = await getJson<Finished>('/api/lists/failed')
    assert.equal(changes.total, inbox.home.outcomes24h.commented)
    assert.equal(approved.total, inbox.home.outcomes24h.approved)
    assert.equal(none.total, inbox.home.outcomes24h.noFindings)
    assert.equal(failed.total, inbox.home.outcomes24h.failed)
    assert.deepEqual(
      [changes, approved, none, failed].map((d) => [d.total, d.rows.length, d.truncated]),
      [
        [3, 3, false],
        [2, 2, false],
        [1, 1, false],
        [1, 1, false],
      ],
    )
    assert.deepEqual(changes.outcomes, {
      commented: 3,
      requested: 0,
      approved: 2,
      noFindings: 1,
      failed: 1,
    })
    assert.equal(changes.version, LISTS_VERSION)
    assert.equal(changes.name, 'changes')
    assert.deepEqual(changes.rows[0]?.counts, { major: 1, minor: 2 })
    assert.equal(failed.rows[0]?.why, 'the review did not finish')
  })

  it('counts no dry run, no reminder and nothing older than a day in any list', async () => {
    finishedRows()
    const changes = await getJson<Finished>('/api/lists/changes')
    assert.equal(changes.rows.length, 3)
    for (const row of changes.rows) assert.equal(row.kind, 'posted')
    assert.ok(!changes.rows.some((r) => r.title === 'Change 8'), 'the dry run is not listed')
  })

  it('carries an author when the pull request has a job', async () => {
    note({ kind: 'no_findings', counts: null })
    withJob(next - 1, 'octocat')
    const none = await getJson<Finished>('/api/lists/no-findings')
    assert.equal(none.rows[0]?.author, 'octocat')
  })

  it('says what was kept from approval from the reasons on the Comment rows, and only on Approved', async () => {
    finishedRows()
    const approved = await getJson<Finished>('/api/lists/approved')
    assert.deepEqual(approved.held, {
      count: 2,
      cut: false,
      reasonCount: 1,
      reasons: [
        {
          sentence: 'Another reviewer asked for changes',
          count: 2,
          pulls: ['acme/api#3', 'acme/api#2'],
        },
      ],
    })
    assert.equal((await getJson<Finished>('/api/lists/changes')).held, undefined)
  })

  it('carries at most FINISHED_ROWS rows, says it was cut, and still gives the true count', async () => {
    for (let i = 0; i < FINISHED_ROWS + 5; i++) note({ kind: 'posted', counts: { minor: 1 } })
    const changes = await getJson<Finished>('/api/lists/changes')
    assert.equal(changes.total, FINISHED_ROWS + 5)
    assert.equal(changes.rows.length, FINISHED_ROWS)
    assert.equal(changes.truncated, true)
    const approved = await getJson<Finished>('/api/lists/approved')
    assert.deepEqual(approved.held, { count: 0, cut: true, reasonCount: 0, reasons: [] })
  })

  it('answers an empty list with a total of zero', async () => {
    const failed = await getJson<Finished>('/api/lists/failed')
    assert.deepEqual([failed.total, failed.rows, failed.truncated], [0, [], false])
  })
})

describe('the guards on the list endpoints', () => {
  it('refuse a request with no session, and answer a method other than GET with 405', async () => {
    assert.equal((await get('/api/lists/needs-you', { cookie: undefined })).status, 403)
    assert.equal(
      (await get('/api/lists/needs-you', { method: 'POST', origin: 'http://127.0.0.1:4321' }))
        .status,
      405,
    )
  })
})

describe('whose review a row and a preview come from', () => {
  const fromOf = (doc: Page, i = 0): string | undefined => doc.rows[i]?.preview?.from

  it("says the preview is from the draft's own review when the newest record is that job's", async () => {
    note({ jobId: 41, counts: { blocker: 1 } })
    store.saveReviewRecord(record(41, 'acme/api', next - 1, [finding({ severity: 'blocker' })]))
    const doc = await getJson<Page>('/api/lists/needs-you/blockers')
    assert.equal(fromOf(doc), 'review')
    assert.equal(doc.rows[0]?.preview?.findings.length, 1)
  })

  it('says it is from the newest review when a later job wrote the newest record, or the draft names no job', async () => {
    note({ jobId: 41, counts: { blocker: 1 } })
    const later = next - 1
    store.saveReviewRecord(record(42, 'acme/api', later, [finding({ severity: 'blocker' })]))
    note({ jobId: null, counts: { blocker: 1 } })
    store.saveReviewRecord(record(43, 'acme/api', next - 1, [finding({ severity: 'blocker' })]))
    const doc = await getJson<Page>('/api/lists/needs-you/blockers')
    assert.deepEqual([fromOf(doc, 0), fromOf(doc, 1)], ['newest', 'newest'])
  })

  it('says no record was kept when the pull request has none, and shows an empty preview', async () => {
    note({ jobId: 41, counts: { blocker: 1 } })
    const doc = await getJson<Page>('/api/lists/needs-you/blockers')
    assert.deepEqual(doc.rows[0]?.preview, { findings: [], more: 0, from: 'none' })
  })

  it('gives the same top finding to the same row on Needs you and on its group page, and none to a Your call row', async () => {
    const draft = note({ jobId: 41, counts: { blocker: 1 } })
    store.saveReviewRecord(record(41, 'acme/api', next - 1, [finding({ severity: 'blocker' })]))
    const call = note({ kind: 'needs_you', counts: null, summary: NEEDS_YOU_SUMMARIES.too_big })
    store.saveReviewRecord(record(44, 'acme/api', next - 1, [finding({ severity: 'blocker' })]))
    const needs = await getJson<NeedsYou>('/api/lists/needs-you')
    const page = await getJson<Page>('/api/lists/needs-you/blockers')
    const bigPage = await getJson<Page>('/api/lists/needs-you/too_big')
    const topOf = (rows: Row[], id: number) => rows.find((r) => r.id === id)?.top
    assert.ok(topOf(needs.rows, draft))
    assert.deepEqual(topOf(page.rows, draft), topOf(needs.rows, draft))
    assert.equal(topOf(needs.rows, call), null)
    assert.equal(topOf(bigPage.rows, call), null)
    assert.equal(bigPage.rows[0]?.preview?.findings.length, 1, 'a Your call row still previews')
  })

  it('keeps the job out of /api/inbox', async () => {
    note({ jobId: 41 })
    const inbox = await getJson<{ needsYou: Record<string, unknown>[] }>('/api/inbox')
    assert.equal('jobId' in (inbox.needsYou[0] ?? {}), false)
  })
})

describe('the finished rows', () => {
  it('say whether an approval carried comments by a flag, true only for the approval that says so', async () => {
    note({ kind: 'approved', counts: null, summary: 'Approved' }, T0 - 2 * HOUR)
    note({
      kind: 'approved',
      counts: { minor: 1 },
      summary: 'Approved with 1 minor finding (balanced mode).',
    })
    note({ kind: 'posted', counts: { minor: 1 }, summary: 'Approved with a flaw in its wording.' })
    const approved = await getJson<Finished>('/api/lists/approved')
    assert.deepEqual(
      approved.rows.map((r) => r.withComments),
      [true, false],
    )
    const changes = await getJson<Finished>('/api/lists/changes')
    assert.deepEqual(
      changes.rows.map((r) => r.withComments),
      [false],
    )
  })
})

describe('a finding whose severity is a name from the object prototype', () => {
  it('ranks after the five severities, and never decides the top finding', async () => {
    note({ jobId: 7, counts: { nit: 1 } })
    store.saveReviewRecord(
      record(7, 'acme/api', next - 1, [
        finding({ id: 'a', severity: 'constructor', text: 'Odd one\nx' }),
        finding({ id: 'b', severity: 'toString', text: 'Odder one\nx' }),
        finding({ id: 'c', severity: 'nit', text: 'A nit\nx' }),
      ]),
    )
    const doc = await getJson<NeedsYou>('/api/lists/needs-you')
    assert.equal(doc.rows[0]?.top?.title, 'A nit')
  })
})

describe('notices about PRowlet itself', () => {
  it('are in no finished list and no total of it, and the totals of every list still equal the inbox', async () => {
    const kinds = ['posted', 'approved', 'no_findings', 'failed'] as const
    kinds.forEach((kind, i) => {
      note({ kind, counts: null })
      note({
        kind,
        repo: null,
        number: null,
        title: 'PRowlet',
        episode: `notice-${i}`,
        counts: null,
      })
    })
    const inbox = await getJson<Inbox>('/api/inbox')
    const names = ['changes', 'approved', 'no-findings', 'failed']
    for (const name of names) {
      const doc = await getJson<Finished>(`/api/lists/${name}`)
      assert.equal(doc.total, 1, name)
      assert.equal(doc.rows.length, 1, name)
      assert.ok(
        doc.rows.every((r) => r.repo !== null && r.number !== null),
        name,
      )
      assert.deepEqual(doc.outcomes, {
        commented: 1,
        requested: 0,
        approved: 1,
        noFindings: 1,
        failed: 1,
      })
    }
    assert.deepEqual(inbox.home.outcomes24h, {
      commented: 1,
      requested: 0,
      approved: 1,
      noFindings: 1,
      failed: 1,
    })
  })

  it("leave the Approved list's held reasons alone", async () => {
    note({ kind: 'approved', counts: null })
    note({
      kind: 'posted',
      repo: null,
      number: null,
      title: 'PRowlet',
      episode: 'notice-held',
      counts: null,
      summary: `${REASON_PREFIX}a notice.`,
    })
    const approved = await getJson<Finished>('/api/lists/approved')
    assert.equal(approved.held?.count, 0)
  })
})

describe('the response cap on the finished lists', () => {
  const long = 'y'.repeat(2000)

  it('answers a full list of the longest rows inside the cap, and still counts them all', async () => {
    for (let i = 0; i < FINISHED_ROWS + 20; i++) {
      note({
        kind: 'posted',
        title: long,
        summary: long,
        counts: { blocker: 1, major: 2, minor: 3 },
      })
      withJob(next - 1, 'a'.repeat(500))
    }
    const answer = await get('/api/lists/changes')
    assert.equal(answer.status, 200)
    assert.ok(answer.body.length < MAX_RESPONSE_CHARS, `${answer.body.length} characters`)
    const doc = JSON.parse(answer.body) as Finished
    assert.equal(doc.rows.length, FINISHED_ROWS)
    assert.equal(doc.total, FINISHED_ROWS + 20)
    assert.ok(doc.rows.every((r) => (r.author ?? '').length <= 100))
  })

  it('answers Approved with the most held reasons, each of long text, inside the cap and with each reason cut', async () => {
    note({ kind: 'approved', counts: null })
    for (let i = 0; i < FINISHED_ROWS; i++) {
      note({
        kind: 'posted',
        counts: null,
        title: long,
        summary: `${REASON_PREFIX}${String(i % 20)}${long}.`,
      })
    }
    const answer = await get('/api/lists/approved')
    assert.equal(answer.status, 200)
    assert.ok(answer.body.length < MAX_RESPONSE_CHARS, `${answer.body.length} characters`)
    const held = (JSON.parse(answer.body) as Finished).held
    assert.equal(held?.count, FINISHED_ROWS)
    assert.equal(held?.reasons.length, HELD_REASONS)
    assert.ok(held !== undefined && held.reasonCount > HELD_REASONS)
    assert.ok(held?.reasons.every((r) => r.sentence.length <= 400))
  })
})

describe('what happened since, on Changes asked and Approved', () => {
  const B = 'e'.repeat(40)
  const wordsOf = (doc: Finished): Record<number, string | null | undefined> =>
    Object.fromEntries(
      doc.rows.map((r) => [r.number, r.since === undefined ? undefined : (r.since?.word ?? null)]),
    )

  const followUp = (n: number): void => {
    store.saveCheck(
      {
        repo: 'acme/api',
        number: n,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: T0,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number: n,
        headSha: B,
        baseSha: 'c'.repeat(40),
        baseRef: 'main',
        title: `Change ${n}`,
        author: 'sam',
        via: 'user',
        state: 'queued',
        source: 'search',
        rereview: true,
      },
    )
  }

  it('says each Approved row’s word from what the pass stored', async () => {
    const merged = note({ kind: 'approved', counts: null })
    const same = note({ kind: 'approved', counts: null })
    const moved = note({ kind: 'approved', counts: null })
    const unread = note({ kind: 'approved', counts: null })
    store.noteHeadSeen('acme/api', merged, HEAD, T0 - MIN, 'merged')
    store.noteHeadSeen('acme/api', same, HEAD, T0 - MIN, 'open')
    store.noteHeadSeen('acme/api', moved, B, T0 - MIN, 'open')
    const doc = await getJson<Finished>('/api/lists/approved')
    assert.deepEqual(wordsOf(doc), {
      [merged]: 'merged',
      [same]: 'no change',
      [moved]: 'new commits since',
      [unread]: null,
    })
    assert.equal(
      doc.rows.find((r) => r.number === merged)?.since?.asOf,
      new Date(T0 - MIN).toISOString(),
    )
  })

  it('calls an approval over once the same job approved the commit again, unless the pull request is merged', async () => {
    const twice = (jobId: number, state: 'open' | 'merged'): number => {
      const n = note({ kind: 'approved', counts: null, jobId, createdAt: T0 - 3 * HOUR })
      note({ kind: 'approved', counts: null, jobId, number: n, createdAt: T0 - 2 * HOUR })
      store.noteHeadSeen('acme/api', n, HEAD, T0 - MIN, state)
      return n
    }
    const open = twice(501, 'open')
    const merged = twice(502, 'merged')
    const doc = await getJson<Finished>('/api/lists/approved')
    const words = (n: number) => doc.rows.filter((r) => r.number === n).map((r) => r.since?.word)
    assert.deepEqual(words(open), ['no change', 'approval withdrawn'], 'newest first')
    assert.deepEqual(words(merged), ['merged', 'merged'])
  })

  it('ignores a read made before PRowlet spoke: a pull request closed, then reopened and approved again, is not "closed"', async () => {
    const reopened = note({ kind: 'approved', counts: null, createdAt: T0 - 10 * MIN })
    store.noteHeadSeen('acme/api', reopened, HEAD, T0 - HOUR, 'closed')
    const doc = await getJson<Finished>('/api/lists/approved')
    assert.deepEqual(wordsOf(doc), { [reopened]: null })
  })

  it('says each Changes asked row’s word, with a follow-up queued for a newer head', async () => {
    const closed = note({ kind: 'posted', counts: { major: 1 } })
    const queued = note({ kind: 'posted', counts: { major: 1 } })
    const quiet = note({ kind: 'posted', counts: { major: 1 } })
    store.noteHeadSeen('acme/api', closed, HEAD, T0 - MIN, 'closed')
    store.noteHeadSeen('acme/api', queued, B, T0 - MIN, 'open')
    followUp(queued)
    store.noteHeadSeen('acme/api', quiet, HEAD, T0 - MIN, 'open')
    const doc = await getJson<Finished>('/api/lists/changes')
    assert.deepEqual(wordsOf(doc), {
      [closed]: 'closed',
      [queued]: 'follow-up queued',
      [quiet]: 'no change',
    })
  })

  it('leaves the word out of the lists it is not for', async () => {
    note({ kind: 'no_findings', counts: null })
    note({ kind: 'failed', counts: null, summary: 'the review did not finish' })
    for (const name of ['no-findings', 'failed']) {
      const doc = await getJson<Finished>(`/api/lists/${name}`)
      assert.equal(doc.rows.length, 1)
      assert.equal('since' in (doc.rows[0] ?? {}), false)
    }
  })
})

describe('the Backlog list', () => {
  type Backlog = {
    version: number
    total: number
    truncated: boolean
    rows: {
      repo: string
      number: number
      title: string
      author: string | null
      why: string
      at: string
    }[]
  }
  const hold = (
    number: number,
    source: 'search' | 'notification',
    at: number,
    state = 'backlog',
  ) => {
    store.saveCheck(
      {
        repo: 'acme/api',
        number,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: true,
        checkedAt: at,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number,
        headSha: HEAD,
        baseSha: 'c'.repeat(40),
        baseRef: 'main',
        title: `Pull ${number}`,
        author: 'sam',
        via: 'user',
        state: state as 'backlog',
        source,
      },
    )
  }

  it('lists the backlog oldest first with each one’s number, author and why, and leaves out jobs in any other state', async () => {
    hold(7, 'notification', T0 - 2 * HOUR)
    hold(5, 'search', T0 - 5 * HOUR)
    hold(6, 'search', T0 - 3 * HOUR, 'queued')
    const doc = await getJson<Backlog>('/api/lists/backlog')
    assert.equal(doc.version, LISTS_VERSION)
    assert.equal(doc.total, 2)
    assert.equal(doc.truncated, false)
    assert.deepEqual(
      doc.rows.map((r) => [r.repo, r.number, r.title, r.author, r.why]),
      [
        ['acme/api', 5, 'Pull 5', 'sam', BACKLOG_WHY.firstStart],
        ['acme/api', 7, 'Pull 7', 'sam', BACKLOG_WHY.later],
      ],
    )
    assert.equal(doc.rows[0]?.at, new Date(T0 - 5 * HOUR).toISOString())
  })

  it('agrees with the Queue figure on Home and says when it was cut', async () => {
    for (let n = 1; n <= BACKLOG_ROWS + 3; n++) hold(n, 'search', T0 - 10 * HOUR + n)
    const doc = await getJson<Backlog>('/api/lists/backlog')
    const inbox = await getJson<{ home: { kpis: { queue: { backlog: number } } } }>('/api/inbox')
    assert.equal(doc.total, inbox.home.kpis.queue.backlog)
    assert.equal(doc.rows.length, BACKLOG_ROWS)
    assert.equal(doc.truncated, true)
    assert.equal(doc.rows[0]?.number, 1)
  })

  it('is empty when nothing is held back, and has no page under it', async () => {
    const doc = await getJson<Backlog>('/api/lists/backlog')
    assert.deepEqual([doc.total, doc.rows.length, doc.truncated], [0, 0, false])
    assert.equal((await get('/api/lists/backlog/blockers')).status, 404)
  })
})

describe('/api/lists/requested', () => {
  type RequestedRow = Finished['rows'][number] & {
    request?: { stands: boolean; label: string; detail: string; at: string } | null
  }

  const requestOn = (n: number, how: 'standing' | 'fixed'): void => {
    withJob(n, 'sam')
    const claimed = store.claimNext(T0 - 4 * MIN)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', T0 - 3 * MIN, 0, false, undefined, undefined)
    store.logChangeRequest({
      jobId: claimed.id,
      repo: 'acme/api',
      number: n,
      headSha: HEAD,
      repositoryId: '5001',
      now: T0 - 2 * MIN,
    })
    store.recordChangeRequest(claimed.id, 900 + n, T0 - MIN)
    if (how === 'fixed') store.settleChangeRequest(claimed.id, 'fixed', T0 - 30_000)
  }

  const seedMixed = (): { standing: number; taken: number } => {
    const comment = note({ kind: 'posted', counts: { minor: 1 }, summary: null })
    const held = note({
      kind: 'posted',
      counts: null,
      summary: `${REASON_PREFIX}a check is failing.`,
    })
    const standing = note({
      kind: 'posted',
      counts: { blocker: 1 },
      summary: `${REQUEST_PREFIX}1 blocker.`,
    })
    const taken = note({
      kind: 'posted',
      counts: { major: 2 },
      summary: `${REQUEST_PREFIX}2 major.`,
    })
    note({ kind: 'approved', counts: null })
    requestOn(standing, 'standing')
    requestOn(taken, 'fixed')
    assert.ok(comment > 0 && held > 0)
    return { standing, taken }
  }

  it('lists the requests alone, counts them apart from the Comments, and says whether each stands', async () => {
    seedMixed()
    const requested = await getJson<Finished>('/api/lists/requested')
    const changes = await getJson<Finished>('/api/lists/changes')
    assert.equal(requested.name, 'requested')
    assert.equal(requested.total, 2)
    assert.equal(requested.rows.length, 2)
    assert.ok(requested.rows.every((r) => r.why?.startsWith(REQUEST_PREFIX)))
    // the Comment list holds no request, and its count has none in it
    assert.equal(changes.total, 2)
    assert.ok(changes.rows.every((r) => !r.why?.startsWith(REQUEST_PREFIX)))
    assert.ok(changes.rows.every((r) => (r as RequestedRow).request === undefined))
    const states = (requested.rows as RequestedRow[]).map((r) => [r.number, r.request?.label])
    assert.deepEqual(
      states.sort((a, b) => Number(a[0]) - Number(b[0])),
      [
        [3, 'Request stands'],
        [4, 'Request taken back'],
      ],
    )
    const taken = (requested.rows as RequestedRow[]).find((r) => r.number === 4)
    assert.match(taken?.request?.detail ?? '', /no longer in the pull request/)
    assert.equal(taken?.request?.stands, false)
  })

  it('has the same count on every tab, on Home and in the list: a request is never in the Commented one', async () => {
    seedMixed()
    const inbox = await getJson<Inbox>('/api/inbox')
    const requested = await getJson<Finished>('/api/lists/requested')
    const changes = await getJson<Finished>('/api/lists/changes')
    assert.equal(inbox.home.outcomes24h.requested, 2)
    assert.equal(inbox.home.outcomes24h.commented, 2)
    assert.equal(requested.total, inbox.home.outcomes24h.requested)
    assert.equal(changes.total, inbox.home.outcomes24h.commented)
    assert.deepEqual(requested.outcomes, changes.outcomes)
    assert.equal(requested.outcomes['requested'], 2)
    assert.equal(requested.outcomes['approved'], 1)
  })

  it('never counts a request as an approval, and an approval whose words match is not a request', async () => {
    note({ kind: 'approved', counts: null, summary: `${REQUEST_PREFIX}1 blocker.` })
    const inbox = await getJson<Inbox>('/api/inbox')
    assert.equal(inbox.home.outcomes24h.requested, 0)
    assert.equal(inbox.home.outcomes24h.approved, 1)
    assert.equal((await getJson<Finished>('/api/lists/requested')).total, 0)
  })
})
