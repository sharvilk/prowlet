// The list endpoints (`/api/lists/...`) against a real in-memory state database: Needs you with its groups, one group's
// page with a preview, and the four lists of what ended in the last day. Counts must equal the ones Home and the sidebar
// read from `/api/inbox`, a dry run is in no list, and every list is bounded.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { resolveConfig } from '../../src/core/config.js'
import {
  FINISHED_ROWS,
  GROUP_PAGE_ROWS,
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
import { REASON_PREFIX } from '../../src/core/notifications.js'
import type { NewNotification } from '../../src/core/notifications.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import type { KeptFinding, NewReviewRecord, WatchStore } from '../../src/core/watch-ports.js'
import { hmacBase64Url, safeEqual } from '../../src/ports/window.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { FAKE_PAGES, fixedClock, NO_ACTIONS } from '../fakes.js'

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
  preview?: { findings: { severity: string; lens: string; title: string }[]; more: number }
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
  }[]
  held?: { count: number; cut: boolean; reasons: { sentence: string; count: number }[] }
}
type Inbox = {
  counts: { needsYou: number }
  home: {
    outcomes24h: { changesAsked: number; approved: number; noFindings: number; failed: number }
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
    assert.deepEqual((doc.rows[1] as Row).preview, { findings: [], more: 0 })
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
    assert.equal(changes.total, inbox.home.outcomes24h.changesAsked)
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
    assert.deepEqual(changes.outcomes, { changesAsked: 3, approved: 2, noFindings: 1, failed: 1 })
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
      reasons: [{ sentence: `${REASON_PREFIX}another reviewer asked for changes.`, count: 2 }],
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
    assert.deepEqual(approved.held, { count: 0, cut: true, reasons: [] })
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
