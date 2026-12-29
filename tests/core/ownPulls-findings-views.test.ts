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
import { NO_FIGURES } from '../../src/core/rowFigures.js'

const T0 = Date.parse('2026-12-09T10:05:00Z')
const HEAD = sha(1)
const FORBIDDEN =
  /approv|\bholds?\b|\bholding\b|request\w* (for )?changes|left to the reviewer|for you to review|review it yourself|your own review|the author|needs your/i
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

let approvalMode = 'balanced'
const config = (mode: string): string =>
  `[github]\naccount = "${OWNER}"\n[watch]\nallow = "all"\nown_pull_requests = "${mode}"\n[repos."acme/api"]\napprove = true\npublish = "post"\naccept_stale_approval = true\napproval_mode = "${approvalMode}"\n`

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
    own: mode === 'post' ? 'post' : 'private',
  })
  const quietInput = {
    repo: 'acme/api',
    number,
    notifications: [],
    jobs: store.listJobs(),
    outcomes: store.listOutcomes('acme/api', number),
    events: [],
    state: store.getState(),
    now: T0,
  }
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
  // and as the page stands before any notice: only what PRowlet last did, and what comes next
  const quiet = pullView({
    ...quietInput,
    findings: view,
    own: mode === 'post' ? 'post' : 'private',
  })
  const quietDoc = {
    ...pullDocument(quiet),
    detail,
    story: pullStory(quiet, detail),
  }
  said.push(textOf(pullJs.pullView(quietDoc, T0)))
  assert.match(textOf(pullJs.pullView(quietDoc, T0)), /and posted nothing/)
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
      /Your own[\s\S]*change 7[\s\S]*Not posted · no findings/,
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

describe('the page of your own, not posted', () => {
  async function page(summary: string, findings = KINDS['major'] as KeptFinding[]) {
    review(7, findings)
    const input = {
      repo: 'acme/api',
      number: 7,
      notifications: [{ ...notice(7), summary }],
      jobs: store.listJobs(),
      outcomes: store.listOutcomes('acme/api', 7),
      events: [],
      state: store.getState(),
      now: T0,
      own: 'private' as const,
    }
    const pull = pullView(input)
    const record = store.getLatestReviewRecord('acme/api', 7)
    assert.ok(record)
    const detail = pullDetail({ record, usage: [], holding: [] })
    const doc = { ...pullDocument(pull), detail, story: pullStory(pull, detail) }
    const pullJs = await load('pull.js')
    return { pull, detail, doc, said: textOf(pullJs.pullView(doc, T0)) }
  }

  it('asks to fix or dismiss, and offers the findings to copy', async () => {
    const { said, doc } = await page('Fix before merging: 1 finding.')
    assert.match(said, /Why it needs you/)
    assert.match(said, /Because\s+Fix before merging: 1 finding\./)
    assert.match(said, /What to do\s+Fix the findings below, or dismiss the ones that are not/)
    assert.match(said, /Copy findings(?! for)/)
    assert.doesNotMatch(said, /Stopped by|GitHub and review it/)
    assert.equal(doc.story.review?.line, 'Posted nothing')
    assert.match(said, /Reviewed, not posted/)
  })

  it('asks for a look where there is a warning and nothing to fix', async () => {
    const { said } = await page('The safety scan found a match in this pull request.', [])
    assert.match(said, /What to do\s+Check it before you merge\./)
  })

  it('has no "Why it needs you" where nothing was to do, and says who pushes next', async () => {
    const { said } = await page('PRowlet posted nothing on your own pull request.', [])
    assert.doesNotMatch(said, /Why it needs you/)
    assert.match(said, /PRowlet reviewed commit \w{7} and posted nothing\./)
    assert.match(said, /unless you push a new commit or you ask for a review/)
  })

  it('does not repeat the posted notice beside the review’s own line', async () => {
    const posted = {
      ...notice(7),
      kind: 'posted' as const,
      summary: 'PRowlet posted its review of your own pull request. Fix before merging: 1 finding.',
    }
    review(7, KINDS['major'] as KeptFinding[])
    const record = store.getLatestReviewRecord('acme/api', 7)
    assert.ok(record)
    const pull = pullView({
      repo: 'acme/api',
      number: 7,
      notifications: [posted],
      jobs: store.listJobs(),
      outcomes: store.listOutcomes('acme/api', 7),
      events: [],
      state: store.getState(),
      now: T0,
      own: 'post',
    })
    assert.equal(pullStory(pull, pullDetail({ record, usage: [], holding: [] })).held, null)
  })

  it('says "reviewed, not posted" in the terminal, and asks by the setting', async () => {
    const { pull } = await page('Fix before merging: 1 finding.')
    const inbox = readInbox(
      store,
      { held: false },
      'UTC',
      T0,
      null,
      undefined,
      [],
      undefined,
      null,
      undefined,
      () => true,
    )
    assert.equal(inboxDocument(inbox).own?.[0]?.own, 'post')
    const record = store.getLatestReviewRecord('acme/api', 7)
    const findings = findingsViewOf(
      record,
      { approve: true, mode: 'balanced' } as never,
      [],
      true,
      [],
      true,
    )
    const snapshot: Snapshot = {
      inbox,
      activity: [],
      activityTruncated: false,
      pulls: { 'acme/api#7': { ...pull, findings } },
      pullsTruncated: {},
      drafts: {},
      dashboard: dashboardData({
        jobs: [],
        login: OWNER,
        notifications: [],
        rowLimit: 500,
        dailyCap: null,
        zone: 'UTC',
        now: T0,
      }),
    }
    const at = { columns: 200, rows: 200, color: 'none' as const }
    let state = reduce(initialState(snapshot), 'enter').state
    const screen = render(state, at).join('\n')
    assert.match(screen, /reviewed, not posted/)
    assert.doesNotMatch(screen, /no draft written/)
    state = reduce(state, 'R').state
    assert.match(
      render(state, at).join('\n'),
      /review of the latest commit and posts it as a Comment\. \(y\/n\)/,
    )
    state = reduce(reduce(state, 'n').state, 'x').state
    for (const key of 'no') state = reduce(state, key).state
    const asked = render(reduce(state, 'enter').state, at).join('\n')
    assert.match(asked, /on this Mac only\? \(y\/n\)/)
    assert.doesNotMatch(asked, /A review of it is queued/)
  })

  for (const mode of ['post', 'private']) {
    it(`dismissing and undoing under "${mode}" queue no review`, async () => {
      review(7, KINDS['major'] as KeptFinding[])
      const before = store.listJobs().map((j) => [j.id, j.state])
      const dismissed = await run(mode, 'dismiss-finding', 'acme/api#7', 'F1', '--reason', 'no')
      assert.match(
        dismissed,
        /on this Mac only\. The next review leaves it out\. Nothing changes on GitHub\.\n$/,
      )
      const undone = await run(mode, 'undismiss-finding', 'acme/api#7', 'F1')
      assert.match(undone, /\. The next review can list it again\. Nothing changes on GitHub\.\n$/)
      assert.deepEqual(
        store.listJobs().map((j) => [j.id, j.state]),
        before,
      )
    })
  }

  const waiting = (): (number | null)[] =>
    readInbox(store, { held: false }, 'UTC', T0).needsYou.map((i) => i.number)

  /** The notice of the review as the service wrote and sent it. */
  function told(summary: string, of = 7): void {
    const jobId = store.getLatestReviewRecord('acme/api', of)?.jobId
    assert.ok(jobId !== undefined)
    const id = store.raiseNotification({
      ...notice(7),
      jobId,
      summary,
    })
    assert.ok(id !== null)
    store.markSent(id, T0)
  }

  it('stops waiting once every finding to fix is dismissed, and waits again after an undo', async () => {
    review(7, [kept('a', {}), kept('b', {})])
    told('Fix before merging: 2 findings.')
    await run('private', 'dismiss-finding', 'acme/api#7', 'F1', '--reason', 'no')
    assert.deepEqual(waiting(), [7])
    await run('private', 'dismiss-finding', 'acme/api#7', 'F2', '--reason', 'no')
    assert.deepEqual(waiting(), [])
    assert.equal(readInbox(store, { held: false }, 'UTC', T0).home.endedToday.yourCall, 0)
    assert.deepEqual(store.listWaiting(T0 + 1), [])
    await run('private', 'undismiss-finding', 'acme/api#7', 'F2')
    assert.deepEqual(waiting(), [7])
    assert.equal(readInbox(store, { held: false }, 'UTC', T0).home.endedToday.yourCall, 1)
  })

  it('counts a minor nobody answered for as the notice does, also under lenient', async () => {
    approvalMode = 'lenient'
    try {
      review(7, [kept('a', {}), kept('b', { severity: 'minor', mustFix: null })])
      told('Fix before merging: 2 findings.')
      await run('private', 'dismiss-finding', 'acme/api#7', 'F1', '--reason', 'no')
      assert.deepEqual(waiting(), [7])
      await run('private', 'dismiss-finding', 'acme/api#7', 'F2', '--reason', 'no')
      assert.deepEqual(waiting(), [])
    } finally {
      approvalMode = 'balanced'
    }
  })

  it('leaves the notice of another review alone', async () => {
    review(8, [kept('a', {})])
    review(7, [kept('b', {})])
    told('Fix before merging: 1 finding.', 8)
    await run('private', 'dismiss-finding', 'acme/api#7', 'F1', '--reason', 'no')
    const said = store.listPullNotifications('acme/api', 7, 10).map((n) => n.summary)
    assert.deepEqual(said, ['Fix before merging: 1 finding.'])
  })

  it('goes on waiting where the notice carries a warning too', async () => {
    review(7, KINDS['major'] as KeptFinding[])
    told('Fix before merging: 1 finding. The safety scan found a match in this pull request.')
    await run('private', 'dismiss-finding', 'acme/api#7', 'F1', '--reason', 'no')
    assert.deepEqual(waiting(), [7])
  })
})

type Node = { attrs?: Record<string, unknown>; children?: unknown }

/** The first node, at or under `node`, that `is` picks. */
function nodeOf(node: unknown, is: (n: Node) => boolean): Node | undefined {
  if (Array.isArray(node)) {
    return node.map((child) => nodeOf(child, is)).find((found) => found !== undefined)
  }
  if (node === null || typeof node !== 'object') return undefined
  return is(node as Node) ? (node as Node) : nodeOf((node as Node).children, is)
}

describe('"Next in line" in the window', () => {
  it('puts the title first and the wait after it', async () => {
    const home = await load('home.js')
    const inbox = readInbox(store, { held: false }, 'UTC', T0)
    const doc = inboxDocument(inbox)
    doc.home.next = [
      {
        repo: 'acme/api',
        number: 9,
        title: 'Add a button',
        at: '',
        url: null,
        own: true,
        ...NO_FIGURES,
      },
    ]
    const row = nodeOf(home.homeView(doc, T0), (n) => n.attrs?.['title'] === 'Add a button')
    assert.equal(textOf(row?.children), 'Add a button')
    assert.match(textOf(home.homeView(doc, T0)), /Add a button\s+your own, after your colleagues/)
  })
})
