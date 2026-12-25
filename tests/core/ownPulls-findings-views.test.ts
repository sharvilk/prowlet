// A review of the owner's own pull request, in every view: nothing speaks of approving it, and one that was not posted
// and raised no notice is still found.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { main } from '../../src/core/cli.js'
import { findingsViewOf } from '../../src/core/findingDismissals.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import { pullStory } from '../../src/core/pullStory.js'
import {
  pullDocument,
  pullView,
  readInbox,
  inboxDocument,
  OWN_REVIEWS_MAX,
} from '../../src/core/views.js'
import { dashboardData } from '../../src/core/tui-data.js'
import { render } from '../../src/core/tui-render.js'
import { initialState, reduce } from '../../src/core/tui-state.js'
import type { Snapshot } from '../../src/core/tui-state.js'
import type { FindingsView } from '../../src/core/findingDismissals.js'
import type { StoredNotification } from '../../src/core/notifications.js'
import type { PullView } from '../../src/core/views.js'
import type { Ports } from '../../src/core/ports.js'
import type {
  KeptFinding,
  NewJob,
  NewReviewRecord,
  WatchStore,
} from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts, fixedClock } from '../fakes.js'
import { OWNER, sha } from '../fixtures/github.js'

const T0 = Date.parse('2026-12-09T10:05:00Z')
const HEAD = sha(1)
const FORBIDDEN = /approv|\bholds?\b|\bholding\b|request\w* (for )?changes|left to the reviewer/i
const WINDOW = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
// the window's files are plain JavaScript with no types
/* eslint-disable @typescript-eslint/no-explicit-any */
const load = (name: string): Promise<any> => import(pathToFileURL(join(WINDOW, name)).href)

let store: WatchStore
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  store.patchState({ login: OWNER, teamIds: [] })
})
afterEach(() => store.close())

const config = (mode: string): string =>
  `[github]\naccount = "${OWNER}"\n[watch]\nallow = "all"\nown_pull_requests = "${mode}"\n[repos."acme/api"]\napprove = true\npublish = "post"\naccept_stale_approval = true\n`

function ports(mode: string): Ports {
  const base = fakePorts({ clock: fixedClock(T0) })
  return {
    ...base,
    app: {
      ...base.app,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: config(mode) }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      lock: { ...base.app.lock, inspect: () => Promise.resolve({ held: false as const }) },
    },
  }
}

async function run(mode: string, ...argv: string[]): Promise<string> {
  const out: string[] = []
  await main(argv, { out: (t) => out.push(t), err: (t) => out.push(t) }, ports(mode), {
    version: '0',
  })
  return out.join('')
}

const kept = (id: string, over: Partial<KeptFinding>): KeptFinding => ({
  id,
  severity: 'major',
  category: 'correctness',
  file: `src/${id}.ts`,
  line: 11,
  endLine: null,
  text: `Title of ${id}\nBody.`,
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

/** Every kind of finding a record can carry into a view. */
const KINDS: Record<string, KeptFinding[]> = {
  blocker: [kept('a', { severity: 'blocker' })],
  major: [kept('a', {})],
  minor: [kept('a', { severity: 'minor' })],
  nit: [kept('a', { severity: 'nit' })],
  security: [kept('a', { category: 'security', lens: 'security' })],
  question: [kept('a', { severity: 'minor', verdict: 'question' })],
  follows: [
    kept('a', { severity: 'minor', mustFix: { must: false, why: '' } } as Partial<KeptFinding>),
  ],
  noted: [kept('a', { noteAside: 'N1' })],
  twins: [kept('a', {}), kept('b', {})],
  none: [],
}

/** An own review that sent nothing: the job, its record, and the outcome row without a review id. */
function review(number: number, findings: KeptFinding[], author = OWNER, at = T0 - 60_000): void {
  const job: NewJob = {
    repo: 'acme/api',
    number,
    headSha: HEAD,
    baseSha: sha(0xb1),
    baseRef: 'main',
    title: `change ${number}`,
    author,
    via: 'user',
    state: 'queued',
    source: 'search',
  }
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
    job,
  )
  const claimed = store.claimNext(at)
  assert.ok(claimed)
  const record: NewReviewRecord = {
    jobId: claimed.id,
    repo: 'acme/api',
    number,
    headSha: HEAD,
    baseSha: sha(0xb1),
    gate: 'REVISE',
    reasons: ['surviving_finding'],
    findingsText: '',
    findings,
    draftText: null,
    coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
    lenses: [],
    postedKind: 'nothing',
    reviewId: null,
    model: null,
    costUsd: null,
    costPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: at,
  }
  store.saveReviewRecord(record)
  store.finish(claimed.id, 'done', at, findings.length, false, undefined, {
    kind: 'needs_you',
    reviewId: null,
    postedHead: HEAD,
    repositoryId: '1',
  })
}

/** What a reader of the page is shown or told: the text, the titles and the labels, not class names. */
function textOf(node: unknown): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node === null || typeof node !== 'object') return ''
  const { attrs, children } = node as { attrs?: Record<string, unknown>; children?: unknown }
  return [attrs?.['title'], attrs?.['aria-label'], textOf(children)]
    .filter((x) => typeof x === 'string')
    .join(' ')
}

const notice = (number: number): StoredNotification =>
  ({
    id: 1,
    jobId: 1,
    kind: 'needs_you',
    repo: 'acme/api',
    number,
    headSha: HEAD,
    title: `change ${number}`,
    summary: 'Fix before merging: 1 finding.',
    counts: null,
    reviewId: null,
    condition: null,
    episode: null,
    dry: false,
    createdAt: T0,
    notifiedAt: T0,
    lastTouchedAt: null,
    handledAt: null,
  }) as unknown as StoredNotification

async function everyView(mode: string, number: number): Promise<string> {
  const said: string[] = [await run(mode, 'findings', `acme/api#${number}`)]
  const record = store.getLatestReviewRecord('acme/api', number)
  const view = findingsViewOf(
    record,
    { approve: true, mode: 'balanced' } as never,
    [],
    true,
    [],
    true,
  )
  assert.ok(view)
  const pull = pullView({
    repo: 'acme/api',
    number,
    // the needs-you notice of a private review, which the page shows as its stop card
    notifications: [notice(number)],
    jobs: store.listJobs(),
    outcomes: store.listOutcomes('acme/api', number),
    events: [],
    state: store.getState(),
    now: T0,
    findings: view,
  })
  const doc: Record<string, unknown> = { ...pullDocument(pull) }
  const pullJs = await load('pull.js')
  const render = await load('render.js')
  const stored = record as NonNullable<typeof record>
  const detail = pullDetail({
    record: stored,
    usage: [],
    holding: view.holding.map((f) => ({ id: f.id, key: f.key, storedIds: f.storedIds })),
  })
  doc['detail'] = detail
  doc['story'] = pullStory(pull, detail)
  const page = pullJs.pullView(doc, T0)
  for (const tab of ['review', 'files']) said.push(textOf(pullJs.pullView(doc, T0, tab)))
  said.push(textOf(page))
  assert.match(textOf(page), /Fix before merging: 1 finding/)
  // a page whose cards do not carry the findings draws each one apart, under its own heading
  said.push(textOf(pullJs.pullView({ ...doc, detail: null }, T0)))
  for (const f of view.holding) {
    const action = { repo: 'acme/api', number, id: f.id, head: HEAD, ref: f.ref }
    for (const kind of ['dismiss-finding', 'undismiss-finding'])
      said.push(render.confirmView({ ...action, kind }, doc, T0).text)
    said.push(
      await run(
        mode,
        'dismiss-finding',
        `acme/api#${number}`,
        f.id,
        '--reason',
        'no',
        '--include-same-title',
      ),
    )
    said.push(await run(mode, 'findings', `acme/api#${number}`))
    said.push(await run(mode, 'undismiss-finding', `acme/api#${number}`, f.id))
  }
  said.push(render.confirmView({ kind: 'review-again', repo: 'acme/api', number }, doc, T0).text)
  said.push(...store.listPullEvents('acme/api', number, 100).map((e) => e.detail))
  said.push(...(await terminal(mode, number, pull, view)))
  return said.join('\n')
}

/** The terminal UI: the list, the detail screen with its findings, and both questions about them. */
async function terminal(mode: string, number: number, pull: PullView, view: FindingsView) {
  void mode
  const inbox = readInbox(store, { held: false }, 'UTC', T0)
  const snapshot: Snapshot = {
    inbox,
    activity: [],
    activityTruncated: false,
    pulls: { [`acme/api#${number}`]: { ...pull, findings: view } },
    pullsTruncated: {},
    drafts: {},
    dashboard: dashboardData({
      jobs: store.listJobs(),
      login: OWNER,
      notifications: [],
      rowLimit: 500,
      dailyCap: null,
      zone: 'UTC',
      now: T0,
    }),
  }
  const at = { columns: 200, rows: 200, color: 'none' as const }
  let state = initialState(snapshot)
  const screens = [render(state, at).join('\n')]
  for (const key of ['enter', 'R']) {
    state = reduce(state, key).state
    screens.push(render(state, at).join('\n'))
  }
  assert.match(screens[1] ?? '', /what PRowlet read/)
  return screens
}

describe('a view of your own pull request never speaks of approving', () => {
  for (const mode of ['post', 'private']) {
    for (const [name, findings] of Object.entries(KINDS)) {
      it(`${mode}: ${name}`, async () => {
        review(7, findings)
        const said = await everyView(mode, 7)
        const hit = FORBIDDEN.exec(said)
        assert.equal(
          hit,
          null,
          hit === null ? '' : said.slice(Math.max(0, hit.index - 200), hit.index + 80),
        )
      })
    }
  }

  it('still speaks of it for a colleague', async () => {
    review(7, KINDS['major'] as KeptFinding[], 'sam-author')
    assert.match(await run('private', 'findings', 'acme/api#7'), /holds? the approval/)
  })
})

describe('a review of your own that raised no notice is found', () => {
  it('in the inbox document, the inbox, `findings` and the palette, counting for nothing', async () => {
    review(7, [])
    const view = readInbox(store, { held: false }, 'UTC', T0)
    assert.equal(view.counts.needsYou, 0)
    const doc = inboxDocument(view)
    assert.deepEqual(
      (doc.own ?? []).map((i) => [i.number, i.headline, i.why]),
      [[7, 'Reviewed, not posted', 'No findings']],
    )
    assert.match(
      await run('private', 'inbox'),
      /reviewed and not posted\n\s+acme\/api#7 {2}no findings/,
    )
    assert.match(await run('private', 'findings'), /acme\/api#7 {2}no findings/)
    const screens = await load('screens.js')
    assert.deepEqual(
      screens.palettePulls(doc, []).map((p: { number: number }) => p.number),
      [7],
    )
    const home = await load('home.js')
    const ui = home.chooseList(home.newHomeUi(), 'own')
    assert.match(
      textOf(home.homeView(doc, T0, ui)),
      /Your own[\s\S]*change 7[\s\S]*Reviewed, not posted · No findings/,
    )
  })

  it('lists only the newest of each, at most OWN_REVIEWS_MAX', () => {
    for (let n = 1; n <= OWN_REVIEWS_MAX + 3; n++) review(n, [], OWNER, T0 - (100 - n) * 1000)
    review(99, [], 'sam-author')
    const view = readInbox(store, { held: false }, 'UTC', T0)
    assert.equal(view.own?.length, OWN_REVIEWS_MAX)
    assert.equal(view.ownTruncated, true)
    assert.equal(view.own?.[0]?.number, OWN_REVIEWS_MAX + 3)
  })

  it('drops one whose newer review was posted', () => {
    review(7, [])
    const at = T0 - 1000
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 7,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: at,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'acme/api',
        number: 7,
        headSha: sha(2),
        baseSha: sha(0xb1),
        baseRef: 'main',
        title: 'change 7',
        author: OWNER,
        via: 'user',
        state: 'queued',
        source: 'search',
      },
    )
    const claimed = store.claimNext(at)
    assert.ok(claimed)
    store.finish(claimed.id, 'done', at, 0, false, undefined, {
      kind: 'posted',
      reviewId: 12,
      postedHead: sha(2),
      repositoryId: '1',
    })
    assert.equal(readInbox(store, { held: false }, 'UTC', T0).own, undefined)
  })

  it('changes nothing where there is none', async () => {
    review(7, [], 'sam-author')
    const view = readInbox(store, { held: false }, 'UTC', T0)
    assert.equal('own' in inboxDocument(view), false)
    assert.match(await run('private', 'findings'), /usage|prowlet findings </i)
    const home = await load('home.js')
    assert.doesNotMatch(JSON.stringify(home.homeView(inboxDocument(view), T0)), /Your own/)
  })
})
