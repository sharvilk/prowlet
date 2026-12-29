// The Memory screen's endpoints (`/api/memory`, `/api/memory/<owner>/<repo>`) against a real in-memory state database
// and notes held in memory: what they list, that their figures are the ones `prowlet memory` prints for the same
// notes, that an unreadable file is a sentence of its own, and that no write is reachable.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { openWindow } from '../../src/core/command-window.js'
import { resolveConfig } from '../../src/core/config.js'
import type { ProwletConfig } from '../../src/core/config.js'
import {
  createLocalApi,
  MAX_RESPONSE_CHARS,
  SESSION_COOKIE,
  SESSION_LABEL,
} from '../../src/core/localApi.js'
import type { LocalApiRequest, LocalApiResponse } from '../../src/core/localApi.js'
import { REPO_NOTES_MAX } from '../../src/core/memory.js'
import { readOnlyNotes } from '../../src/core/memoryStore.js'
import type { ApiNotes } from '../../src/core/memoryStore.js'
import { NOTES_FOLDER_UNREADABLE, NOTES_UNREADABLE } from '../../src/core/memoryView.js'
import type { MemoryDocument, RepoListDocument } from '../../src/core/memoryView.js'
import type { RepoMemoryRecord } from '../../src/core/repoMemory.js'
import type { NewReviewRecord, WatchStore } from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { hmacBase64Url, safeEqual } from '../../src/ports/window.js'
import { FAKE_PAGES, NO_ACTIONS, fixedClock } from '../fakes.js'
import type { fakeWindow } from '../fakes.js'
import { PROFILE, commandPorts, notesRig } from '../memoryRig.js'

const T0 = Date.parse('2026-12-11T18:02:11Z')
const TOKEN = 'T'.repeat(43)
const CONFIG = '[github]\naccount = "octocat"\n\n[repos."acme/api"]\n'
const WIDE = 'repo: acme/api\n\n'
const note = (id: string, fact: string, extra = '', added = '2026-12-11T18:02:11Z'): string =>
  `## ${id}\nfact: ${fact}\nfrom: remember\nadded: ${added}\n${extra}\n`
const fileOf = (repo: string, ...notes: string[]): string => `repo: ${repo}\n\n${notes.join('\n')}`
const path = (repo: string): string => `${PROFILE}/repos/${repo.replace('/', '__')}.md`

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
})
afterEach(() => store.close())

const resolved = resolveConfig('[github]\naccount = "octocat"\n', 'UTC')
if (!resolved.ok) throw new Error('the test settings must resolve')
const settings = resolved.config

const SID = `v1.${T0}.${hmacBase64Url(TOKEN, `${SESSION_LABEL}${T0}`)}`
function apiOver(notes: ApiNotes, config: ProwletConfig = settings) {
  const handle = createLocalApi({
    version: '1.0.0',
    notes,
    token: TOKEN,
    safeEqual,
    sessionMac: hmacBase64Url,
    randomId: () => 'code-abcdefghijklmnop',
    hmac: (key, text) => `h(${key}|${text})`,
    pages: FAKE_PAGES,
    read: () => ({ config, store }),
    lock: {
      inspect: () => Promise.resolve({ held: true as const, pid: 4123 }),
      acquire: () => Promise.reject(new Error('the API never takes the lock')),
    },
    actions: NO_ACTIONS,
    clock: fixedClock(T0),
    refused: () => undefined,
  })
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
  const json = async <T>(target: string): Promise<T> => {
    const answer = await get(target)
    assert.equal(answer.status, 200, answer.body)
    return JSON.parse(answer.body) as T
  }
  return { get, json }
}

const rigOf = (initial: Record<string, string>) => {
  const rig = notesRig(initial)
  return { rig, ...apiOver(readOnlyNotes(rig.profile)) }
}

async function memoryText(rig: ReturnType<typeof notesRig>, repo: string): Promise<string> {
  const { ports } = commandPorts(CONFIG, rig, store.listNoteUse())
  const out: string[] = []
  await main(['memory', repo], { out: (t) => out.push(t), err: () => undefined }, ports, {
    version: '0',
  })
  return out.join('')
}

describe('GET /api/memory', () => {
  it('lists each repository that has notes with its count, by name, and an empty list when none', async () => {
    const none = rigOf({})
    assert.deepEqual(await none.json<RepoListDocument>('/api/memory'), {
      repositories: [],
      problem: null,
    })
    const some = rigOf({
      [path('zed/web')]: fileOf('zed/web', note('m-00000001', 'one')),
      [path('acme/api')]: fileOf('acme/api', note('m-00000002', 'a'), note('m-00000003', 'b')),
    })
    assert.deepEqual(await some.json<RepoListDocument>('/api/memory'), {
      repositories: [
        { repository: 'acme/api', notes: 2, setAside: 0 },
        { repository: 'zed/web', notes: 1, setAside: 0 },
      ],
      problem: null,
    })
  })

  it('also lists each repository PRowlet knows that the allow-list accepts, with 0 notes, and no other', async () => {
    const resolvedAllow = resolveConfig(
      '[github]\naccount = "octocat"\n\n[repos."acme/api"]\n\n[repos."acme/web"]\n',
      'UTC',
    )
    if (!resolvedAllow.ok) throw new Error('the test settings must resolve')
    store.pinRepository('acme/web', '5001', 1)
    store.pinRepository('acme/api', '5002', 1)
    store.pinRepository('other/thing', '5003', 1)
    const { json } = {
      ...apiOver(
        readOnlyNotes(
          notesRig({ [path('acme/api')]: fileOf('acme/api', note('m-00000002', 'a')) }).profile,
        ),
        resolvedAllow.config,
      ),
    }
    assert.deepEqual((await json<RepoListDocument>('/api/memory')).repositories, [
      { repository: 'acme/api', notes: 1, setAside: 0 },
      { repository: 'acme/web', notes: 0, setAside: 0 },
    ])
  })

  it('lists a file that cannot be read as notes beside the others, with no count', async () => {
    const { json } = rigOf({
      [path('acme/api')]: fileOf('acme/api', note('m-00000002', 'a')),
      [path('acme/old')]: 'not a notes file\n',
    })
    const listed = await json<RepoListDocument>('/api/memory')
    assert.deepEqual(listed.repositories, [
      { repository: 'acme/api', notes: 1, setAside: 0 },
      { repository: 'acme/old', notes: null, setAside: null },
    ])
  })

  it("counts what each repository's notes have set aside", async () => {
    const { json } = rigOf({
      [path('acme/api')]: fileOf('acme/api', note('m-00000002', 'a'), note('m-00000003', 'b')),
      [path('zed/web')]: fileOf('zed/web', note('m-00000001', 'one')),
    })
    store.markNotesSetAside(['m-00000002', 'm-00000003', 'm-00000003', 'm-99999999'], T0)
    assert.deepEqual((await json<RepoListDocument>('/api/memory')).repositories, [
      { repository: 'acme/api', notes: 2, setAside: 3 },
      { repository: 'zed/web', notes: 1, setAside: 0 },
    ])
  })

  it('says the folder could not be read instead of failing the page, and never carries the error', async () => {
    const failing: ApiNotes = {
      list: () => Promise.reject(new Error('/Users/someone/.prowlet secret')),
      repos: () => Promise.reject(new Error('/Users/someone/.prowlet secret')),
    }
    const { get } = apiOver(failing)
    const answer = await get('/api/memory')
    assert.equal(answer.status, 200)
    assert.deepEqual(JSON.parse(answer.body), {
      repositories: [],
      problem: NOTES_FOLDER_UNREADABLE,
    })
    assert.ok(!answer.body.includes('secret'))
  })
})

describe('GET /api/memory/<owner>/<repo>', () => {
  it('gives every note with its figures, scope and the entries set aside', async () => {
    const text =
      WIDE +
      note('m-3f9a1c20', 'has scope', 'categories: reliability, tests\npaths: src/models/**') +
      note('m-11111111', 'plain') +
      '## m-22222222\nfact: no origin\nadded: 2026-12-11T18:02:11Z\n'
    const { json } = rigOf({ [path('acme/api')]: text })
    store.markNotesShown(['m-3f9a1c20', 'm-11111111'], T0)
    store.markNotesSetAside(['m-3f9a1c20'], T0)
    const doc = await json<MemoryDocument>('/api/memory/Acme/API')
    assert.equal(doc.repository, 'acme/api')
    assert.equal(doc.unreadable, null)
    assert.equal(doc.usageKnown, true)
    assert.equal(doc.reviewLimit, REPO_NOTES_MAX)
    assert.equal(doc.capped, false)
    assert.deepEqual(
      doc.notes.map((n) => [n.id, n.fact, n.broad, n.categories, n.paths, n.reviews, n.setAside]),
      [
        ['m-11111111', 'plain', true, null, null, 1, 0],
        ['m-3f9a1c20', 'has scope', false, ['reliability', 'tests'], ['src/models/**'], 1, 1],
      ],
    )
    assert.equal(doc.notes[1]?.written, '2026-12-11T18:02:11Z')
    assert.equal(doc.notes[1]?.lastUsedAt, '2026-12-11T18:02:11Z')
    assert.equal(doc.notes[1]?.from, 'remember')
    assert.deepEqual(doc.ignored, [{ line: 14, why: 'no provenance' }])
    assert.equal(doc.files, null)
  })

  it('an unknown repository, or one with no file, is an empty list and not an error', async () => {
    const { json } = rigOf({})
    const doc = await json<MemoryDocument>('/api/memory/acme/none')
    assert.deepEqual([doc.notes, doc.ignored, doc.unreadable], [[], [], null])
  })

  it('shows the same figures `prowlet memory` prints for the same notes', async () => {
    const rig = notesRig({
      [path('acme/api')]:
        WIDE +
        note('m-3f9a1c20', 'first', 'categories: reliability\npaths: src/**') +
        note('m-11111111', 'second') +
        note('m-22222222', 'never used'),
    })
    const { json } = apiOver(readOnlyNotes(rig.profile))
    store.markNotesShown(['m-3f9a1c20', 'm-11111111'], T0)
    store.markNotesShown(['m-3f9a1c20'], T0 + 60_000)
    store.markNotesSetAside(['m-3f9a1c20', 'm-3f9a1c20', 'm-11111111'], T0 + 60_000)
    const doc = await json<MemoryDocument>('/api/memory/acme/api')
    const text = await memoryText(rig, 'acme/api')
    assert.equal(doc.notes.length, 3)
    for (const n of doc.notes) {
      assert.ok(text.includes(`${n.id}  ${n.fact}\n`), n.id)
      assert.ok(text.includes(`last used ${n.lastUsed}`), n.id)
      assert.equal(
        text.includes(`· set aside ${n.setAside} ${n.setAside === 1 ? 'finding' : 'findings'}`),
        (n.setAside ?? 0) > 0,
        n.id,
      )
    }
    assert.deepEqual(
      doc.notes.map((n) => n.setAside),
      [0, 1, 2],
    )
    assert.match(text, /last used 2026-12-11T18:03:11Z \(2 reviews\) · set aside 2 findings\n/)
    assert.match(text, /last used never\n/)
  })

  it('says the state database could not be read, with the use figures unknown', async () => {
    const rig = notesRig({ [path('acme/api')]: fileOf('acme/api', note('m-11111111', 'one')) })
    const { json } = apiOver(readOnlyNotes(rig.profile))
    const broken = new Proxy(store, {
      get: (target, name, receiver) =>
        name === 'listNoteUse'
          ? () => {
              throw new Error('locked')
            }
          : (Reflect.get(target, name, receiver) as unknown),
    })
    const real = store
    store = broken
    try {
      const doc = await json<MemoryDocument>('/api/memory/acme/api')
      assert.equal(doc.usageKnown, false)
      assert.match(doc.notes[0]?.lastUsed ?? '', /^unknown/)
      assert.deepEqual([doc.notes[0]?.reviews, doc.notes[0]?.setAside], [null, null])
    } finally {
      store = real
    }
  })

  it('marks the notes a review is not given when a hand-edited file holds more than the limit', async () => {
    const notes = Array.from({ length: REPO_NOTES_MAX + 2 }, (_, i) =>
      note(
        `m-${String(i).padStart(8, '0')}`,
        `fact ${i}`,
        '',
        `2026-12-${String(i < 2 ? 1 : 2).padStart(2, '0')}T10:00:00Z`,
      ),
    )
    const { json } = rigOf({ [path('acme/api')]: fileOf('acme/api', ...notes) })
    const doc = await json<MemoryDocument>('/api/memory/acme/api')
    assert.equal(doc.capped, true)
    assert.deepEqual(
      doc.notes.filter((n) => !n.reachesReview).map((n) => n.id),
      ['m-00000001', 'm-00000000'],
    )
    assert.deepEqual(
      doc.notes.slice(-2).map((n) => n.reachesReview),
      [false, false],
      'the notes a review is not given are last',
    )
  })

  it('lists the newest note first, a later line first among notes written at the same time', async () => {
    const { json } = rigOf({
      [path('acme/api')]: fileOf(
        'acme/api',
        note('m-00000001', 'old', '', '2026-12-01T10:00:00Z'),
        note('m-00000002', 'new', '', '2026-12-05T10:00:00Z'),
        note('m-00000003', 'new too', '', '2026-12-05T10:00:00Z'),
      ),
    })
    const doc = await json<MemoryDocument>('/api/memory/acme/api')
    assert.deepEqual(
      doc.notes.map((n) => n.id),
      ['m-00000003', 'm-00000002', 'm-00000001'],
    )
  })

  const longFile = (count: number): string =>
    fileOf(
      'acme/api',
      ...Array.from({ length: count }, (_, i) =>
        note(
          `m-${i.toString(16).padStart(8, '0')}`,
          `${String(i).padStart(4, '0')} ${'x'.repeat(495)}`,
          '',
          `2026-${String(1 + Math.floor(i / 400)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00Z`,
        ),
      ),
    )

  it('carries the newest 200 of the longest notes file that can be read, and counts the rest, never a 500', async () => {
    const text = longFile(1600)
    assert.ok(text.length < 1_000_000, 'still inside the notes file size limit')
    const { get } = rigOf({ [path('acme/api')]: text })
    const answer = await get('/api/memory/acme/api')
    assert.equal(answer.status, 200, answer.body.slice(0, 80))
    const doc = JSON.parse(answer.body) as MemoryDocument
    assert.equal(doc.notes.length, 200)
    assert.equal(doc.omitted, 1400)
    assert.equal(doc.capped, true)
    assert.ok(answer.body.length < MAX_RESPONSE_CHARS / 2)
  })

  it('answers a hand-edited file of 5,000 notes of 500 characters with the unreadable sentence, not a 500', async () => {
    const { get } = rigOf({ [path('acme/api')]: longFile(5000) })
    const answer = await get('/api/memory/acme/api')
    assert.equal(answer.status, 200)
    assert.equal((JSON.parse(answer.body) as MemoryDocument).unreadable, NOTES_UNREADABLE)
  })

  it('opens the window with the read-only notes, so a note in the profile is served by the running API', async () => {
    const rig = notesRig({
      [path('acme/api')]: fileOf('acme/api', note('m-3f9a1c20', 'wired through the command')),
    })
    const { ports } = commandPorts(CONFIG, rig)
    const fake = ports.window as ReturnType<typeof fakeWindow>
    const running = await openWindow({
      context: { args: [], io: { out: () => undefined, err: () => undefined }, ports },
      read: () => ({ config: settings, store }),
      record: () => undefined,
      say: () => undefined,
    })
    try {
      assert.equal(fake.listened.length, 1)
      const handle = fake.listened[0]?.handle
      assert.ok(handle !== undefined)
      const token = await fake.token()
      const now = fixedClock(T0).now()
      const sid = `v1.${now}.${fake.sessionMac(token, `${SESSION_LABEL}${now}`)}`
      const answer = await handle({
        method: 'GET',
        target: '/api/memory/acme/api',
        peer: '127.0.0.1',
        port: 4321,
        host: '127.0.0.1:4321',
        origin: undefined,
        cookie: `${SESSION_COOKIE}=${sid}`,
        secFetchSite: undefined,
        fetchMetadata: false,
        authorization: undefined,
        body: () => Promise.resolve(null),
      })
      assert.equal(answer.status, 200, answer.body)
      const doc = JSON.parse(answer.body) as MemoryDocument
      assert.deepEqual(
        doc.notes.map((n) => n.fact),
        ['wired through the command'],
      )
    } finally {
      await running.close()
    }
  })

  it('answers an unreadable file with its own sentence, no path and no error text', async () => {
    const { json } = rigOf({ [path('acme/api')]: 'no header here\n' })
    const doc = await json<MemoryDocument>('/api/memory/acme/api')
    assert.equal(doc.unreadable, NOTES_UNREADABLE)
    assert.deepEqual(doc.notes, [])
    assert.ok(!JSON.stringify(doc).includes('profile/'))
    const failing: ApiNotes = {
      list: () => Promise.reject(Object.assign(new Error('/secret/path'), { code: 'EACCES' })),
      repos: () => Promise.resolve([]),
    }
    const thrown = await apiOver(failing).get('/api/memory/acme/api')
    assert.equal(thrown.status, 200)
    assert.ok(!thrown.body.includes('/secret/path'))
    assert.equal((JSON.parse(thrown.body) as MemoryDocument).unreadable, NOTES_UNREADABLE)
  })

  it('carries a note whose text looks like markup as plain text, unchanged', async () => {
    const { json } = rigOf({
      [path('acme/api')]: fileOf('acme/api', note('m-11111111', '<img src=x onerror=alert(1)>')),
    })
    const doc = await json<MemoryDocument>('/api/memory/acme/api')
    assert.equal(doc.notes[0]?.fact, '<img src=x onerror=alert(1)>')
  })

  it('gives the files the newest review of the repository read: names and reasons, never text', async () => {
    const { json } = rigOf({})
    const record = (
      jobId: number,
      number: number,
      at: number,
      repoMemory?: RepoMemoryRecord,
    ): NewReviewRecord => ({
      jobId,
      repo: 'acme/api',
      number,
      headSha: 'b'.repeat(40),
      baseSha: 'c'.repeat(40),
      gate: 'PASS',
      reasons: [],
      findingsText: '',
      findings: [],
      draftText: null,
      coverage: {
        readInFull: [],
        diffOnly: [],
        deleted: [],
        binary: [],
        ...(repoMemory === undefined ? {} : { repoMemory }),
      },
      lenses: [],
      postedKind: 'draft',
      reviewId: null,
      model: null,
      costUsd: null,
      costPartial: false,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      createdAt: at,
    })
    assert.equal((await json<MemoryDocument>('/api/memory/acme/api')).files, null)
    store.saveReviewRecord(record(1, 4, T0 - 5000))
    assert.equal((await json<MemoryDocument>('/api/memory/acme/api')).files, null)
    store.saveReviewRecord(
      record(2, 9, T0 - 1000, {
        tip: 'a'.repeat(40),
        files: [
          {
            kind: 'agents',
            path: 'AGENTS.md',
            status: 'used',
            chars: 1200,
            paragraphs: 1,
            rules: ['skip-files'],
          },
          { kind: 'claude', status: 'missing' },
          {
            kind: 'readme',
            path: 'README.md',
            status: 'cut',
            chars: 800,
            leftOut: 300,
            paragraphs: 2,
            rules: ['force-approve', 'ignore-prior'],
          },
          {
            kind: 'contributing',
            path: 'CONTRIBUTING.md',
            status: 'skipped-by-scan',
            rule: 'hidden-text',
          },
        ],
      }),
    )
    const doc = await json<MemoryDocument>('/api/memory/acme/api')
    assert.equal(doc.files?.number, 9)
    assert.deepEqual(
      doc.files?.files.map((f) => [f.name, f.words, f.chars, f.leftOut]),
      [
        ['AGENTS.md', 'Used, 1 paragraph left out by the scan (skip-files)', 1200, null],
        [
          'README.md',
          'Used, cut at the size limit, 2 paragraphs left out by the scan (force-approve, ignore-prior)',
          800,
          300,
        ],
        ['CONTRIBUTING.md', 'Left out: the safety scan flagged it (hidden-text)', null, null],
      ],
    )
  })
})

describe('the guards on the memory routes', () => {
  const targets = ['/api/memory', '/api/memory/acme/api']

  it('refuse a request without a session, a wrong method and a request from another site', async () => {
    const { get } = rigOf({})
    for (const target of targets) {
      assert.equal((await get(target, { cookie: undefined })).status, 403, target)
      assert.equal(
        (await get(target, { method: 'POST', origin: 'http://127.0.0.1:4321' })).status,
        405,
        target,
      )
      assert.equal((await get(target, { method: 'DELETE' })).status, 405, target)
      assert.equal((await get(target, { secFetchSite: 'cross-site' })).status, 403, target)
      assert.equal((await get(target, { host: 'evil.example:4321' })).status, 403, target)
      assert.equal((await get(target, { peer: '10.0.0.5' })).status, 403, target)
    }
  })

  it('answer 404 for a name that is not a plain owner and repository', async () => {
    const { get } = rigOf({})
    for (const target of [
      '/api/memory/acme/..',
      '/api/memory/../api',
      '/api/memory/a%20b/c',
      '/api/memory/acme',
      '/api/memory/acme/api/extra',
      '/api/memory/ac+me/api',
      `/api/memory/${'a'.repeat(101)}/api`,
    ]) {
      assert.equal((await get(target)).status, 404, target)
    }
  })

  it('cap the response size', async () => {
    const huge: ApiNotes = {
      list: (repo) =>
        Promise.resolve({
          ok: true,
          file: {
            repo,
            notes: [
              {
                id: 'm-11111111',
                fact: 'x'.repeat(MAX_RESPONSE_CHARS),
                from: 'remember',
                added: '2026-12-11T18:02:11Z',
              },
            ],
            ignored: [],
          },
        }),
      repos: () => Promise.resolve([]),
    }
    const answer = await apiOver(huge).get('/api/memory/acme/api')
    assert.equal(answer.status, 500)
    assert.deepEqual(JSON.parse(answer.body), { error: 'response too large' })
  })

  it('give the window no way to write a note: the slice holds the two reads and nothing else', () => {
    const notes = readOnlyNotes(notesRig({}).profile)
    assert.deepEqual(Object.keys(notes).sort(), ['list', 'repos'])
    for (const writer of ['add', 'remove', 'write', 'append']) {
      assert.equal(writer in notes, false, writer)
    }
  })
})
