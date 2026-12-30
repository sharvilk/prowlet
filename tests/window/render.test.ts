// The window's page functions, run from node: text from outside is only ever text, links are only the ones the page
// builds, words stand for glyphs, and the page's own source holds no way to write markup.

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { FONT_FILES } from '../../src/core/localApi.js'
import { pageCss } from './pageCss.js'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Fake = { name: string; attrs: Record<string, string>; kids: (Fake | string)[] }
type Doc = {
  createElement(tag: string): FakeElement
  // a drawing is made in the namespace of the page's own first one
  createElementNS(namespace: string, tag: string): FakeElement
  querySelector(selector: string): { namespaceURI: string }
  createTextNode(text: string): string
  createElementNS(namespace: string, tag: string): FakeElement
  querySelector(selector: string): { namespaceURI: string }
}
type FakeElement = Fake & {
  style: { setProperty(name: string, value: string): void }
  setAttribute(name: string, value: string): void
  appendChild(child: Fake | string): void
}
type Render = {
  h(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): Node
  toDom(doc: Doc, node: Node | string): Fake | string
  githubUrl(repo: unknown, number: unknown): string | null
  pullHref(repo: unknown, number: unknown): string | null
  durationWords(ms: number): string
  agoWords(iso: unknown, now: number): string
  absoluteTime(iso: unknown, options?: { zone?: string; withZoneName?: boolean }): string
  limitEnd(iso: unknown, options?: { zone?: string }): string
  findingWords(counts: unknown): string | null
  homeView(inbox: unknown, now: number, ui?: unknown): Node[]
  kindTag(kind: string, counts: unknown, why?: string | null, headline?: string): Node
  shownKind(kind: string, why?: string | null): string
  reviewWords(review: unknown): string | null
  OLDER_NOT_SHOWN: string
  ALERT_BUTTON_KEY: string
  pullView(doc: unknown, now: number, tab?: string): Node[]
  activityView(doc: unknown, now: number): Node[]
  usageView(doc: unknown, now: number): Node[]
  settingsView(doc: unknown): Node[]
  liveSummary(inbox: unknown): string
  safeHref(text: string): boolean
  codeFromHash(hash: string): string | null
  hashAction(hash: string): { kind: 'show' } | { kind: 'signIn'; code: string }
  attemptKeys(attempts: unknown[]): string[]
  parseRoute(hash: string): { name: string; title: string; api: string; [key: string]: unknown }
  signatureOf(data: unknown, now: number): string
  clockWords(ms: number, zone?: string): string
  newRefreshState(): State
  bannerText(state: State, zone?: string): string | null
  refreshSucceeded(
    state: State,
    route: { name: string; title: string },
    data: unknown,
    now: number,
    options?: { manual?: boolean; zone?: string },
  ): { state: State; say: string[] }
  refreshFailed(
    state: State,
    now: number,
    options?: { manual?: boolean; answered?: boolean },
  ): { state: State; say: string[] }
  NeedsOpen: new () => Error
  Unreachable: new () => Error
  fetchJson(
    fetchFn: (
      path: string,
      init: unknown,
    ) => Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>,
    path: string,
  ): Promise<unknown>
  answeredBadly(error: unknown): boolean
  newRequestCounter(): { next(): number; isCurrent(id: number): boolean }
  unkeyedFocusables(nodes: Node[]): Node[]
  ACTION_KINDS: string[]
  ACTION_PENDING: string
  NOTICE_FADE_MS: number
  noticeLifetime(outcome: { ok?: boolean; pending?: boolean }): number | null
  answerElsewhere(action: { repo?: string; number?: number }, say: string): string
  parseAction(data: unknown): { kind: string; repo?: string; number?: number } | null
  confirmView(
    action: unknown,
    doc?: unknown,
    now?: number,
  ): { title: string; text: string; facts: [string, string][]; confirm: string }
  actionRequest(action: unknown): { path: string; body: string }
  copiedText(selected: string, names: string[], inside?: boolean): string
  actionOutcome(
    status: number,
    body: unknown,
    kind?: string,
  ): { signedOut: boolean; ok?: boolean; pending?: boolean; say?: string }
  newActionGate(): { busy(): boolean; start(): boolean; release(): void }
  pulseApp(body: unknown): string | null
  RELOAD_GAP_MS: number
  RELOADS_KEPT: number
  claimReload(storageOf: () => unknown, version: string, now: number, left?: unknown): boolean
  takeLeft(storageOf: () => unknown): {
    tabs: Ref[]
    tab: string
    reasons: [string, string][]
    asks: [string, unknown][]
  }
  holdsReload(page: Record<string, unknown>): boolean
  TABS: string[]
  COPIED: string
  COPY_FAILED: string
  COPIED_FINDINGS: string
  COPY_FINDINGS_FAILED: string
  findingsToCopy(doc: unknown): string | null
  copyFindings(
    text: unknown,
    writeText: ((text: string) => Promise<void>) | undefined,
  ): Promise<{ copied: boolean; say: string }>
  parseTab(name: unknown): string
  nextTab(current: string, key: string): string | null
  copyTarget(data: unknown): string | null
  copyLink(
    url: unknown,
    writeText: ((text: string) => Promise<void>) | undefined,
  ): Promise<{ copied: boolean; say: string }>
  sidebarView(inbox: unknown, hash?: string): Node[]
  sideCounts(inbox: unknown): {
    needsYou: number
    drafts: number
    blockers: number
    yourCall: number
    approved: number
    commented: number
    requested: number
    noFindings: number
    failed: number
    repos: { repo: string; count: number }[]
  }
  statusBarView(health: unknown, fresh?: unknown): Node[]
  isPaletteKey(
    event: Record<string, unknown>,
    options?: { dialogOpen?: boolean; mac?: boolean },
  ): boolean
  isPaletteShortcut(event: Record<string, unknown>, options?: { mac?: boolean }): boolean
  tabBarView(hash: string, tabs?: Ref[]): Node[]
  fitTabs(widths: number[], room: number, active: number, moreRoom: number): boolean[]
  MAX_TABS: number
  MAX_SIDE_REPOS: number
  tabRef(route: unknown): Ref | null
  openTab(tabs: Ref[], ref: Ref): Ref[]
  closeTab(tabs: Ref[], ref: Ref, active: Ref | null): { tabs: Ref[]; go: string | null }
  parseClose(data: unknown): Ref | null
  topActionsView(health: unknown): Node[]
  owlState(inbox: unknown): string
  owlWords(inbox: unknown, unreachable?: boolean): string
  messageView(title: string, text: string): Node[]
  loadedScreen(route: unknown, data: unknown, hash: string): unknown
  tabAfterLoad(last: unknown, hash: string, tab: string): string
  canSelectTab(last: unknown, hash: string, tab: string, name: string): boolean
  frameErrorView(): Node[]
  newNavigationFocus(): { next(): boolean }
}
type Ref = { repo: string; number: number }
type State = {
  failedSince: number | null
  failedAnswered: boolean
  needs: number | null
  service: string | null
}

let render: Render
before(async () => {
  const shared = await import(pathToFileURL(join(FOLDER, 'render.js')).href)
  const home = await import(pathToFileURL(join(FOLDER, 'home.js')).href)
  const pull = await import(pathToFileURL(join(FOLDER, 'pull.js')).href)
  const screens = await import(pathToFileURL(join(FOLDER, 'screens.js')).href)
  const owlFile = await import(pathToFileURL(join(FOLDER, 'owl.js')).href)
  render = { ...shared, ...owlFile, ...home, ...pull, ...screens } as Render
})

const doc: Doc = {
  createTextNode: (text) => text,
  // the drawings (icons, the owl) take their namespace from a drawing already in the page
  querySelector: () => ({ namespaceURI: 'svg' }),
  createElementNS: (_namespace, name) => doc.createElement(name),
  createElement: (name) => {
    const element: FakeElement = {
      name,
      attrs: {},
      kids: [],
      style: { setProperty: () => undefined },
      setAttribute(attr, value) {
        element.attrs[attr] = value
      },
      appendChild(child) {
        element.kids.push(child)
      },
    }
    return element
  },
}

/** Every element in a built tree, and every text in it. */
function walk(node: Fake | string, elements: Fake[] = [], texts: string[] = []) {
  if (typeof node === 'string') texts.push(node)
  else {
    elements.push(node)
    for (const kid of node.kids) walk(kid, elements, texts)
  }
  return { elements, texts }
}
const build = (nodes: Node[]) => {
  const out = { elements: [] as Fake[], texts: [] as string[] }
  for (const node of nodes) {
    const part = walk(render.toDom(doc, node))
    out.elements.push(...part.elements)
    out.texts.push(...part.texts)
  }
  return out
}

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const ago = (ms: number): string => new Date(NOW - ms).toISOString()
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>"\'&'

const health = {
  service: { running: true, pid: 4 },
  lastCheckAt: ago(40_000),
  paused: null,
  adminSwitchedOff: false,
  breaker: null,
  usageLimit: null,
  throttle: null,
  reserve: null,
  interrupted: false,
  queue: { reviewing: 1, queued: 2, backlog: 0, failed: 0 },
  today: { reviews: 3, attempts: 4, outputTokens: 1200, costUsd: 1.5, partial: false },
}
const item = (over: Record<string, unknown> = {}) => ({
  id: 1,
  kind: 'draft_ready',
  repo: 'acme/api',
  number: 412,
  title: 'Add retry',
  why: 'The change touches the billing code.',
  counts: { major: 1, minor: 1 },
  at: ago(2 * 3_600_000),
  ageMs: 2 * 3_600_000,
  url: 'https://github.com/acme/api/pull/412',
  ...over,
})
type TestItem = ReturnType<typeof item>
/** The `home` block the service sends, made from the waiting items the way the service groups them. */
const homeFor = (needsYou: TestItem[], over: Record<string, unknown> = {}) => {
  const keyOf = (i: TestItem): string => {
    const counts = (i.counts ?? {}) as Record<string, number>
    if (i.kind !== 'draft_ready') return 'other'
    return (counts['blocker'] ?? 0) > 0
      ? 'blockers'
      : (counts['major'] ?? 0) > 0
        ? 'majors'
        : 'minors'
  }
  const groups = ['blockers', 'majors', 'minors', 'other']
    .map((key) => ({ key, members: needsYou.filter((i) => keyOf(i) === key) }))
    .filter((g) => g.members.length > 0)
    .map((g) => ({
      key: g.key,
      part: g.key === 'other' ? 'call' : 'draft',
      count: g.members.length,
      repos: [{ repo: g.members[0]?.repo ?? 'acme/api', count: g.members.length }],
      oldestAt: g.members[0]?.at ?? ago(0),
      rows: g.members.slice(0, 4).map((i) => ({
        id: i.id,
        repo: i.repo,
        number: i.number,
        title: i.title,
        author: 'sam',
        at: i.at,
        url: i.url,
      })),
      more: Math.max(0, g.members.length - 4),
    }))
  return {
    kpis: {
      needsYou: {
        total: needsYou.length,
        drafts: needsYou.filter((i) => i.kind === 'draft_ready').length,
        yourCall: needsYou.filter((i) => i.kind === 'needs_you').length,
        newLastHour: 0,
      },
      queue: { queued: 2, backlog: 0, oldestQueuedAt: ago(20 * 60_000) },
      reviewed: { lastHour: 3, arrivedLastHour: 4 },
      wait: { medianMs: 40 * 60_000, reviews: 3 },
      today: { reviews: 3, costUsd: 1.5, partial: false, dailyCap: null },
    },
    growing: null,
    outcomes24h: { commented: 0, approved: 0, noFindings: 0, failed: 0 },
    finished: { commented: [], approved: [], noFindings: [], failed: [] },
    doneToday: { commented: 0, approved: 0, draftsLeft: 0, noFindings: 0, yourCall: 0, failed: 0 },
    endedToday: { commented: 0, approved: 0, draftsLeft: 0, noFindings: 0, yourCall: 0, failed: 0 },
    repos: [...new Set(needsYou.flatMap((i) => (i.repo === null ? [] : [i.repo])))]
      .map((repo) => ({
        repo,
        waiting: needsYou.filter((i) => i.repo === repo).length,
        finished: 0,
      }))
      .sort((a, b) => b.waiting - a.waiting || (a.repo < b.repo ? -1 : 1)),
    reposMore: 0,
    groups,
    reviewing: [],
    next: [],
    nextMore: 0,
    chart: Array.from({ length: 7 }, (_, i) => ({
      start: ago((6 - i) * 3_600_000),
      label: `${String(8 + i).padStart(2, '0')}:00`,
      arrived: 0,
      reviewed: 0,
      partial: i === 6,
    })),
    ...over,
  }
}
const inbox = (over: Record<string, unknown> = {}) => {
  const needsYou = (over['needsYou'] ?? [item()]) as TestItem[]
  const home = over['home'] as Record<string, unknown> | undefined
  return {
    version: 2,
    generatedAt: ago(0),
    counts: { needsYou: 1, superseded: 0, replaced: 0 },
    truncated: false,
    needsYou: [item()],
    recent: [],
    health,
    ...over,
    home: homeFor(needsYou, home),
  }
}

describe('h builds one flat list of children', () => {
  it('flattens arrays nested two and three deep, and drops nulls, undefined and false at every depth', () => {
    const node = render.h(
      'p',
      null,
      'a',
      ['b', ['c', null, ['d', undefined, false]], null],
      null,
      [[['e']]],
      false,
    )
    assert.deepEqual(node.children, ['a', 'b', 'c', 'd', 'e'])
  })

  it('keeps element children in order through the same nesting', () => {
    const one = render.h('i', null, 'x')
    const two = render.h('b', null, 'y')
    const node = render.h('p', { class: 'k' }, [[one], [[two]]], 'z')
    assert.deepEqual(node.children, [one, two, 'z'])
    assert.deepEqual(node.attrs, { class: 'k' })
  })
})

describe('the fold attribute', () => {
  it('is kept only for a name that is a group of Needs you', () => {
    const attrs = (value: string) =>
      (render.toDom(doc, render.h('button', { 'data-fold': value })) as Fake).attrs
    assert.deepEqual(attrs('forks'), { 'data-fold': 'forks' })
    assert.deepEqual(attrs('evil'), {})
    assert.deepEqual(attrs('constructor'), {})
  })
})

describe('outside text is text', () => {
  it('shows a hostile title, reason and repository name as text nodes, never as elements', () => {
    const view = render.homeView(
      inbox({
        needsYou: [item({ title: HOSTILE, why: HOSTILE, repo: HOSTILE, number: 5, url: null })],
        recent: [item({ id: 2, kind: 'approved', title: HOSTILE, repo: `x/${HOSTILE}` })],
      }),
      NOW,
    )
    const { elements, texts } = build(view)
    assert.ok(texts.includes(HOSTILE), 'the title is a text node')
    assert.equal(
      elements.some((e) => ['img', 'script', 'iframe', 'style'].includes(e.name)),
      false,
    )
    assert.equal(
      elements.some((e) => Object.keys(e.attrs).some((a) => a.startsWith('on') || a === 'style')),
      false,
    )
    for (const e of elements) {
      if (e.attrs['href'] !== undefined) {
        assert.match(e.attrs['href'], /^(#\/|https:\/\/github\.com\/)/)
      }
    }
  })

  it('shows hostile pull, activity, usage and settings fields as text too', () => {
    const pull = render.pullView(
      {
        repo: 'acme/api',
        number: 1,
        url: null,
        title: HOSTILE,
        jobs: [{ id: 1, state: 'done', headSha: HOSTILE, at: ago(1000) }],
        outcomes: [{ kind: 'draft', headSha: HOSTILE, at: ago(1000) }],
        notifications: [{ ...item({ why: HOSTILE }), waiting: true }],
        activity: [
          { id: 1, at: ago(1000), repo: 'acme/api', number: 1, headSha: null, detail: HOSTILE },
        ],
        truncated: false,
      },
      NOW,
    )
    const activity = render.activityView(
      {
        activity: [
          { id: 1, at: ago(1000), repo: HOSTILE, number: 1, headSha: null, detail: HOSTILE },
        ],
      },
      NOW,
    )
    const usage = render.usageView(
      {
        windowDays: 30,
        daily: [],
        passes: [],
        totals: { today: t(), last7Days: t(), last30Days: t() },
        attempts: [
          { at: ago(1000), repo: HOSTILE, number: 2, attempt: 1, outcome: 'done', totals: t() },
        ],
      },
      NOW,
    )
    const settings = render.settingsView({
      account: HOSTILE,
      watch: {
        allow: 'list',
        safetyNetMinutes: 5,
        repos: [{ pattern: HOSTILE, teams: null, approve: true, publish: 'draft' }],
        skipLabels: [HOSTILE],
        skipAuthors: [HOSTILE],
      },
      schedule: {
        timeZone: HOSTILE,
        dailyCap: null,
        quietHours: null,
        waitForInteractive: false,
        whenInteractiveUnknown: 'run',
        reviewBudgetUsd: null,
        reviewModel: HOSTILE,
      },
      notify: { macos: true, webhook: false },
      clonesMaxGib: null,
      windowPort: 47615,
      other: [HOSTILE],
    })
    for (const view of [pull, activity, usage, settings]) {
      const { elements, texts } = build(view)
      assert.ok(
        texts.some((x) => x.includes('<img')),
        'the hostile text is on the page as text',
      )
      assert.equal(
        elements.some((e) => ['img', 'script', 'iframe'].includes(e.name)),
        false,
      )
    }
  })

  it('drops an attribute that is not on the fixed list, a link that is not ours, and an unknown target', () => {
    const node = render.h('a', {
      href: 'javascript:alert(1)',
      onclick: 'alert(1)',
      style: 'color:red',
      target: '_top',
      class: 'ok',
    })
    const element = render.toDom(doc, node) as Fake
    assert.deepEqual(element.attrs, { class: 'ok' })
    for (const href of [
      'https://evil.example/',
      'http://github.com/a/b/pull/1',
      '//evil',
      'data:text/html,x',
      'https://github.com/a/b/issues/1',
      'https://github.com/a/b/pull/0',
    ]) {
      const dropped = render.toDom(doc, render.h('a', { href })) as Fake
      assert.equal(dropped.attrs['href'], undefined, href)
    }
    for (const href of ['#/', '#/pull/acme/api/7', 'https://github.com/acme/api/pull/7']) {
      const kept = render.toDom(doc, render.h('a', { href })) as Fake
      assert.equal(kept.attrs['href'], href)
    }
  })

  it('drops a link with a . or .. part in its path, in a screen of this page and on GitHub alike', () => {
    for (const href of [
      '#/pull/../x/1',
      '#/pull/./x/1',
      '#/../',
      '#/a/..',
      'https://github.com/../x/pull/1',
      'https://github.com/x/../pull/1',
      'https://github.com/./x/pull/1',
    ]) {
      assert.equal(render.safeHref(href), false, href)
      const dropped = render.toDom(doc, render.h('a', { href })) as Fake
      assert.equal(dropped.attrs['href'], undefined, href)
    }
    for (const href of [
      '#/pull/a.b/c.d/1',
      '#/pull/..a/b../1',
      'https://github.com/a.b/c..d/pull/1',
    ]) {
      assert.equal(render.safeHref(href), true, href)
    }
  })

  it('opens GitHub in a new window without giving the opener or the referrer', () => {
    const element = render.toDom(
      doc,
      render.h('a', { href: 'https://github.com/acme/api/pull/7', target: '_blank' }),
    ) as Fake
    assert.equal(element.attrs['target'], '_blank')
    assert.equal(element.attrs['rel'], 'noopener noreferrer')
  })

  it('has no way in its own source to write markup, run text or load another origin', () => {
    for (const name of ['render.js', 'app.js']) {
      const code = readFileSync(join(FOLDER, name), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
      for (const banned of [
        /innerHTML/,
        /outerHTML/,
        /insertAdjacentHTML/,
        /document\.write/,
        /\beval\s*\(/,
        /new Function/,
        /setAttribute\(\s*['"]on/,
        /createContextualFragment/,
        /DOMParser/,
        /XMLHttpRequest/,
        /\bimport\s*\(/,
        /https?:\/\/(?!github\.com)/,
      ]) {
        assert.equal(banned.test(code), false, `${name} holds ${String(banned)}`)
      }
    }
  })
})

const t = (over: Record<string, unknown> = {}) => ({
  attempts: 1,
  passes: 1,
  outputTokens: 10,
  costUsd: 0.1,
  ...over,
})

describe('the request prefix', () => {
  it('is the same text the core writes at the start of a request for changes', async () => {
    const { REQUEST_PREFIX } = await import('../../src/core/notifyEvent.js')
    const prefix = (render as unknown as { REQUEST_SUMMARY_PREFIX: string }).REQUEST_SUMMARY_PREFIX
    assert.equal(prefix, REQUEST_PREFIX)
  })
})

describe('links', () => {
  it('builds the GitHub address from a plain repository and a positive number only', () => {
    assert.equal(render.githubUrl('acme/api', 412), 'https://github.com/acme/api/pull/412')
    for (const [repo, n] of [
      ['acme', 1],
      ['a/b/c', 1],
      ['../x', 1],
      ['a/..', 1],
      ['a b/c', 1],
      ['a/b', 0],
      ['a/b', -1],
      ['a/b', 1.5],
      ['a/b', '1'],
      [null, 1],
      ['a/b#x', 1],
      ['a/b?x=1', 1],
    ] as [unknown, unknown][]) {
      assert.equal(render.githubUrl(repo, n), null, `${String(repo)} ${String(n)}`)
    }
    assert.equal(render.pullHref('acme/api', 7), '#/pull/acme/api/7')
    assert.equal(render.pullHref('x', 7), null)
  })

  it('never uses the url a response carries: a changed one changes nothing', () => {
    const view = render.homeView(inbox({ needsYou: [item({ url: 'https://evil.example/' })] }), NOW)
    const { elements } = build(view)
    const hrefs = elements.map((e) => e.attrs['href']).filter((x) => x !== undefined)
    assert.ok(hrefs.includes('https://github.com/acme/api/pull/412'))
    assert.equal(
      hrefs.some((x) => x?.includes('evil')),
      false,
    )
  })

  it('gives a notice about PRowlet itself no link to a pull request', () => {
    const view = render.homeView(
      inbox({
        needsYou: [item({ repo: null, number: null, url: null, title: 'PRowlet needs attention' })],
      }),
      NOW,
    )
    const { elements } = build(view)
    const hrefs = elements.map((e) => e.attrs['href']).filter((x) => x !== undefined)
    assert.equal(
      hrefs.some((x) => x?.startsWith('#/pull/') || x?.startsWith('https://github.com')),
      false,
    )
  })
})

describe('a held item’s tag', () => {
  it('says the item’s own headline, and nothing when that is the reason shown beside it', () => {
    const why = 'The author is new here.'
    const tag = render.kindTag('needs_you', null, why, 'Draft ready, your own review needed')
    assert.equal(
      build([tag as unknown as Node]).texts.join(''),
      'Draft ready, your own review needed',
    )
    assert.equal(render.kindTag('needs_you', null, why, 'The author is new here'), null)
  })
})

describe('words, not glyphs', () => {
  it('spells out kinds, findings and times', () => {
    const tag = (kind: string, counts: unknown) =>
      build([render.kindTag(kind, counts) as unknown as Node]).texts.join('')
    assert.equal(
      tag('draft_ready', { major: 1, minor: 1 }),
      'Draft ready · 2 findings (1 major, 1 minor)',
    )
    assert.equal(tag('approved', null), 'Approved')
    assert.equal(tag('failed', null), 'Review failed')
    assert.equal(tag('no_findings', null), 'No findings')
    assert.equal(tag('posted', null), 'Comment posted')
    const told = (why: string | null) =>
      build([render.kindTag('posted', null, why) as unknown as Node]).texts.join('')
    assert.equal(told('Requested changes: 1 blocker.'), 'Changes asked')
    assert.equal(told('Not approved because: a check is failing.'), 'Comment posted')
    assert.equal(told('Not requested because: requests are turned off.'), 'Comment posted')
    assert.equal(
      build([
        render.kindTag('approved', null, 'Requested changes: x') as unknown as Node,
      ]).texts.join(''),
      'Approved',
    )
    assert.equal(render.shownKind('posted', 'Requested changes: 1 major.'), 'requested')
    assert.equal(render.shownKind('posted', null), 'posted')
    const listed = (list: string) =>
      build(
        render.homeView(
          inbox({
            home: {
              outcomes24h: { commented: 1, approved: 1, noFindings: 1, failed: 1 },
              finished: {
                approved: [item({ id: 2, kind: 'approved', counts: null })],
                failed: [item({ id: 3, kind: 'failed' })],
                noFindings: [item({ id: 4, kind: 'no_findings' })],
                commented: [item({ id: 5, kind: 'posted' })],
              },
            },
          }),
          NOW,
          { list, open: null },
        ),
      ).texts.join('|')
    assert.match(listed('approved'), /\|Approved\|/)
    assert.match(listed('failed'), /\|Failed\|/)
    assert.match(listed('none'), /No findings\|/)
    assert.match(listed('changes'), /\|Commented\|/)
    assert.match(listed('approved'), /\|2 h\|/)
    const all = listed('approved') + listed('needs')
    assert.equal(/[✓✔✗✕●○▲]/.test(all), false)
  })

  it('writes durations and times in words', () => {
    assert.equal(render.durationWords(0), 'less than a minute')
    assert.equal(render.durationWords(60_000), '1 minute')
    assert.equal(render.durationWords(59 * 60_000), '59 minutes')
    assert.equal(render.durationWords(3_600_000), '1 hour')
    assert.equal(render.durationWords(49 * 3_600_000), '2 days')
    assert.equal(render.agoWords(ago(10_000), NOW), 'just now')
    assert.equal(render.agoWords(ago(5 * 60_000), NOW), '5 minutes ago')
    assert.equal(render.agoWords('yesterday', NOW), '')
    assert.equal(render.agoWords(5, NOW), '')
    assert.equal(
      render.absoluteTime('2026-12-07T15:04:00.000Z', { zone: 'UTC' }),
      'Dec 7, 2026, 3:04 PM',
    )
  })

  it('puts the exact time on each time element for programs, and the date beside the words in lists', () => {
    const { elements, texts } = build(
      render.activityView(
        {
          activity: [
            {
              id: 1,
              at: ago(3 * 3_600_000),
              repo: 'acme/api',
              number: 1,
              headSha: null,
              detail: 'Reviewed.',
            },
          ],
        },
        NOW,
      ),
    )
    const time = elements.find((e) => e.name === 'time')
    assert.equal(time?.attrs['datetime'], ago(3 * 3_600_000))
    assert.ok(texts.includes('3 hours ago'))
    assert.ok(
      elements.some((e) => e.attrs['class'] === 'abs'),
      'the date and time beside the words',
    )
  })

  it('says what the findings are only for a draft, and nothing for a draft without any', () => {
    assert.equal(render.findingWords({}), null)
    assert.equal(render.findingWords(null), null)
    assert.equal(render.findingWords({ question: 1 }), '1 finding (1 question)')
    assert.equal(
      render.findingWords({ blocker: 8, major: 1, minor: 2, nit: 3, question: 2 }),
      '16 findings (8 blockers, 1 major, 2 minors, 3 nits, 2 questions)',
    )
  })
})

describe('the screens', () => {
  it('Home: the numbers, the table and the side cards, with headings', () => {
    const { elements, texts } = build(render.homeView(inbox(), NOW))
    assert.deepEqual(
      elements.filter((e) => e.name === 'h1' || e.name === 'h2').map((e) => e.kids[0]),
      ['Home', 'Lists', 'Needs you, reviewing', 'Asked and reviewed', 'Finished today'],
    )
    const all = texts.join('|')
    assert.ok(all.includes('Needs you'))
    assert.ok(all.includes('1 draft, 0 your call'))
    assert.ok(all.includes('Draft ready'))
    assert.ok(all.includes('Nothing is being reviewed right now.'))
    const section = elements.filter((e) => e.name === 'section')
    assert.ok(
      section.every(
        (e) => e.attrs['aria-labelledby'] !== undefined || e.attrs['aria-label'] !== undefined,
      ),
    )
  })

  it('Home: says plainly in the one alert when PRowlet is stopped, paused or held, and shows no alert when nothing is off', () => {
    const text = (over: Record<string, unknown>) =>
      build(render.homeView(inbox({ needsYou: [], ...over }), NOW)).texts.join('|')
    assert.equal(
      build(render.homeView(inbox({ needsYou: [] }), NOW)).elements.some(
        (e) => e.attrs['class'] === 'alert',
      ),
      false,
    )
    const stopped = text({ health: { ...health, service: { running: false, pid: null } } })
    assert.match(stopped, /PRowlet is not running\./)
    assert.match(stopped, /prowlet status/)
    assert.match(stopped, /Nothing needs you right now\./)
    const paused = text({
      health: { ...health, paused: { by: 'you', since: null }, adminSwitchedOff: true },
    })
    assert.match(paused, /Claude is switched off for this account\./)
    const youPaused = text({ health: { ...health, paused: { by: 'you', since: null } } })
    assert.match(youPaused, /Reviewing is paused\./)
    assert.match(youPaused, /No review starts until you resume/)
    const limited = text({ health: { ...health, paused: { by: 'prowlet', since: null } } })
    assert.match(limited, /the usage limit kept coming back/)
  })

  it('Pull request: the reason, the reviews, what PRowlet did and the history', () => {
    const { texts, elements } = build(
      render.pullView(
        {
          repo: 'acme/api',
          number: 412,
          url: null,
          title: 'Add retry',
          jobs: [{ id: 1, state: 'done', headSha: 'abcdef0123456789', at: ago(3_600_000) }],
          outcomes: [{ kind: 'draft', headSha: 'abcdef0123456789', at: ago(3_500_000) }],
          notifications: [{ ...item(), waiting: true }],
          activity: [
            {
              id: 1,
              at: ago(3_400_000),
              repo: 'acme/api',
              number: 412,
              headSha: null,
              detail: 'Left a draft.',
            },
          ],
          truncated: true,
        },
        NOW,
      ),
    )
    const all = texts.join('|')
    for (const part of [
      'acme|/|api| |#412',
      'Why it needs you',
      'The change touches the billing code.',
      'Finished · commit abcdef0',
      'Left a private draft',
      'Left a draft.',
      'Older records are not shown.',
    ]) {
      assert.ok(all.includes(part), part)
    }
    assert.ok(elements.some((e) => e.attrs['href'] === '#/needs-you'))
  })

  it('Pull request: says so when PRowlet has no record of it', () => {
    const all = build(
      render.pullView(
        {
          repo: 'acme/api',
          number: 9,
          url: null,
          title: null,
          jobs: [],
          outcomes: [],
          notifications: [],
          activity: [],
          truncated: false,
        },
        NOW,
      ),
    ).texts.join('|')
    assert.ok(all.includes('PRowlet has no record of this pull request.'))
  })

  it('Usage: totals and attempts as tables with header cells, figures not reported said so', () => {
    const { elements, texts } = build(
      render.usageView(
        {
          windowDays: 30,
          daily: [],
          passes: [],
          totals: {
            today: { ...t(), outputTokens: null, costUsd: null },
            last7Days: t(),
            last30Days: t(),
          },
          attempts: [
            {
              at: ago(1000),
              repo: 'acme/api',
              number: 2,
              attempt: 1,
              outcome: 'failed',
              totals: t(),
            },
          ],
        },
        NOW,
      ),
    )
    assert.equal(elements.filter((e) => e.name === 'table').length, 1)
    assert.ok(elements.some((e) => e.name === 'th' && e.attrs['scope'] === 'col'))
    const all = texts.join('|')
    assert.ok(all.includes('not reported'))
    assert.ok(all.includes('Failed'))
    assert.ok(all.includes('Last 30 days'))
  })

  it('Settings: read only, says to change them in the terminal, and has no control', () => {
    const { elements, texts } = build(
      render.settingsView({
        account: 'octo-owner',
        watch: {
          allow: 'list',
          safetyNetMinutes: 5,
          repos: [{ pattern: 'acme/*', teams: null, approve: true, publish: 'draft' }],
          skipLabels: [],
          skipAuthors: [],
        },
        schedule: {
          timeZone: 'UTC',
          dailyCap: 10,
          quietHours: '22:00 to 07:00',
          waitForInteractive: true,
          whenInteractiveUnknown: 'wait',
          reviewBudgetUsd: 2,
          reviewModel: null,
        },
        notify: { macos: true, webhook: true },
        clonesMaxGib: 5,
        windowPort: 47615,
        other: ['limits.x = 3'],
      }),
    )
    const all = texts.join('|')
    assert.ok(all.includes('Change settings in the terminal.'))
    for (const part of [
      'octo-owner',
      'acme/*',
      'draft|On|Default',
      '22:00 to 07:00',
      'Webhook',
      'Set',
      '5 GiB',
    ]) {
      assert.ok(all.includes(part), part)
    }
    assert.equal(
      elements.some((e) => ['button', 'input', 'select', 'textarea', 'form'].includes(e.name)),
      false,
    )
  })

  it('the live line says how many need you', () => {
    assert.equal(render.liveSummary(inbox({ needsYou: [] })), 'Nothing needs you.')
    assert.equal(render.liveSummary(inbox()), '1 pull request needs you.')
    assert.equal(
      render.liveSummary(inbox({ needsYou: [item(), item({ id: 2 })] })),
      '2 pull requests need you.',
    )
  })
})

describe('the page file', () => {
  const html = readFileSync(join(FOLDER, 'index.html'), 'utf8')

  it('is one module script from this origin, one stylesheet, a live region, a skip link and landmarks', () => {
    assert.equal((html.match(/<script/g) ?? []).length, 1)
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/)
    assert.match(html, /<html lang="en">/)
    assert.match(html, /role="status" aria-live="polite"/)
    assert.match(html, /<a class="skip" href="#screen">/)
    for (const tag of ['header', 'nav', 'main']) assert.ok(html.includes(`<${tag}`), tag)
    assert.equal(/\son[a-z]+=|\sstyle=|<style|<iframe|<form/.test(html), false)
  })

  it('asks for nothing outside this origin, in the page or its stylesheet and scripts', () => {
    const own = ['index.html', 'window.css', 'app.js', 'render.js', 'favicon.svg']
    for (const name of own) {
      const text = readFileSync(join(FOLDER, name), 'utf8').replace(
        /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g,
        '',
      )
      assert.equal(
        /https?:\/\/(?!github\.com\/)|@import|url\(\s*(?!['"]?(?:#|\/fonts\/))/.test(text),
        false,
        name,
      )
    }
  })

  it('has no glow or scanlines, and every animation is off when the system asks for less motion', () => {
    const css = pageCss(FOLDER)
    assert.equal(/text-shadow|repeating-linear-gradient/.test(css), false)
    assert.match(
      css,
      /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\*,\s*\*::before,\s*\*::after\s*\{\s*animation: none !important;/,
    )
  })

  it('keeps the top bar, the sidebar and the status bar fixed while the main area scrolls on its own', () => {
    const css = pageCss(FOLDER)
    assert.match(css, /body\s*\{[^}]*height: 100vh;[^}]*flex-direction: column;/)
    // the side menu scrolls as one, never a part of it
    assert.match(css, /\n {2}\.side\s*\{[^}]*overflow-y: auto;/)
    assert.doesNotMatch(css, /\n#side-lists\s*\{[^}]*overflow/)
    assert.match(css, /\nmain\s*\{[^}]*overflow-y: auto;/)
    assert.match(css, /\.ptabs\s*\{[^}]*position: sticky;/)
    assert.match(css, /@media \(max-width: 899px\)/)
  })

  it('takes the code from the address, removes it first, and posts it to /open as a form: no fetch of the code', () => {
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.ok(app.indexOf('history.replaceState') < app.indexOf('form.submit()'))
    assert.match(app, /form\.action = '\/open'/)
    assert.equal(/api\/session/.test(app), false)
    assert.match(app, /visibilityState/)
    assert.match(app, /PULSE_MS/)
    assert.doesNotMatch(app, /REFRESH_MS/)
  })

  it('has a banner element that starts hidden, outside the screen that is redrawn', () => {
    assert.match(html, /<div id="banner" class="banner" hidden><\/div>/)
    assert.ok(html.indexOf('id="banner"') < html.indexOf('<main id="screen"'))
  })

  it('hides the frame and Refresh once signed out, and has the frame regions and the owl', () => {
    const css = pageCss(FOLDER)
    assert.match(
      css,
      /\[data-signed-out\] \.side,[^{]*\[data-signed-out\] \.topbar,[^{]*\{\s*display: none;/,
    )
    for (const id of [
      'tabbar',
      'side',
      'side-lists',
      'statusbar',
      'owl',
      'owl-word',
      'search',
      'top-actions',
      'copy-field',
    ]) {
      assert.ok(html.includes(`id="${id}"`), id)
    }
    assert.match(html, /<input\s+id="copy-field"[^>]*readonly[^>]*hidden/)
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(app, /document\.body\.dataset\.signedOut = 'true'/)
  })
})

describe('which screen an address names', () => {
  it('knows the five screens and falls back to Home for anything else', () => {
    assert.deepEqual(render.parseRoute('#/pull/acme/api/7'), {
      name: 'pull',
      title: 'acme/api #7',
      api: '/api/pull/acme/api/7',
      repo: 'acme/api',
      number: 7,
    })
    assert.deepEqual(render.parseRoute('#/next/bots'), render.parseRoute('#/needs-you'))
    assert.equal(render.parseRoute('#/activity').api, '/api/activity')
    assert.equal(render.parseRoute('#/usage').api, '/api/usage')
    assert.equal(render.parseRoute('#/settings').api, '/api/settings')
    for (const hash of [
      '',
      '#',
      '#/',
      '#/nothing',
      '#/pull/acme/api/0',
      '#/pull/a/b/c',
      '#/activity/x',
    ]) {
      assert.deepEqual(
        render.parseRoute(hash),
        { name: 'home', title: 'Home', api: '/api/inbox' },
        hash,
      )
    }
  })

  it('never lets an owner or name of . or .. make the page read another path', () => {
    for (const hash of [
      '#/pull/../x/1',
      '#/pull/./x/1',
      '#/pull/x/../1',
      '#/pull/x/./1',
      '#/pull/../../1',
      '#/pull/%2e%2e/x/1',
    ]) {
      const route = render.parseRoute(hash)
      assert.equal(route.name, 'home', hash)
      assert.equal(route.api, '/api/inbox')
    }
    assert.equal(render.parseRoute('#/pull/a.b/c..d/1').name, 'pull')
  })

  it('reads a code only from an address that is exactly #c=<code>', () => {
    const code = 'A'.repeat(43)
    assert.equal(render.codeFromHash(`#c=${code}`), code)
    for (const hash of [
      '',
      '#c=',
      '#c=short',
      `#c=${code}x y`,
      `#/c=${code}`,
      ` #c=${code}`,
      `#c=${'A'.repeat(129)}`,
    ]) {
      assert.equal(render.codeFromHash(hash), null, hash)
    }
  })
})

describe('what a changed address does', () => {
  it('posts the code of a pasted address, whether or not the page was just loaded, and shows the screen otherwise', () => {
    const code = 'B'.repeat(43)
    assert.deepEqual(render.hashAction(`#c=${code}`), { kind: 'signIn', code })
    for (const hash of ['', '#/', '#/activity', '#c=short', `#/c=${code}`, `#c=${code}x y`]) {
      assert.deepEqual(render.hashAction(hash), { kind: 'show' }, hash)
    }
  })
})

describe('the refresh: the banner, what is announced, and the counter that drops old replies', () => {
  const route = { name: 'home', title: 'Home' }
  const T = Date.parse('2026-12-07T15:05:00.000Z')
  const home = (needs: number, running = true, paused = false) =>
    inbox({
      needsYou: Array.from({ length: needs }, (_, n) => item({ id: n + 1 })),
      health: {
        ...health,
        service: { running, pid: running ? 4 : null },
        paused: paused ? { by: 'you', since: null } : null,
      },
    })

  it('shows "Could not reach PRowlet since HH:MM" from the first failure until a refresh works', () => {
    let state = render.newRefreshState()
    assert.equal(render.bannerText(state), null)
    const failed = render.refreshFailed(state, T)
    state = failed.state
    assert.match(render.bannerText(state, 'UTC') ?? '', /since 3:05.PM\. /)
    const again = render.refreshFailed(state, T + 60_000)
    assert.equal(
      again.state.failedSince,
      T,
      'the time is when contact was lost, not the latest try',
    )
    assert.match(render.bannerText(again.state, 'UTC') ?? '', /since 3:05.PM\. /)
    const back = render.refreshSucceeded(again.state, route, home(1), T + 120_000)
    assert.equal(render.bannerText(back.state), null)
  })

  it('announces the loss once, not on every retry, and the Refresh button each time it is pressed', () => {
    const first = render.refreshFailed(render.newRefreshState(), T)
    assert.equal(first.say.length, 1)
    assert.match(first.say[0] ?? '', /Could not reach PRowlet/)
    const retry = render.refreshFailed(first.state, T + 10_000)
    assert.deepEqual(retry.say, [])
    const retry2 = render.refreshFailed(retry.state, T + 20_000)
    assert.deepEqual(retry2.say, [])
    const pressed = render.refreshFailed(retry2.state, T + 30_000, { manual: true })
    assert.equal(pressed.say.length, 1)
  })

  it('recovers by itself after a refused connection: the service restarting is "could not reach", never "needs a new link"', async () => {
    // only a 403 answer stops the window; a fetch that rejects (connection refused) is a failed refresh
    const refused = await render
      .fetchJson(() => Promise.reject(new TypeError('connection refused')), '/api/inbox')
      .catch((error: unknown) => error)
    assert.ok(refused instanceof render.Unreachable && !(refused instanceof render.NeedsOpen))
    let state = render.newRefreshState()
    for (const at of [T, T + 10_000, T + 20_000]) state = render.refreshFailed(state, at).state
    assert.match(render.bannerText(state, 'UTC') ?? '', /since 3:05.PM\. /)
    const back = render.refreshSucceeded(state, route, home(0), T + 30_000)
    assert.equal(render.bannerText(back.state), null)
    assert.deepEqual(back.say, ['PRowlet is reachable again.'])
  })

  it('says once that contact is back', () => {
    const lost = render.refreshFailed(render.newRefreshState(), T).state
    const back = render.refreshSucceeded(lost, route, home(0), T + 10_000)
    assert.deepEqual(back.say, ['PRowlet is reachable again.'])
    const next = render.refreshSucceeded(back.state, route, home(0), T + 20_000)
    assert.deepEqual(next.say, [])
  })

  it('says nothing on an automatic refresh when nothing meaningful changed, and on the first one', () => {
    let state = render.newRefreshState()
    const first = render.refreshSucceeded(state, route, home(2), T)
    assert.deepEqual(first.say, [])
    state = first.state
    for (let n = 1; n <= 5; n++) {
      const next = render.refreshSucceeded(state, route, home(2), T + n * 10_000)
      assert.deepEqual(next.say, [], `refresh ${n}`)
      state = next.state
    }
  })

  it('announces a rise in "Needs you" once, and not a fall or the same count after it', () => {
    let state = render.refreshSucceeded(render.newRefreshState(), route, home(1), T).state
    const up = render.refreshSucceeded(state, route, home(3), T + 10_000)
    assert.deepEqual(up.say, ['3 pull requests need you now (was 1).'])
    state = up.state
    assert.deepEqual(render.refreshSucceeded(state, route, home(3), T + 20_000).say, [])
    const down = render.refreshSucceeded(state, route, home(2), T + 30_000)
    assert.deepEqual(down.say, [])
    const one = render.refreshSucceeded(down.state, route, home(0), T + 40_000)
    assert.deepEqual(one.say, [])
    assert.deepEqual(render.refreshSucceeded(one.state, route, home(1), T + 50_000).say, [
      '1 pull request needs you now (was 0).',
    ])
  })

  it('announces a change of the service state once: Running, Paused, Stopped', () => {
    let state = render.refreshSucceeded(render.newRefreshState(), route, home(0), T).state
    const paused = render.refreshSucceeded(state, route, home(0, true, true), T + 10_000)
    assert.deepEqual(paused.say, ['PRowlet is now paused.'])
    assert.deepEqual(
      render.refreshSucceeded(paused.state, route, home(0, true, true), T + 20_000).say,
      [],
    )
    const stopped = render.refreshSucceeded(paused.state, route, home(0, false), T + 30_000)
    assert.deepEqual(stopped.say, ['PRowlet is now stopped.'])
    state = stopped.state
    assert.deepEqual(render.refreshSucceeded(state, route, home(0), T + 40_000).say, [
      'PRowlet is now running.',
    ])
  })

  it('tells what the screen holds when Refresh is pressed, Home or another screen', () => {
    const state = render.newRefreshState()
    const homeSay = render.refreshSucceeded(state, route, home(2), T, {
      manual: true,
      zone: 'UTC',
    }).say
    assert.match(homeSay.join('|'), /^2 pull requests need you\. Updated at 3:05.PM\.$/)
    const other = render.refreshSucceeded(state, { name: 'usage', title: 'Usage' }, {}, T, {
      manual: true,
    })
    assert.deepEqual(other.say, ['Usage updated.'])
    assert.deepEqual(
      render.refreshSucceeded(state, { name: 'usage', title: 'Usage' }, {}, T).say,
      [],
    )
  })

  it('keeps the Home figures when another screen refreshes, so a later rise is still measured against them', () => {
    const atHome = render.refreshSucceeded(render.newRefreshState(), route, home(1), T).state
    const away = render.refreshSucceeded(
      atHome,
      { name: 'usage', title: 'Usage' },
      {},
      T + 10_000,
    ).state
    assert.equal(away.needs, 1)
    assert.deepEqual(render.refreshSucceeded(away, route, home(2), T + 20_000).say, [
      '2 pull requests need you now (was 1).',
    ])
  })

  it('drops a reply that arrives after a newer request was made', () => {
    const counter = render.newRequestCounter()
    const home1 = counter.next()
    assert.equal(counter.isCurrent(home1), true)
    const activity = counter.next()
    assert.equal(
      counter.isCurrent(home1),
      false,
      'the Home reply is stale once Activity was asked for',
    )
    assert.equal(counter.isCurrent(activity), true)
    const third = counter.next()
    assert.equal(counter.isCurrent(activity), false)
    assert.equal(counter.isCurrent(third), true)
  })

  it('redraws when the data changes or the minute turns, and not for its own clock fields', () => {
    const a = render.signatureOf({ generatedAt: 'x', rows: [{ ageMs: 1, id: 1 }] }, 60_000)
    assert.equal(
      render.signatureOf({ generatedAt: 'y', rows: [{ ageMs: 9, id: 1 }] }, 60_000 + 59_999),
      a,
    )
    assert.notEqual(
      render.signatureOf({ generatedAt: 'y', rows: [{ ageMs: 9, id: 2 }] }, 60_000),
      a,
    )
    assert.notEqual(
      render.signatureOf({ generatedAt: 'y', rows: [{ ageMs: 1, id: 1 }] }, 120_000),
      a,
    )
  })

  it('writes the time of day as the lists do', () => {
    assert.match(render.clockWords(Date.parse('2026-12-07T09:03:00.000Z'), 'UTC'), /^9:03.AM$/)
    assert.match(render.clockWords(Date.parse('2026-12-07T23:59:59.000Z'), 'UTC'), /^11:59.PM$/)
  })
})

describe('keyboard focus survives a redraw: every focusable thing in a screen has a stable data-key', () => {
  const pullDoc = {
    repo: 'acme/api',
    number: 1,
    url: null,
    title: 'T',
    jobs: [],
    outcomes: [],
    notifications: [{ ...item(), waiting: true }],
    activity: [],
    truncated: false,
  }
  const keysOf = (nodes: Node[]): string[] => {
    const keys: string[] = []
    const walkNode = (node: Node | string): void => {
      if (typeof node === 'string') return
      const key = node.attrs['data-key']
      if (typeof key === 'string') keys.push(key)
      for (const child of node.children) walkNode(child)
    }
    nodes.forEach(walkNode)
    return keys
  }
  const findById = (nodes: Node[], id: string): Node | undefined => {
    for (const node of nodes) {
      if (node.attrs['id'] === id) return node
      const inside = findById(
        node.children.filter((c): c is Node => typeof c !== 'string'),
        id,
      )
      if (inside !== undefined) return inside
    }
    return undefined
  }
  const screens = (): [string, Node[]][] => [
    [
      'home',
      render.homeView(
        inbox({
          needsYou: [item({ id: 1 }), item({ id: 2, number: 9 })],
          recent: [item({ id: 3, kind: 'approved' }), item({ id: 4, kind: 'posted' })],
        }),
        NOW,
      ),
    ],
    ['pull', render.pullView(pullDoc, NOW)],
    [
      'activity',
      render.activityView(
        {
          activity: [
            { id: 1, at: ago(1), repo: 'acme/api', number: 1, headSha: null, detail: 'x' },
          ],
        },
        NOW,
      ),
    ],
    [
      'usage',
      render.usageView(
        {
          windowDays: 30,
          daily: [],
          passes: [],
          totals: { today: t(), last7Days: t(), last30Days: t() },
          attempts: [
            { at: ago(1), repo: 'acme/api', number: 2, attempt: 1, outcome: 'done', totals: t() },
          ],
        },
        NOW,
      ),
    ],
  ]
  for (const name of ['home', 'pull', 'activity', 'usage']) {
    it(`${name}: no link or button without a key, and no key twice`, () => {
      const nodes = screens().find(([n]) => n === name)?.[1] ?? []
      assert.deepEqual(render.unkeyedFocusables(nodes), [])
      const keys = keysOf(nodes)
      assert.ok(keys.length > 0)
      assert.equal(new Set(keys).size, keys.length, keys.join(','))
    })
  }

  it('every screen title is keyed, so focus on it survives a redraw', () => {
    for (const [name, nodes] of screens()) {
      const title = findById(nodes, 'title')
      assert.equal(title?.attrs['data-key'], 'title', name)
    }
  })

  it('activity rows are keyed by their id: a new event on top leaves the other rows their keys', () => {
    const row = (id: number) => ({
      id,
      at: ago(id),
      repo: 'acme/api',
      number: id,
      headSha: null,
      detail: `row ${id}`,
    })
    const before = keysOf(render.activityView({ activity: [row(3), row(2), row(1)] }, NOW))
    const after = keysOf(render.activityView({ activity: [row(4), row(3), row(2), row(1)] }, NOW))
    assert.deepEqual(
      before.filter((k) => k !== 'title' && !k.startsWith('chip-')),
      ['act-3', 'act-2', 'act-1'],
    )
    assert.deepEqual(
      after.filter((k) => k !== 'title' && !k.startsWith('chip-')),
      ['act-4', 'act-3', 'act-2', 'act-1'],
    )
  })

  it('usage rows keep their keys when a newer attempt is added on top, and equal rows are told apart', () => {
    const a = (number: number, attempt: number, at: string) => ({
      repo: 'acme/api',
      number,
      attempt,
      at,
    })
    const old = [a(2, 1, '2026-12-06T10:00:00.000Z'), a(1, 2, '2026-12-05T10:00:00.000Z')]
    const added = [a(3, 1, '2026-12-07T10:00:00.000Z'), ...old]
    assert.deepEqual(render.attemptKeys(added).slice(1), render.attemptKeys(old))
    const draw = (rows: ReturnType<typeof a>[]) =>
      keysOf(
        render.usageView(
          {
            windowDays: 30,
            daily: [],
            passes: [],
            totals: { today: t(), last7Days: t(), last30Days: t() },
            attempts: rows.map((row) => ({ ...row, outcome: 'done', totals: t() })),
          },
          NOW,
        ),
      ).filter((k) => k.startsWith('use-'))
    assert.deepEqual(draw(added).slice(1), draw(old))
    const twins = render.attemptKeys([old[0], old[0]])
    assert.equal(new Set(twins).size, 2)
  })

  it('the finder does see a link without a key', () => {
    const missing = render.unkeyedFocusables([
      render.h('p', {}, render.h('a', { href: '#/' }, 'x'), render.h('button', {}, 'y')),
      render.h('a', { href: '#/', 'data-key': 'k' }, 'z'),
      render.h('span', { tabindex: '0' }, 'w'),
      render.h('h1', { id: 'title', tabindex: '-1' }, 'v'),
    ])
    assert.equal(missing.length, 4)
  })

  it('keeps the same keys when the same data is drawn again a minute later', () => {
    const inboxData = inbox({
      needsYou: [item({ id: 1 })],
      recent: [item({ id: 3, kind: 'approved' })],
    })
    assert.deepEqual(
      keysOf(render.homeView(inboxData, NOW)),
      keysOf(render.homeView(inboxData, NOW + 60_000)),
    )
  })
})

describe('the waiting time and where it sits', () => {
  it('says "Waiting 5 minutes", not "Waiting 5 minutes ago", on the pull screen, and shows a short age on a Home row', () => {
    const home = build(render.homeView(inbox({ needsYou: [item({ at: ago(5 * 60_000) })] }), NOW))
    assert.ok(home.texts.includes('5 m'))
    assert.equal(home.texts.join('|').includes('minutes ago|'), false)
    const pull = build(
      render.pullView(
        {
          repo: 'acme/api',
          number: 1,
          url: null,
          title: 'T',
          jobs: [],
          outcomes: [],
          notifications: [{ ...item({ at: ago(5 * 60_000) }), waiting: true }],
          activity: [],
          truncated: false,
        },
        NOW,
      ),
    )
    const pullWait = pull.elements.find((e) => e.attrs['class'] === 'wait')
    assert.deepEqual(pullWait?.kids[0], 'waiting ')
    assert.equal((pullWait?.kids[1] as Fake).kids[0], '5 m')
    const fresh = build(render.homeView(inbox({ needsYou: [item({ at: ago(5_000) })] }), NOW))
    assert.ok(fresh.texts.includes('now'))
  })

  it('puts the reference, the title, the author, the age and a menu with Open in GitHub, Review again and Dismiss in every waiting row', () => {
    const view = render.homeView(
      inbox({
        needsYou: [
          item({ id: 1, title: 'x' }),
          item({ id: 2, title: 'a very long title '.repeat(12), number: 7 }),
        ],
      }),
      NOW,
    )
    const { elements } = build(view)
    const rows = elements.filter((e) => e.name === 'tr' && e.attrs['class'] === 'hm-row waits')
    assert.equal(rows.length, 2)
    for (const row of rows) {
      const inside = walk(row).elements
      const cells = row.kids.map((k) => (k as Fake).attrs['class'])
      for (const column of ['hm-c-res', 'hm-c-pr', 'hm-c-why', 'hm-c-age', 'hm-c-menu'])
        assert.ok(cells.includes(column), column)
      assert.ok(inside.some((e) => e.attrs['class'] === 'repo'))
      const pop = inside.find((e) => e.attrs['class'] === 'menu-pop')
      assert.deepEqual(
        pop?.kids.map((k) => (k as Fake).attrs['class']),
        ['btn small', 'btn small', 'btn small'],
      )
    }
    const texts = walk(rows[0] as Fake).texts.join('|')
    assert.match(texts, /, sam/)
    assert.match(texts, /2 h/)
    assert.ok(
      walk(rows[0] as Fake).texts.includes('a very long title '.repeat(12)) ||
        walk(rows[1] as Fake).texts.includes('a very long title '.repeat(12)),
    )
  })
})

describe('the action buttons', () => {
  const buttonsOf = (nodes: Node[]): Node[] => {
    const found: Node[] = []
    const visit = (node: Node | string): void => {
      if (typeof node === 'string') return
      if (node.tag === 'button') found.push(node)
      node.children.forEach(visit)
    }
    nodes.forEach(visit)
    return found
  }
  const textOf = (node: Node | string): string =>
    typeof node === 'string' ? node : node.children.map(textOf).join('')
  const pullDoc = (waiting: boolean) => ({
    repo: 'acme/api',
    number: 412,
    url: null,
    title: 'T',
    jobs: [],
    outcomes: [],
    notifications: [{ ...item(), waiting }],
    activity: [],
    truncated: false,
  })

  it('puts no Pause on Home (the top bar has it), and Resume with its own key in the alert while paused', () => {
    const running = buttonsOf(render.homeView(inbox({ needsYou: [] }), NOW))
    assert.deepEqual(
      running.filter((b) => b.attrs['data-action'] === 'pause'),
      [],
    )
    const paused = buttonsOf(
      render.homeView(
        inbox({ needsYou: [], health: { ...health, paused: { by: 'you', since: ago(1) } } }),
        NOW,
      ),
    )
    assert.deepEqual(
      paused
        .filter((b) => b.attrs['data-action'] !== undefined)
        .map((b) => [b.attrs['data-action'], b.attrs['data-key'], textOf(b)]),
      [['resume', render.ALERT_BUTTON_KEY, 'Resume']],
    )
    assert.equal(render.ALERT_BUTTON_KEY, 'action-alert')
  })

  it("puts Review again and Dismiss in each Home row's menu, each naming that row's own pull request, and none on a notice about PRowlet", () => {
    const cards = buttonsOf(
      render.homeView(
        inbox({
          needsYou: [
            item({ id: 1 }),
            item({ id: 2, repo: 'octo/web', number: 9 }),
            item({ id: 3, repo: null, number: null }),
            item({ id: 4, repo: '../x/y', number: 3 }),
          ],
        }),
        NOW,
      ),
    ).filter((b) => b.attrs['data-action'] !== undefined)
    assert.deepEqual(
      cards.map((b) => [
        b.attrs['data-action'],
        b.attrs['data-key'],
        b.attrs['data-repo'],
        b.attrs['data-number'],
      ]),
      [
        ['review-again', 'review-1', 'acme/api', '412'],
        ['dismiss', 'dismiss-1', 'acme/api', '412'],
        ['review-again', 'review-2', 'octo/web', '9'],
        ['dismiss', 'dismiss-2', 'octo/web', '9'],
      ],
    )
    assert.match(textOf(cards[2] as Node), /^Review again \(octo\/web number 9\)$/)
    assert.match(textOf(cards[3] as Node), /^Dismiss \(octo\/web number 9\)$/)
    for (const b of cards) {
      const action = render.parseAction({
        action: b.attrs['data-action'],
        repo: b.attrs['data-repo'],
        number: b.attrs['data-number'],
      })
      assert.ok(action !== null)
      assert.match(
        render.confirmView(action).text,
        new RegExp(`${b.attrs['data-repo']}#${b.attrs['data-number']}`),
      )
    }
  })

  it('puts Open in GitHub, Copy link, Review again and Dismiss on the pull request screen, in that order, and Dismiss only while something waits on you', () => {
    const order = (nodes: Node[]): string[] => {
      const found: string[] = []
      const visit = (node: Node | string): void => {
        if (typeof node === 'string') return
        const key = node.attrs['data-key']
        if (typeof key === 'string' && key.endsWith('-pull'))
          found.push(`${key}:${textOf(node).split(' (')[0]}`)
        node.children.forEach(visit)
      }
      nodes.forEach(visit)
      return found
    }
    assert.deepEqual(order(render.pullView(pullDoc(true), NOW)), [
      'gh-pull:Open in GitHub',
      'copy-pull:Copy link',
      'review-pull:Review again',
      'dismiss-pull:Dismiss',
    ])
    assert.deepEqual(order(render.pullView(pullDoc(false), NOW)), [
      'gh-pull:Open in GitHub',
      'copy-pull:Copy link',
      'review-pull:Review again',
    ])
  })

  it('gives only Open in GitHub and Copy link on a pull request screen that says PRowlet has no record of it', () => {
    const empty = { ...pullDoc(false), notifications: [] }
    assert.deepEqual(
      buttonsOf(render.pullView(empty, NOW)).map((b) => b.attrs['data-key']),
      ['copy-pull', 'tab-detail', 'tab-ask'],
    )
  })

  it('says what an error status means when its body has no sentence', () => {
    assert.equal(
      render.actionOutcome(404, { error: 'not found' }, 'review-again').say,
      'PRowlet has no record of this pull request.',
    )
    assert.equal(
      render.actionOutcome(400, null, 'dismiss').say,
      'PRowlet could not do that: it did not understand the request.',
    )
    assert.equal(
      render.actionOutcome(413, null, 'dismiss').say,
      'PRowlet could not do that: the request was too large.',
    )
    assert.equal(
      render.actionOutcome(500, {}, 'pause').say,
      'PRowlet could not do that: it hit an error.',
    )
    assert.equal(
      render.actionOutcome(422, 'x', 'pause').say,
      'PRowlet could not do that: its answer could not be read.',
    )
  })

  it('gives no button to a pull request whose name cannot be a link', () => {
    const bad = buttonsOf(
      render.homeView(inbox({ needsYou: [item({ repo: '../x/y', number: 3 })] }), NOW),
    ).filter((b) => b.attrs['data-action'] !== undefined)
    assert.deepEqual(bad, [])
  })

  it('keeps every button keyed, so focus survives a redraw', () => {
    const nodes = render.homeView(
      inbox({ needsYou: [item({ id: 1 }), item({ id: 2, number: 9 })] }),
      NOW,
    )
    assert.deepEqual(render.unkeyedFocusables(nodes), [])
    assert.deepEqual(render.unkeyedFocusables(render.pullView(pullDoc(true), NOW)), [])
  })

  it('builds a button element only with type button and a known action', () => {
    const node = render.h(
      'button',
      { type: 'submit', 'data-action': 'format-disk', class: 'btn' },
      'x',
    )
    const built = render.toDom(doc, node) as Fake
    assert.equal(built.attrs['type'], undefined)
    assert.equal(built.attrs['data-action'], undefined)
    const good = render.toDom(
      doc,
      render.h('button', { type: 'button', 'data-action': 'dismiss' }, 'x'),
    ) as Fake
    assert.equal(good.attrs['type'], 'button')
    assert.equal(good.attrs['data-action'], 'dismiss')
  })
})

describe('what an action asks and says', () => {
  it('reads an action only from a well-formed button', () => {
    assert.deepEqual(render.parseAction({ action: 'pause' }), { kind: 'pause' })
    assert.deepEqual(render.parseAction({ action: 'resume', repo: 'x/y', number: '1' }), {
      kind: 'resume',
    })
    assert.deepEqual(render.parseAction({ action: 'dismiss', repo: 'acme/api', number: '412' }), {
      kind: 'dismiss',
      repo: 'acme/api',
      number: 412,
    })
    for (const bad of [
      null,
      {},
      { action: 'format' },
      { action: 'dismiss' },
      { action: 'dismiss', repo: 'acme/api' },
      { action: 'dismiss', repo: 'acme/api', number: '0' },
      { action: 'dismiss', repo: 'acme/api', number: '4 12' },
      { action: 'dismiss', repo: 'acme/api', number: '1e3' },
      { action: 'dismiss', repo: '../api', number: '4' },
      { action: 'review-again', repo: 'acme/../x', number: '4' },
      { action: 'review-again', repo: 'acme/api/../x', number: '4' },
      { action: 'review-again', repo: 'a b/c', number: '4' },
    ]) {
      assert.equal(render.parseAction(bad), null, JSON.stringify(bad))
    }
  })

  it('names the pull request and what will happen in each confirmation', () => {
    const pull = { repo: 'acme/api', number: 412 }
    const dismiss = render.confirmView({ kind: 'dismiss', ...pull })
    assert.equal(dismiss.title, 'Dismiss?')
    assert.equal(
      dismiss.text,
      'Dismiss acme/api#412 from your inbox on this Mac? Nothing changes on GitHub.',
    )
    assert.equal(dismiss.confirm, 'Dismiss')
    const again = render.confirmView({ kind: 'review-again', ...pull })
    assert.equal(again.title, 'Review again?')
    assert.equal(
      again.text,
      "Review acme/api#412 again? It costs one review of the latest commit, and what it finds goes where that repository's settings say.",
    )
    assert.equal(again.confirm, 'Review again')
    // With no document for this pull request the facts that need one are left out, never guessed.
    assert.deepEqual(again.facts, [['Starts', 'after the reviews ahead of it']])
    assert.match(
      render.confirmView({ kind: 'pause' }).text,
      /^Pause PRowlet\? No review starts until you resume/,
    )
    assert.match(
      render.confirmView({ kind: 'resume' }).text,
      /^Resume PRowlet\? Reviews start again/,
    )
  })

  it('builds the one path from the checked parts, with a fixed empty body', () => {
    assert.deepEqual(render.actionRequest({ kind: 'pause' }), { path: '/api/pause', body: '{}' })
    assert.deepEqual(render.actionRequest({ kind: 'resume' }), { path: '/api/resume', body: '{}' })
    const checkNow = render.parseAction({ action: 'resume', from: 'limit' })
    assert.match(
      render.confirmView(checkNow).text,
      /^Ask Claude now whether the usage limit is over\?/,
    )
    assert.deepEqual(render.actionRequest(checkNow), { path: '/api/resume', body: '{}' })
    assert.deepEqual(render.parseAction({ action: 'pause', from: 'limit' }), { kind: 'pause' })
    assert.deepEqual(render.actionRequest({ kind: 'dismiss', repo: 'acme/api', number: 412 }), {
      path: '/api/dismiss/acme/api/412',
      body: '{}',
    })
    assert.deepEqual(
      render.actionRequest({ kind: 'review-again', repo: 'acme/api', number: 412 }),
      {
        path: '/api/review-again/acme/api/412',
        body: '{}',
      },
    )
  })

  it('shows the command sentence on success and a lead in words on failure; a refused session signs out', () => {
    assert.deepEqual(
      render.actionOutcome(200, { ok: true, result: 'done', message: 'not paused' }),
      {
        signedOut: false,
        ok: true,
        say: 'not paused',
      },
    )
    assert.deepEqual(
      render.actionOutcome(422, { ok: false, result: 'failed', message: 'no review request seen' }),
      {
        signedOut: false,
        ok: false,
        say: 'Could not do that: no review request seen',
      },
    )
    assert.deepEqual(render.actionOutcome(403, { error: 'forbidden' }), { signedOut: true })
  })

  it("says the window's own sentence for the known results of pause and resume, and drops backticks from any other", () => {
    const say = (kind: string, message: string): string | undefined =>
      render.actionOutcome(200, { ok: true, result: 'done', message }, kind).say
    assert.equal(
      say(
        'pause',
        'paused: no review starts until `prowlet resume`; requests are still found and queued',
      ),
      'Paused. No review starts until you resume; requests are still found and queued.',
    )
    assert.equal(
      say('pause', 'already paused (since 3m ago); `prowlet resume` starts reviewing again'),
      'Already paused. Resume when you want reviews to start again.',
    )
    assert.equal(
      say('resume', 'resumed: reviews start again when the schedule allows'),
      'Resumed. Reviews start again when the schedule allows.',
    )
    assert.equal(say('resume', 'not paused'), 'Not paused.')
    const asked = (when: string): string | undefined =>
      say(
        'resume',
        `${when} whether the usage limit is over: reviews start if it answers; if not, PRowlet goes on waiting and keeps checking`,
      )
    const then = 'Reviews start if it answers; if not, PRowlet goes on waiting and keeps checking.'
    assert.equal(asked('Claude is asked now'), `Claude is being asked now. ${then}`)
    assert.equal(
      asked('resumed: Claude is asked now'),
      `Resumed. Claude is being asked now. ${then}`,
    )
    assert.equal(
      asked('within a minute, Claude is asked'),
      `Claude is asked within a minute. ${then}`,
    )
    assert.equal(
      asked('resumed: it is quiet hours; when they end, Claude is asked'),
      'Resumed. It is quiet hours. When they end, Claude is asked whether the usage limit is over.',
    )
    assert.equal(
      say('dismiss', 'dismissed acme/api#412 from your inbox on this Mac only'),
      'dismissed acme/api#412 from your inbox on this Mac only',
    )
    assert.equal(
      say('pause', 'something new: run `prowlet x` later'),
      'something new: run prowlet x later',
    )
    assert.equal(
      say(
        'review-again',
        'queued acme/api#412 (head bbbbbbb): it is reviewed when the next review may start',
      ),
      'queued acme/api#412 (head bbbbbbb): it is reviewed when the next review may start',
    )
    for (const kind of [undefined, 'unknown']) {
      assert.equal(render.actionOutcome(200, { ok: true, message: 'a `b` c' }, kind).say, 'a b c')
    }
    // a failure keeps its lead and loses the backticks too
    assert.equal(
      render.actionOutcome(422, { ok: false, message: 'try `prowlet resume`' }, 'resume').say,
      'Could not do that: try prowlet resume',
    )
  })

  it('treats a 503 and a dropped connection as an action that may still be running', () => {
    for (const status of [503, 0]) {
      const outcome = render.actionOutcome(status, { error: 'busy' }, 'pause')
      assert.deepEqual(outcome, {
        signedOut: false,
        ok: false,
        pending: true,
        say: 'PRowlet may still be doing that; the change shows once it is done.',
      })
    }
    assert.equal(render.actionOutcome(503, null, 'dismiss').say, render.ACTION_PENDING)
  })

  it('keeps a failure notice until the next action, and fades a success or a pending one after 15 seconds', () => {
    assert.equal(render.NOTICE_FADE_MS, 15000)
    assert.equal(
      render.noticeLifetime(render.actionOutcome(200, { ok: true, message: 'x' }, 'pause')),
      15000,
    )
    assert.equal(render.noticeLifetime(render.actionOutcome(503, null, 'pause')), 15000)
    assert.equal(
      render.noticeLifetime(render.actionOutcome(422, { ok: false, message: 'x' }, 'pause')),
      null,
    )
    assert.equal(render.noticeLifetime(render.actionOutcome(500, null, 'pause')), null)
  })

  it('wires the notice timer and the pending sentence into the page script', () => {
    const script = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(
      script,
      /showNotice\(\s*moved\(\) \? answerElsewhere\(action, outcome\.say\) : outcome\.say,\s*noticeLifetime\(outcome\),\s*outcome\.warning === true,?\s*\)/,
    )
    assert.match(script, /setTimeout\(\(\) => showNotice\(null\), lifetimeMs\)/)
    assert.match(script, /actionOutcome\(0, null, outcomeKind\(action\), action\.reason\)/)
  })

  it('takes the last message away when the next action starts, before anything is sent', () => {
    const script = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    const from = script.indexOf('async function perform(')
    const body = script.slice(from, script.indexOf('\n}\n', from))
    const cleared = body.indexOf('showNotice(null)')
    assert.ok(from > 0 && cleared > body.indexOf('gate.start()'))
    assert.ok(cleared < body.indexOf('await post('))
  })

  it('counts the screen as left from the moment the dialog opened, and moves no focus on another screen', () => {
    const script = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(script, /asked = \{ action, key, view, answers: null, at: location\.hash \}/)
    assert.match(script, /perform\(withAnswers\(action, answers\), key, at\)/)
    const from = script.indexOf('async function perform(')
    const body = script.slice(from, script.indexOf('\n}\n', from))
    const focus = body.indexOf('focusKey(')
    assert.equal(body.split('focusKey(').length, 2)
    // read again after the redraw: the owner can leave while the screen is being read
    assert.ok(body.lastIndexOf('if (!moved() &&', focus) > body.indexOf('await render('))
  })

  it('names what an answer is about when the owner went to another screen while the action ran', () => {
    const pull = { repo: 'acme/api', number: 12 }
    assert.equal(
      render.answerElsewhere(pull, 'Could not do that: the head moved.'),
      'acme/api#12: Could not do that: the head moved.',
    )
    assert.equal(render.answerElsewhere({ repo: 'acme/api' }, 'Kept.'), 'acme/api: Kept.')
    assert.equal(render.answerElsewhere({}, 'Paused.'), 'Paused.')
    for (const said of ['Queued acme/api#12.', 'acme/api#12 is queued', 'Queued acme/api#12'])
      assert.equal(render.answerElsewhere(pull, said), said)
    // a longer number or name is another pull request or repository
    assert.equal(
      render.answerElsewhere(pull, 'See acme/api#123.'),
      'acme/api#12: See acme/api#123.',
    )
    assert.equal(
      render.answerElsewhere({ repo: 'acme/api' }, 'See acme/api.js.'),
      'acme/api: See acme/api.js.',
    )
  })

  it('says one fixed sentence for an answer it cannot read, and cuts a long sentence', () => {
    for (const body of [
      null,
      {},
      'x',
      { ok: true },
      { ok: 'yes', message: 'x' },
      { ok: true, message: '' },
      { ok: true, message: 5 },
    ]) {
      assert.equal(
        render.actionOutcome(200, body).say,
        'PRowlet could not do that: its answer could not be read.',
        JSON.stringify(body),
      )
    }
    const long = render.actionOutcome(200, { ok: true, message: 'x'.repeat(900) }).say ?? ''
    assert.ok(long.length <= 403)
  })

  it('lets one action run at a time, until it finishes', () => {
    const gate = render.newActionGate()
    assert.equal(gate.busy(), false)
    assert.equal(gate.start(), true)
    assert.equal(gate.busy(), true)
    assert.equal(gate.start(), false)
    gate.release()
    assert.equal(gate.busy(), false)
    assert.equal(gate.start(), true)
  })

  it('has the dialog in the page file, with Cancel focused first and the page script wiring Esc, focus and the in-flight state', () => {
    const html = readFileSync(join(FOLDER, 'index.html'), 'utf8')
    assert.match(
      html,
      /<dialog id="confirm" aria-labelledby="confirm-title" aria-describedby="confirm-text">/,
    )
    assert.match(html, /id="confirm-no" class="pbtn" autofocus/)
    assert.match(html, /<p id="notice" class="notice" hidden><\/p>/)
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(app, /dialog\.showModal\(\)/)
    assert.match(app, /dialog\.returnValue === 'confirm'/)
    assert.match(app, /button\.disabled = busy/)
    assert.match(app, /'Content-Type': 'application\/json'/)
    // the request is built from the checked action, never from the button's own text
    assert.match(app, /actionRequest\(action\)/)
    assert.equal(/innerHTML|eval\(|new Function/.test(app), false)
  })
})

describe('a review that is queued or running', () => {
  const words = (nodes: Node[]): string => build(nodes).texts.join('|')

  it('says Queued for review, with its place in line, on the pull request screen', () => {
    const review = { state: 'queued', place: 2 }
    const pull = render.pullView(
      {
        repo: 'acme/api',
        number: 412,
        url: null,
        title: 'Add retry to the uploader',
        review,
        jobs: [],
        outcomes: [],
        notifications: [],
        activity: [],
        truncated: false,
      },
      NOW,
    )
    assert.ok(words(pull).includes('Queued for review · place 2'))
  })

  it('says why a queued review is not starting while reviews are held', () => {
    for (const [held, said] of [
      ['paused', 'Queued for review · place 2 (reviews are paused)'],
      ['usage_limit', 'Queued for review · place 2 (waiting for the usage limit to reset)'],
    ] as const) {
      assert.equal(render.reviewWords({ state: 'queued', place: 2, held }), said)
    }
  })

  it('adds the minutes left while a first review waits for its head to stand still', () => {
    assert.equal(
      render.reviewWords({ state: 'queued', place: 1, waitMinutes: 3 }),
      'Queued for review · place 1 · waiting for the head to stand still (3 min left)',
    )
    assert.equal(
      render.reviewWords({ state: 'queued', place: 1, waitMinutes: 0 }),
      'Queued for review · place 1',
    )
  })

  it('says Reviewing now while it is being reviewed, and nothing when there is no review', () => {
    assert.equal(render.reviewWords({ state: 'reviewing' }), 'Reviewing now')
    assert.equal(render.reviewWords(null), null)
    assert.equal(render.reviewWords({ state: 'queued', place: 'x' }), 'Queued for review')
  })
})

describe('the pull request screen: tabs, no draft, Copy link', () => {
  const pullDoc = (over: Record<string, unknown> = {}) => ({
    repo: 'acme/api',
    number: 412,
    url: null,
    title: 'Add retry to the uploader',
    jobs: [],
    outcomes: [],
    notifications: [{ ...item(), waiting: true }],
    activity: [],
    truncated: false,
    ...over,
  })
  const find = (nodes: Node[], match: (n: Node) => boolean): Node[] => {
    const found: Node[] = []
    const visit = (node: Node | string): void => {
      if (typeof node === 'string') return
      if (match(node)) found.push(node)
      node.children.forEach(visit)
    }
    nodes.forEach(visit)
    return found
  }

  it('draws only the fields it knows: text in a field the document does not define is never drawn', () => {
    const secret = 'THE-DRAFT-TEXT-SHOULD-NOT-BE-HERE'
    const nodes = render.pullView(
      pullDoc({ draft: secret, findings: [{ body: secret }], read: [secret] }),
      NOW,
    )
    const { texts, elements } = build(nodes)
    assert.equal(texts.join('|').includes(secret), false)
    const headings = elements.filter((e) => e.name === 'h2').map((e) => e.kids[0])
    assert.equal(headings.includes('The draft'), false)
    assert.equal(headings.includes('What was read'), false)
    assert.deepEqual(headings.slice(1), ['Why it needs you', 'Timeline'])
  })

  it('has the title and the buttons, then a real tablist of Review and Ask, then the selected tab', () => {
    const nodes = render.pullView(pullDoc(), NOW)
    const [list] = find(nodes, (n) => n.attrs['role'] === 'tablist')
    assert.ok(list)
    const tabs = find(nodes, (n) => n.attrs['role'] === 'tab')
    assert.deepEqual(
      tabs.map((n) => [n.attrs['data-tab'], n.attrs['aria-selected'], n.attrs['tabindex']]),
      [
        ['detail', 'true', '0'],
        ['ask', 'false', '-1'],
      ],
    )
    const [panelNode] = find(nodes, (n) => n.attrs['role'] === 'tabpanel')
    assert.equal(panelNode?.attrs['aria-labelledby'], 'tab-detail')
    assert.ok(tabs.every((n) => n.attrs['aria-controls'] === panelNode?.attrs['id']))
    const asked = render.pullView(pullDoc(), NOW, 'ask')
    const askTabs = find(asked, (n) => n.attrs['role'] === 'tab')
    assert.deepEqual(
      askTabs.map((n) => [n.attrs['aria-selected'], n.attrs['tabindex']]),
      [
        ['false', '-1'],
        ['true', '0'],
      ],
    )
  })

  it('draws the same title and buttons above the tabs on both tabs', () => {
    // the frame's title, then everything of the screen before the tabs
    const above = (nodes: Node[]): Node[] => {
      const screen = (nodes[1]?.children ?? []) as Node[]
      const tabs = screen.findIndex((n) => n.attrs['class'] === 'pr-tabrow')
      return [nodes[0] as Node, ...screen.slice(0, tabs)]
    }
    const detail = render.pullView(pullDoc(), NOW, 'detail')
    const ask = render.pullView(pullDoc(), NOW, 'ask')
    assert.ok(above(detail).length >= 2)
    assert.deepEqual(above(detail), above(ask))
  })

  it('shows the conversation and nothing of the Review tab on the Ask tab', () => {
    const all = build(render.pullView(pullDoc(), NOW, 'ask')).texts.join('|')
    assert.equal(all.includes('Why it needs you'), false)
    assert.equal(all.includes('next version'), false)
    const detail = build(render.pullView(pullDoc(), NOW, 'detail')).texts.join('|')
    assert.ok(detail.includes('Why it needs you'))
  })

  it('falls back to Review for a tab name it does not know', () => {
    assert.equal(render.parseTab('ask'), 'ask')
    assert.equal(render.parseTab('chat'), 'detail')
    assert.equal(render.parseTab(undefined), 'detail')
    const sel = find(
      render.pullView(pullDoc(), NOW, 'chat'),
      (n) => n.attrs['aria-selected'] === 'true',
    )
    assert.equal(sel[0]?.attrs['data-tab'], 'detail')
  })

  it('moves between tabs with the arrow keys, wraps, and ignores the rest', () => {
    assert.deepEqual(render.TABS, ['detail', 'ask'])
    assert.equal(render.nextTab('detail', 'ArrowRight'), 'ask')
    assert.equal(render.nextTab('ask', 'ArrowRight'), 'detail')
    assert.equal(render.nextTab('detail', 'ArrowLeft'), 'ask')
    assert.equal(render.nextTab('ask', 'ArrowLeft'), 'detail')
    assert.equal(render.nextTab('ask', 'Home'), 'detail')
    assert.equal(render.nextTab('detail', 'End'), 'ask')
    assert.equal(render.nextTab('detail', 'Enter'), null)
    assert.equal(render.nextTab('detail', 'ArrowDown'), null)
    assert.equal(render.nextTab('nope', 'ArrowRight'), null)
  })

  it('keeps every focusable thing of the screen keyed, tabs included, with no key twice', () => {
    for (const tab of ['detail', 'ask']) {
      const nodes = render.pullView(pullDoc(), NOW, tab)
      assert.deepEqual(render.unkeyedFocusables(nodes), [], tab)
      const keys = find(nodes, (n) => typeof n.attrs['data-key'] === 'string').map(
        (n) => n.attrs['data-key'],
      )
      assert.equal(new Set(keys).size, keys.length, keys.join(','))
      assert.ok(keys.includes('tab-detail') && keys.includes('tab-ask'))
    }
  })

  it('wraps a long title on the pull request screen instead of cutting it, and keeps it whole in the title attribute', () => {
    const long = 'a very long title '.repeat(20)
    const [title] = find(
      render.pullView(pullDoc({ title: long }), NOW),
      (n) => n.tag === 'h2' && String(n.attrs['class']).includes('pr-title'),
    )
    assert.match(String(title?.attrs['class']), /\bwrap\b/)
    assert.doesNotMatch(String(title?.attrs['class']), /\bcut\b/)
    assert.equal(title?.attrs['title'], long)
    assert.deepEqual(title?.children, [long])
  })

  it('names the pull request in the Copy link button, and builds the address only from a checked repository and number', () => {
    assert.equal(
      render.copyTarget({ repo: 'acme/api', number: '412' }),
      'https://github.com/acme/api/pull/412',
    )
    for (const bad of [
      { repo: '../x/y', number: '1' },
      { repo: 'acme/api', number: '0' },
      { repo: 'acme/api', number: '1e3' },
      { repo: 'acme/api', number: 5 },
      { repo: 5, number: '5' },
      {},
      null,
    ]) {
      assert.equal(render.copyTarget(bad), null, JSON.stringify(bad))
    }
    const [copy] = find(render.pullView(pullDoc(), NOW), (n) => n.attrs['data-copy'] === 'link')
    assert.equal(copy?.attrs['data-repo'], 'acme/api')
    assert.equal(copy?.attrs['data-number'], '412')
    const none = find(
      render.pullView(pullDoc({ repo: '../x/y' }), NOW),
      (n) => n.attrs['data-copy'] !== undefined,
    )
    assert.deepEqual(none, [])
  })

  it('says Copied when the clipboard takes the link', async () => {
    const written: string[] = []
    const result = await render.copyLink('https://github.com/acme/api/pull/412', async (text) => {
      written.push(text)
    })
    assert.deepEqual(result, { copied: true, say: 'Copied' })
    assert.deepEqual(written, ['https://github.com/acme/api/pull/412'])
  })

  it('falls back to the read-only box and says so when the clipboard refuses or is missing', async () => {
    const refused = await render.copyLink('https://github.com/acme/api/pull/412', async () => {
      throw new Error('denied')
    })
    assert.equal(refused.copied, false)
    assert.equal(refused.say, render.COPY_FAILED)
    assert.match(refused.say, /selected in the box below/)
    const missing = await render.copyLink('https://github.com/acme/api/pull/412', undefined)
    assert.deepEqual(missing, { copied: false, say: render.COPY_FAILED })
    let called = false
    const noUrl = await render.copyLink(null, async () => {
      called = true
    })
    assert.equal(noUrl.copied, false)
    assert.equal(called, false)
  })

  it('copies the findings for the author with the clipboard and says nothing was sent to GitHub', async () => {
    const written: string[] = []
    const result = await render.copyFindings('**Major: x**', async (text) => {
      written.push(text)
    })
    assert.deepEqual(result, { copied: true, say: render.COPIED_FINDINGS })
    assert.match(render.COPIED_FINDINGS, /Nothing was sent to GitHub/)
    assert.deepEqual(written, ['**Major: x**'])
  })

  it('says it could not copy the findings when the clipboard refuses or is missing, or there is no text', async () => {
    const refused = await render.copyFindings('x', async () => {
      throw new Error('denied')
    })
    assert.deepEqual(refused, { copied: false, say: render.COPY_FINDINGS_FAILED })
    assert.equal((await render.copyFindings('x', undefined)).copied, false)
    let called = false
    const none = await render.copyFindings(null, async () => {
      called = true
    })
    assert.equal(none.copied, false)
    assert.equal(called, false)
  })

  it('takes the findings to copy from the document only when it holds some', () => {
    assert.equal(render.findingsToCopy({ detail: { forAuthor: 'text' } }), 'text')
    for (const bad of [
      null,
      {},
      { detail: null },
      { detail: { forAuthor: '' } },
      { detail: { forAuthor: 5 } },
    ]) {
      assert.equal(render.findingsToCopy(bad), null, JSON.stringify(bad))
    }
  })

  it('builds a tab, copy or selected attribute only with a known value', () => {
    const built = (attrs: Record<string, unknown>) =>
      render.toDom(doc, render.h('button', attrs, 'x')) as Fake
    assert.equal(built({ 'data-tab': 'ask' }).attrs['data-tab'], 'ask')
    assert.equal(built({ 'data-tab': 'x" onclick="y' }).attrs['data-tab'], undefined)
    assert.equal(built({ 'data-copy': 'link' }).attrs['data-copy'], 'link')
    assert.equal(built({ 'data-copy': 'findings' }).attrs['data-copy'], 'findings')
    assert.equal(built({ 'data-copy': 'https://evil.example' }).attrs['data-copy'], undefined)
    assert.equal(built({ 'aria-selected': 'true' }).attrs['aria-selected'], 'true')
    assert.equal(built({ 'aria-selected': 'maybe' }).attrs['aria-selected'], undefined)
    assert.equal(built({ title: HOSTILE }).attrs['title'], HOSTILE)
  })
})

describe('the frame: top bar, sidebar, status bar and owl', () => {
  const flat = (nodes: Node[]): Node[] => {
    const out: Node[] = []
    const visit = (node: Node | string): void => {
      if (typeof node === 'string') return
      out.push(node)
      node.children.forEach(visit)
    }
    nodes.forEach(visit)
    return out
  }
  const mixed = inbox({
    home: {
      outcomes24h: { commented: 17, requested: 0, approved: 42, noFindings: 8, failed: 3 },
      repos: [
        { repo: 'acme/api', waiting: 2, finished: 1 },
        { repo: 'acme/web', waiting: 2, finished: 0 },
        { repo: 'acme/docs', waiting: 0, finished: 1 },
      ],
    },
    recentTruncated: false,
    needsYou: [
      item({ id: 1, kind: 'draft_ready', counts: { blocker: 1, major: 2 } }),
      item({ id: 2, number: 7, kind: 'draft_ready', counts: { major: 1 } }),
      item({ id: 3, number: 8, repo: 'acme/web', kind: 'draft_ready', counts: { blocker: 2 } }),
      item({ id: 4, number: 9, repo: 'acme/web', kind: 'needs_you', counts: null }),
    ],
    recent: [
      item({ id: 5, number: 20, repo: 'acme/docs', kind: 'approved' }),
      item({ id: 6, number: 21, kind: 'approved' }),
      item({ id: 7, number: 22, kind: 'posted' }),
      item({ id: 8, number: 23, kind: 'no_findings' }),
      item({ id: 9, number: 24, kind: 'failed' }),
      item({ id: 10, number: 25, kind: 'failed' }),
    ],
  })

  describe('the sidebar', () => {
    it('adds a Requested changes row to the sidebar, with its own count, only when a request finished', () => {
      const rowsOf = (data: unknown): string[] =>
        build(render.sidebarView(data))
          .elements.filter((e) => e.name === 'a')
          .map((e) => String(e.attrs['href']))
      assert.ok(!rowsOf(mixed).includes('#/posted/requested'))
      const asked = inbox({
        home: {
          outcomes24h: { commented: 17, requested: 2, approved: 42, noFindings: 8, failed: 3 },
        },
      })
      assert.ok(rowsOf(asked).includes('#/posted/requested'))
      assert.equal(render.sideCounts(asked).requested, 2)
      assert.equal(render.sideCounts(asked).commented, 17)
    })

    it('counts each row from the inbox: waiting items split by kind and blockers, the last day by its true counts, repositories by waiting items', () => {
      assert.deepEqual(render.sideCounts(mixed), {
        needsYou: 4,
        drafts: 3,
        blockers: 2,
        yourCall: 1,
        backlog: 0,
        approved: 42,
        commented: 17,
        requested: 0,
        noFindings: 8,
        failed: 3,
        repos: [
          { repo: 'acme/api', waiting: 2, finished: 1 },
          { repo: 'acme/web', waiting: 2, finished: 0 },
          { repo: 'acme/docs', waiting: 0, finished: 1 },
        ],
        reposMore: 0,
      })
    })

    it('draws the groups and rows in order, nested rows one level deeper, with the counts on the right', () => {
      const view = render.sidebarView(mixed)
      const { elements, texts } = build(view)
      assert.deepEqual(
        elements.filter((e) => e.name === 'h2').map((e) => e.kids[0]),
        ['Waiting', 'Last 24 hours', 'Repositories'],
      )
      const rows = elements.filter((e) => e.name === 'a')
      assert.deepEqual(
        rows.map((e) => e.attrs['class']),
        [
          'side-row l0',
          'side-row l1',
          'side-row l2',
          'side-row l1',
          ...Array.from({ length: 5 }, () => 'side-row l0'),
          ...Array.from({ length: 3 }, () => 'side-row l0'),
        ],
      )
      const counts = elements
        .filter((e) => e.name === 'span' && e.attrs['class'] === 'n')
        .map((e) => e.kids[0])
      assert.deepEqual(counts.slice(0, 9), ['4', '3', '2', '1', '0', '17', '42', '8', '3'])
      // a repository says what waits there now and what finished there in the last day, in words for a screen reader too
      for (const both of ['2 · 1', '2 · 0', '0 · 1']) assert.ok(texts.includes(both), both)
      assert.ok(texts.includes('2 waiting, 1 finished'))
      for (const word of ['Needs you', 'Drafts ready', 'Blockers', 'Your call', 'Approved']) {
        assert.ok(texts.includes(word), word)
      }
      assert.deepEqual(render.unkeyedFocusables(view), [])
    })

    it('says once, above the rows, what the two figures after a repository are, and cuts a long name in the middle', () => {
      const long = 'acme/a-very-long-repository-name-api'
      const view = render.sidebarView(
        inbox({
          needsYou: [item({ repo: long, number: 3 }), item({ id: 2, number: 4 })],
          recent: [],
        }),
      )
      const { elements, texts } = build(view)
      const heads = elements.filter((e) => e.name === 'h2').map((e) => e.kids[0])
      assert.equal(heads[heads.length - 1], 'Repositories')
      // the short words are seen beside the heading; the whole sentence is its title and what a screen reader hears
      assert.ok(texts.includes('waiting \u00b7 done'))
      const nodes = flat(view)
      const legendAt = nodes.findIndex((n) => n.attrs['class'] === 'side-legend')
      const firstRepoAt = nodes.findIndex((n) =>
        String(n.attrs['data-key']).startsWith('side-repo-'),
      )
      assert.ok(legendAt >= 0 && legendAt < firstRepoAt, 'the legend comes before the rows')
      assert.equal(texts.filter((t) => t.includes('finished in the last 24 hours')).length, 1)
      const shown = nodes
        .filter((n) => n.attrs['class'] === 'cut grow')
        .map((n) => n.children.join(''))
      for (const name of ['a-very-long-repository-name-api', 'api'])
        assert.ok(shown.includes(name), `${name} is named without the owner they share`)
      const row = nodes.find((n) => n.attrs['data-key'] === `side-repo-${long}`)
      assert.ok(String(row?.attrs['title']).startsWith(`${long}:`), 'the full name is in the title')
      assert.equal(row?.attrs['href'], `#/needs-you/repo/${long}`)
    })

    it('links every list row to its own screen and the repositories to what waits in them', () => {
      const links = build(render.sidebarView(mixed)).elements.filter((e) => e.name === 'a')
      const byKey = Object.fromEntries(links.map((e) => [e.attrs['data-key'], e.attrs['href']]))
      assert.deepEqual(
        {
          needs: byKey['side-needs'],
          drafts: byKey['side-drafts'],
          blockers: byKey['side-blockers'],
          call: byKey['side-call'],
          approved: byKey['side-approved'],
          changes: byKey['side-changes'],
          none: byKey['side-none'],
          failed: byKey['side-failed'],
          backlog: byKey['side-backlog'],
        },
        {
          needs: '#/needs-you',
          drafts: '#/needs-you/drafts',
          blockers: '#/needs-you/blockers',
          call: '#/needs-you/your-call',
          approved: '#/posted/approved',
          changes: '#/posted/comments',
          none: '#/posted/no-findings',
          failed: '#/posted/failed',
          backlog: '#/backlog',
        },
      )
      assert.deepEqual(
        links
          .filter((l) => String(l.attrs['data-key']).startsWith('side-repo-'))
          .map((e) => e.attrs['href']),
        ['#/needs-you/repo/acme/api', '#/needs-you/repo/acme/web', '#/needs-you/repo/acme/docs'],
      )
      assert.equal(
        links.filter((e) => e.attrs['aria-current'] !== undefined).length,
        0,
        'with no list address on screen no row claims to be the current page',
      )
    })

    it('marks the row of the list on screen as the current page, and no other', () => {
      for (const [hash, key] of [
        ['#/needs-you/blockers', 'side-blockers'],
        ['#/posted/comments', 'side-changes'],
        ['#/posted/approved', 'side-approved'],
      ] as const) {
        const current = build(render.sidebarView(mixed, hash)).elements.filter(
          (e) => e.name === 'a' && e.attrs['aria-current'] === 'page',
        )
        assert.deepEqual(
          current.map((e) => e.attrs['data-key']),
          [key],
          hash,
        )
      }
      assert.equal(
        build(render.sidebarView(mixed, '#/')).elements.filter(
          (e) => e.name === 'a' && e.attrs['aria-current'] !== undefined,
        ).length,
        0,
        'Home is not a list row',
      )
    })

    it('shows a plus on the waiting counts only, when the inbox cut the waiting list, and says so when no repository has anything', () => {
      const cut = build(
        render.sidebarView({ ...mixed, truncated: true, recentTruncated: true }),
      ).texts
      assert.ok(cut.includes('4+') && cut.includes('3+'))
      assert.ok(cut.includes('42') && !cut.includes('42+'), 'the last-day counts are true counts')
      const empty = build(render.sidebarView(inbox({ needsYou: [], recent: [] }))).texts
      assert.ok(empty.includes('Nothing in the last 24 hours.'))
      // Needs you, Backlog, Commented and Approved always stand; the others have no row with nothing in them
      assert.equal(empty.filter((t) => t === '0').length, 4)
    })

    it('lists at most the cap of repositories and names the rest in one line; a notice about PRowlet itself is no repository', () => {
      const many = Array.from({ length: render.MAX_SIDE_REPOS + 3 }, (_, i) =>
        item({ id: i + 1, repo: `acme/r${String(i).padStart(2, '0')}`, number: i + 1 }),
      )
      const view = render.sidebarView(
        inbox({ needsYou: [...many, item({ id: 99, repo: null, number: null })], recent: [] }),
      )
      const keys = flat(view)
        .map((n) => n.attrs['data-key'])
        .filter((k): k is string => typeof k === 'string' && k.startsWith('side-repo-'))
      assert.equal(keys.length, render.MAX_SIDE_REPOS)
      assert.equal(new Set(keys).size, keys.length)
      assert.ok(build(view).texts.includes('and 3 more'))
    })

    it('keeps hostile repository names in text and attributes only, and links only to the fixed screens', () => {
      const view = render.sidebarView(
        inbox({ needsYou: [item({ repo: HOSTILE, title: HOSTILE })], recent: [] }),
      )
      const { elements } = build(view)
      assert.equal(
        elements.some((e) => ['img', 'script', 'iframe', 'style'].includes(e.name)),
        false,
      )
      // a link that is not one of the page's own addresses is dropped, never kept
      for (const e of elements.filter((x) => x.name === 'a'))
        assert.ok(e.attrs['href'] === undefined || e.attrs['href'].startsWith('#/'))
    })
  })

  describe('the tabs', () => {
    const ref = (n: number, repo = 'acme/api'): Ref => ({ repo, number: n })

    it('opens a pull request once, in the order opened, and keeps the page on that tab when it is opened again', () => {
      let tabs: Ref[] = []
      tabs = render.openTab(tabs, ref(1))
      tabs = render.openTab(tabs, ref(2))
      assert.deepEqual(tabs, [ref(1), ref(2)])
      assert.equal(render.openTab(tabs, ref(1)), tabs)
    })

    it('opens a tab only for a pull request screen', () => {
      assert.deepEqual(render.tabRef(render.parseRoute('#/pull/acme/api/7')), ref(7))
      for (const hash of ['#/', '#/usage', '#/people']) {
        assert.equal(render.tabRef(render.parseRoute(hash)), null, hash)
      }
    })

    it('closes the oldest tab when the cap is passed, and never holds more than the cap', () => {
      let tabs: Ref[] = []
      for (let n = 1; n <= render.MAX_TABS + 2; n++) tabs = render.openTab(tabs, ref(n))
      assert.equal(tabs.length, render.MAX_TABS)
      assert.deepEqual(tabs[0], ref(3))
      assert.deepEqual(tabs[tabs.length - 1], ref(render.MAX_TABS + 2))
    })

    it('closing a tab that is not on screen only removes it; closing the one on screen goes to its neighbour, else Home', () => {
      const tabs = [ref(1), ref(2), ref(3)]
      assert.deepEqual(render.closeTab(tabs, ref(2), ref(3)), { tabs: [ref(1), ref(3)], go: null })
      assert.deepEqual(render.closeTab(tabs, ref(2), null), { tabs: [ref(1), ref(3)], go: null })
      assert.deepEqual(render.closeTab(tabs, ref(2), ref(2)), {
        tabs: [ref(1), ref(3)],
        go: '#/pull/acme/api/3',
      })
      assert.deepEqual(render.closeTab(tabs, ref(3), ref(3)), {
        tabs: [ref(1), ref(2)],
        go: '#/pull/acme/api/2',
      })
      assert.deepEqual(render.closeTab([ref(1)], ref(1), ref(1)), { tabs: [], go: '#/' })
      assert.deepEqual(render.closeTab(tabs, ref(9), ref(3)), { tabs, go: null })
    })

    it('shows every tab when they fit, else Home, the open tab and the next ones in order that fit whole', () => {
      const widths = [60, 140, 140, 140, 140, 140]
      assert.deepEqual(render.fitTabs(widths, 800, 2, 90), [true, true, true, true, true, true])
      assert.deepEqual(render.fitTabs(widths, 600, 1, 90), [true, true, true, true, false, false])
      // the open tab stays even when it is far down the strip
      assert.deepEqual(render.fitTabs(widths, 450, 5, 90), [true, true, false, false, false, true])
      assert.deepEqual(render.fitTabs(widths, 450, 0, 90), [true, true, true, false, false, false])
      // a tab never shows cut: the first one that does not fit ends the row
      assert.deepEqual(render.fitTabs([60, 300, 50, 50], 400, 0, 90), [true, false, false, false])
    })

    it('draws one row for each open pull request with its number and a close button, the open one marked, and nothing with none', () => {
      const view = render.tabBarView('#/pull/acme/api/2', [ref(1), ref(2)])
      const { elements, texts } = build(view)
      const links = elements.filter((e) => e.name === 'a')
      assert.deepEqual(
        links.map((e) => [e.attrs['href'], e.attrs['aria-current'] ?? null]),
        [
          ['#/pull/acme/api/1', null],
          ['#/pull/acme/api/2', 'page'],
        ],
      )
      assert.deepEqual(
        texts.filter((t) => t.startsWith('#')),
        ['#1', '#2'],
      )
      const closers = elements.filter((e) => e.name === 'button')
      assert.deepEqual(
        closers.map((e) => [e.attrs['aria-label'], e.attrs['data-repo'], e.attrs['data-number']]),
        [
          ['Close acme/api #1', 'acme/api', '1'],
          ['Close acme/api #2', 'acme/api', '2'],
        ],
      )
      assert.equal(elements.filter((e) => e.attrs['class'] === 'tab pr on').length, 1)
      assert.deepEqual(render.unkeyedFocusables(view), [])
      assert.ok(texts.includes('Open'))
      assert.ok(texts.includes('api'), 'the repository by its own name')
      assert.deepEqual(render.tabBarView('#/', []), [])
    })

    it('reads a close button only when its data names a pull request', () => {
      assert.deepEqual(render.parseClose({ repo: 'acme/api', number: '4' }), ref(4))
      for (const data of [
        null,
        {},
        { repo: 'acme/api', number: '0' },
        { repo: '../x', number: '1' },
        { repo: 'x', number: '1' },
      ]) {
        assert.equal(render.parseClose(data), null)
      }
    })

    it('skips a tab whose address would not be a link', () => {
      const view = render.tabBarView('#/', [ref(1, '../x')])
      assert.equal(build(view).elements.filter((e) => e.name === 'button').length, 0)
    })
  })

  describe('the first word of the status bar', () => {
    const fresh = { now: NOW, readAt: NOW, fullReadAt: NOW, stale: false, readFailed: false }
    const first = (over: Record<string, unknown>, needs: string | null): string => {
      const texts = build(render.statusBarView({ ...health, ...over }, { ...fresh, needs })).texts
      return texts[0] ?? ''
    }

    it("is the owl's word while something waits on you, and the service's own when it holds reviews", () => {
      assert.equal(first({}, null), 'Running')
      assert.equal(first({}, 'Needs you, reviewing'), 'Needs you, reviewing')
      assert.equal(first({ paused: { by: 'you', since: null } }, 'Needs you'), 'Paused')
    })

    it("does not repeat the owl's word from before a read that failed: it says a review runs", () => {
      const view = render.statusBarView(health, {
        ...fresh,
        readFailed: true,
        needs: 'Needs you, reviewing',
      })
      assert.equal(build(view).texts[0], 'Running')
    })
  })

  describe('the top bar buttons', () => {
    it('offers Pause while reviewing runs and Resume while it is paused, both through the confirmation action', () => {
      const pause = render.topActionsView(health)
      assert.deepEqual(
        [pause[0]?.attrs['data-action'], pause[0]?.attrs['data-key']],
        ['pause', 'action-top'],
      )
      const resume = render.topActionsView({ ...health, paused: { by: 'you', since: null } })
      assert.equal(resume[0]?.attrs['data-action'], 'resume')
      assert.deepEqual(render.topActionsView(null), [])
    })

    it('has a search button that opens the palette, and a palette dialog in the page', () => {
      const html = readFileSync(join(FOLDER, 'index.html'), 'utf8')
      assert.match(html, /id="search"[^>]*>\s*<span>Jump to a pull request<\/span>\s*<kbd>/)
      const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
      assert.match(app, /function openPalette\(\) \{/)
      assert.match(app, /searchButton\.addEventListener\('click', openPalette\)/)
      assert.match(app, /isPaletteKey\(event, \{ dialogOpen: dialog\.open \|\| palette\.open \}\)/)
      assert.match(html, /<dialog id="palette"/)
    })
  })

  describe('several reviews at once', () => {
    const bar = (over: Record<string, unknown>): string =>
      build(render.statusBarView({ ...health, ...over })).texts.join('|')

    it('counts them of the places, and says reviews once several were cut off', () => {
      const queue = { ...health.queue, reviewing: 2 }
      assert.match(bar({ places: 3, queue }), /\|2 of 3 reviewing/)
      // a number lowered while they run
      assert.doesNotMatch(bar({ places: 3, queue: { ...queue, reviewing: 4 } }), / of 3/)
      assert.doesNotMatch(bar({ queue }), / of /)
      const stopped = { service: { running: false, pid: null }, interrupted: true, queue }
      assert.match(bar({ ...stopped, places: 3 }), /stopped while reviews were running/)
      // the number may have been lowered since they started
      assert.match(bar(stopped), /stopped while reviews were running/)
      const one = { ...stopped, queue: { ...queue, reviewing: 1 } }
      assert.match(bar(one), /stopped while a review was running/)
    })

    it('adds why a queued review waits', () => {
      for (const [waits, said] of [
        ['places', 'waits for a free place'],
        ['same_pull', 'waits for its review now running'],
        ['big', 'waits for the big review now running'],
        ['own_place', 'your own, leaving one place free'],
        ['left', 'waits for a review a restart left behind'],
        ['retry', 'tries again when the reviews beside it end'],
      ]) {
        const review = { state: 'queued', place: 2, waits }
        assert.equal(render.reviewWords(review), `Queued for review · place 2 · ${said}`)
      }
      const unknown = { state: 'queued', place: 2, waits: 'constructor' }
      assert.equal(render.reviewWords(unknown), 'Queued for review · place 2')
    })
  })

  describe('the status bar', () => {
    const words = (over: Record<string, unknown>): string =>
      build(render.statusBarView({ ...health, ...over })).texts.join('|')

    it('says Running, with the queue, failures, an open usage limit and the cost in mono', () => {
      const text = words({})
      assert.equal(text, 'Running|1 reviewing|2 in line|$1.50 today')
      const cost = build(render.statusBarView(health)).elements.find((e) =>
        e.attrs['class']?.includes('sb-cost'),
      )
      assert.equal(cost?.attrs['class'], 'sb-cost mono')
    })

    it('says each hold in words and its own colour class', () => {
      const first = (over: Record<string, unknown>): [string, string | undefined] => {
        const el = build(render.statusBarView({ ...health, ...over })).elements.find((e) =>
          e.attrs['class']?.startsWith('sb-state'),
        )
        return [String((el?.kids[1] as Fake).kids[0]), el?.attrs['class']]
      }
      assert.deepEqual(first({}), ['Running', 'sb-state running'])
      assert.deepEqual(first({ paused: { by: 'you', since: null } }), ['Paused', 'sb-state paused'])
      assert.deepEqual(first({ service: { running: false, pid: null } }), [
        'Stopped',
        'sb-state stopped',
      ])
      assert.deepEqual(first({ breaker: { until: null } }), [
        'Failing in a row',
        'sb-state problem',
      ])
      assert.deepEqual(first({ adminSwitchedOff: true }), [
        'Switched off by an administrator',
        'sb-state problem',
      ])
      const limit = first({ usageLimit: { until: '2026-12-07T15:05:00.000Z' } })
      assert.match(limit[0], /^Usage limit until Dec \d, \d{1,2}:\d\d.[AP]M [A-Z]/)
      assert.equal(limit[1], 'sb-state problem')
    })

    it('shows the usage limit in the bar too, GitHub requests left only while the record holds them, and no cost when there is none', () => {
      const limited = words({ usageLimit: { until: '2026-12-07T15:05:00.000Z' } })
      assert.match(limited, /Claude usage limit until Dec \d, \d{1,2}:\d\d.[AP]M [A-Z].* or sooner/)
      assert.equal(words({}).includes('GitHub requests'), false)
      const held = words({
        reserve: {
          until: '2026-12-07T15:05:00.000Z',
          remaining: 1234,
          limit: 5000,
          budget: null,
          dry: false,
        },
      })
      assert.equal(held, 'Running|1 reviewing|2 in line|GitHub requests left: 1,234|$1.50 today')
      assert.equal(words({ today: { ...health.today, costUsd: null } }).includes('today'), false)
      assert.ok(
        words({ today: { ...health.today, partial: true } }).includes('at least $1.50 today'),
      )
    })

    it('puts Stopped before every other word, and a hold before Paused', () => {
      assert.ok(
        words({ service: { running: false, pid: null }, breaker: { until: null } }).startsWith(
          'Stopped',
        ),
      )
      assert.ok(
        words({ paused: { by: 'you', since: null }, breaker: { until: null } }).startsWith(
          'Failing in a row',
        ),
      )
    })
  })

  describe('the owl', () => {
    const state = (over: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
      render.owlState(inbox({ ...extra, health: { ...health, ...over } }))
    const quiet = { needsYou: [], counts: { needsYou: 0, superseded: 0, replaced: 0 } }

    it('names a state for each health state, the most serious first', () => {
      assert.equal(
        state({ queue: { reviewing: 0, queued: 0, backlog: 0, failed: 0 } }, quiet),
        'idle',
      )
      assert.equal(state({}, quiet), 'reviewing')
      assert.equal(state({ queue: { reviewing: 0, queued: 0, backlog: 0, failed: 0 } }), 'needs')
      assert.equal(state({}), 'needs-reviewing')
      assert.equal(state({ paused: { by: 'you', since: null } }), 'paused')
      assert.equal(state({ breaker: { until: null } }), 'problem')
      assert.equal(state({ usageLimit: { until: '2026-12-07T15:05:00.000Z' } }), 'waiting')
      assert.equal(state({ adminSwitchedOff: true }), 'problem')
      assert.equal(state({ service: { running: false, pid: null } }), 'problem')
      assert.equal(
        state({ breaker: { until: null }, paused: { by: 'you', since: null } }),
        'problem',
      )
      assert.equal(render.owlState(null), 'unknown')
    })

    it('says the state in words beside the owl, and why nothing is known before an answer', () => {
      const paused = inbox({ health: { ...health, paused: { by: 'you', since: null } } })
      assert.equal(render.owlWords(paused), 'Paused')
      const held = inbox({ health: { ...health, breaker: { until: null } } })
      assert.equal(render.owlWords(held), 'Problem')
      assert.equal(render.owlWords(inbox()), 'Needs you, reviewing')
      assert.equal(render.owlWords(null), 'Checking')
      assert.equal(render.owlWords(null, true), 'PRowlet cannot be reached')
    })

    it('stands in the corner with its menu, and the app sets its state from the inbox', () => {
      const html = readFileSync(join(FOLDER, 'index.html'), 'utf8')
      assert.match(html, /<details id="owl" class="owl-menu" data-state="unknown">\s*<summary/)
      const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
      assert.match(app, /owl\.dataset\.state = owlState\(inbox\)/)
    })
  })

  it('puts the owl above a full-page message, hidden from assistive technology', () => {
    const { elements, texts } = build(render.messageView('Open PRowlet again', 'Run prowlet open.'))
    const stage = elements.find((e) => String(e.attrs['class'] ?? '').startsWith('owl-stage'))
    assert.equal(stage?.attrs['aria-hidden'], 'true')
    assert.ok(texts.includes('Open PRowlet again'))
    assert.equal(elements.find((e) => e.name === 'h1')?.attrs['class'], 'lh')
  })
})

describe('empty titles and the wiring of app.js', () => {
  const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
  const body = (start: string): string => {
    const at = app.indexOf(start)
    assert.ok(at >= 0, start)
    return app.slice(at, app.indexOf('\n}\n', at))
  }

  it('falls back to the repository and number when a title is empty: Home rows and the pull request heading', () => {
    const home = build(
      render.homeView(
        inbox({
          needsYou: [item({ title: '' })],
        }),
        NOW,
      ),
    )
    const titles = home.elements
      .filter((e) => e.attrs['class'] === 'row-title cut')
      .map((e) => e.kids[0] as Fake)
    assert.deepEqual(
      titles.map((e) => [e.kids[0], e.attrs['title']]),
      [['acme/api#412', 'acme/api#412']],
    )
    const finished = build(
      render.homeView(
        inbox({
          home: {
            outcomes24h: { commented: 0, approved: 1, noFindings: 0, failed: 0 },
            finished: {
              approved: [item({ id: 2, kind: 'approved', number: 9, title: '' })],
              commented: [],
              noFindings: [],
              failed: [],
            },
          },
        }),
        NOW,
        { list: 'approved', open: null },
      ),
    )
    assert.ok(finished.texts.includes('acme/api#9'))
    const pull = render.pullView(
      {
        repo: 'acme/api',
        number: 412,
        url: null,
        title: '',
        jobs: [],
        outcomes: [],
        notifications: [{ ...item(), waiting: true }],
        activity: [],
        truncated: false,
      },
      NOW,
    )
    const h1 = build(pull).elements.find((e) => e.name === 'h1')
    assert.equal((h1?.kids[0] as Fake).attrs['title'], 'acme/api #412')
  })

  it('draws a small error in the frame when the inbox could not be read', () => {
    assert.match(build(render.frameErrorView()).texts.join(''), /Could not read the lists/)
    assert.deepEqual(render.unkeyedFocusables(render.frameErrorView()), [])
    assert.match(body('async function load('), /Promise\.allSettled/)
    assert.match(
      body('async function load('),
      /inbox\.status === 'fulfilled' \? inbox\.value : null/,
    )
    assert.match(body('function drawFrame('), /inbox === null/)
  })

  it('draws a pull request screen only from its own address: navigation clears the data, and the tab is decided after the load', () => {
    assert.match(body('async function navigate('), /last = null/)
    assert.equal(/tab = 'detail'/.test(body('async function navigate(')), false)
    const r = body('async function render(')
    assert.match(r, /const hash = location\.hash\s+const route = parseRoute\(hash\)/)
    assert.match(r, /tab = tabAfterLoad\(last, hash, tab\)/)
    assert.match(r, /last = loadedScreen\(route, data, hash\)/)
    assert.ok(
      r.indexOf('tabAfterLoad(') < r.indexOf('last = loadedScreen('),
      'the tab is decided from the old last',
    )
    assert.match(body('function selectTab('), /canSelectTab\(last, location\.hash, tab, name\)/)
  })

  it('decides the tab after a load and whether one may be chosen, as plain functions', () => {
    const route = { name: 'pull', title: 't', api: 'a' }
    const loaded = render.loadedScreen(route, { x: 1 }, '#/pull/a/b/1')
    assert.deepEqual(loaded, { route, data: { x: 1 }, hash: '#/pull/a/b/1' })
    assert.equal(render.tabAfterLoad(null, '#/pull/a/b/1', 'ask'), 'detail')
    assert.equal(render.tabAfterLoad(loaded, '#/pull/a/b/2', 'ask'), 'detail')
    assert.equal(render.tabAfterLoad(loaded, '#/pull/a/b/1', 'ask'), 'ask')
    assert.equal(render.canSelectTab(loaded, '#/pull/a/b/1', 'detail', 'ask'), true)
    assert.equal(render.canSelectTab(loaded, '#/pull/a/b/1', 'ask', 'ask'), false)
    assert.equal(render.canSelectTab(null, '#/pull/a/b/1', 'detail', 'ask'), false)
    assert.equal(render.canSelectTab(loaded, '#/pull/a/b/2', 'detail', 'ask'), false)
    const home = render.loadedScreen({ name: 'home', title: 'Home', api: 'x' }, {}, '#/')
    assert.equal(render.canSelectTab(home, '#/', 'detail', 'ask'), false)
  })

  it('Copy link: shows the box with the address, focuses and selects it, and ignores a late answer for another address', () => {
    const copy = body('async function copy(')
    assert.match(copy, /copyField\.hidden = result\.copied \|\| url === null/)
    assert.match(copy, /copyField\.value = url/)
    assert.match(copy, /copyField\.focus\(\)/)
    assert.match(copy, /copyField\.select\(\)/)
    assert.match(copy, /showNotice\(result\.say/)
    assert.match(copy, /const focusWas = document\.activeElement\s+const url/)
    assert.match(copy, /document\.activeElement === focusWas\) copyField\.focus\(\)/)
    assert.match(copy, /location\.hash !== at \|\| !signedIn\) return/)
  })

  it('tabs: a click or an arrow key selects through selectTab and moves focus only when it switched; a key with a modifier does nothing', () => {
    assert.match(app, /event\.ctrlKey \|\| event\.metaKey \|\| event\.altKey \|\| event\.shiftKey/)
    assert.ok(
      app.indexOf('event.ctrlKey') < app.indexOf('nextTab(parseTab(target.dataset.tab)'),
      'the modifier check comes before the key is read',
    )
    assert.match(app, /if \(selectTab\(next\)\) focusKey\(`tab-\$\{next\}`\)/)
    assert.match(app, /selectTab\(parseTab\(tabButton\.dataset\.tab\)\)/)
    assert.match(body('function selectTab('), /VIEWS\.pull\(last\.data, now\)/)
  })

  it('a redraw of a frame region puts focus back on the same key, else on a fallback', () => {
    const redraw = body('function redraw(')
    assert.match(redraw, /container\.contains\(focused\)/)
    assert.match(redraw, /data-key="\$\{CSS\.escape\(key\)\}"/)
    assert.match(redraw, /\(target \?\? fallback\(\)\)\?\.focus\(\)/)
  })
})

describe('focus on the page heading', () => {
  it('moves focus to the page heading on a later navigation, never on the first load', () => {
    const focus = render.newNavigationFocus()
    assert.equal(focus.next(), false)
    assert.equal(focus.next(), true)
    assert.equal(focus.next(), true)
    assert.equal(render.newNavigationFocus().next(), false)
  })

  it('asks the first navigation of the page script for no focus move, and later ones for one', () => {
    const script = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(script, /render\(\{ moveFocus: navigation\.next\(\), manual: false \}\)/)
  })
})

describe('what each state says, in words (the case map in src/window/README.md)', () => {
  const T0 = Date.parse('2026-12-07T15:05:00.000Z')
  const said = (nodes: Node[]): string => build(nodes).texts.join('|')
  const usageDoc = (over: Record<string, unknown> = {}) => ({
    windowDays: 30,
    daily: [],
    passes: [],
    totals: { today: t(), last7Days: t(), last30Days: t() },
    attempts: [],
    truncated: false,
    ...over,
  })
  const pullDoc = (over: Record<string, unknown> = {}) => ({
    repo: 'acme/api',
    number: 412,
    url: null,
    title: 'T',
    review: null,
    jobs: [],
    outcomes: [],
    notifications: [],
    activity: [],
    truncated: false,
    ...over,
  })

  it('counts the tries of a period in the singular and the plural, when there are more than reviews', () => {
    const today = (n: number): string => {
      const view = render.usageView(
        usageDoc({ totals: { ...usageDoc().totals, today: t({ attempts: n }) } }),
        NOW,
      )
      const cell = build(view).elements.find((e) => e.attrs['class'] === 'strip-cell')
      return String(cell?.attrs['title'])
    }
    assert.equal(
      today(1),
      'Since the start of your day. 1 try in all. Tokens are what Claude wrote.',
    )
    assert.equal(
      today(2),
      'Since the start of your day. 2 tries in all. Tokens are what Claude wrote.',
    )
    assert.equal(today(0), 'Since the start of your day.')
  })

  it('says what an empty Usage and an empty Activity are', () => {
    assert.ok(said(render.usageView(usageDoc(), NOW)).includes('No review has run in this period.'))
    assert.ok(
      said(render.activityView({ activity: [], truncated: false }, NOW)).includes(
        'Nothing has happened yet.',
      ),
    )
  })

  it('says these are the newest when a cap cut Activity or Usage, and only then', () => {
    const attempt = {
      at: ago(1000),
      repo: 'acme/api',
      number: 2,
      attempt: 1,
      outcome: 'done',
      totals: t(),
    }
    const act = { id: 1, at: ago(1000), repo: null, number: null, headSha: null, detail: 'x' }
    assert.match(
      said(render.activityView({ activity: [act], truncated: true }, NOW)),
      /These are the newest 1 entries\./,
    )
    assert.doesNotMatch(
      said(render.activityView({ activity: [act], truncated: false }, NOW)),
      /These are the newest/,
    )
    const usage = said(render.usageView(usageDoc({ attempts: [attempt], truncated: true }), NOW))
    assert.ok(usage.includes('These are the newest 1. The figures above count all of them.'))
    assert.ok(
      !said(render.usageView(usageDoc({ attempts: [attempt] }), NOW)).includes(
        'These are the newest',
      ),
    )
  })

  it('says that items were replaced by a newer commit or review, and nothing when none were or only repeats were dropped', () => {
    const one = said(
      render.homeView(inbox({ counts: { needsYou: 1, superseded: 1, replaced: 1 } }), NOW),
    )
    assert.ok(
      one.includes(
        '1 older item was replaced by a newer commit or a newer review, so it is no longer listed.',
      ),
    )
    const many = said(
      render.homeView(inbox({ counts: { needsYou: 1, superseded: 3, replaced: 3 } }), NOW),
    )
    assert.ok(
      many.includes(
        '3 older items were replaced by a newer commit or a newer review, so they are no longer listed.',
      ),
    )
    assert.ok(!said(render.homeView(inbox(), NOW)).includes('replaced by a newer'))
    const repeatsOnly = said(
      render.homeView(inbox({ counts: { needsYou: 1, superseded: 2, replaced: 0 } }), NOW),
    )
    assert.ok(
      !repeatsOnly.includes('replaced by a newer'),
      'a condition raised twice is not a replacement',
    )
  })

  it('says the Home list is cut at 1000 waiting items', () => {
    assert.ok(
      said(render.homeView(inbox({ truncated: true }), NOW)).includes(
        'Only the newest 1,000 that wait on you are read, so older ones are not here.',
      ),
    )
  })

  it('names one hold in the alert, the first of: administrator, breaker, usage limit (with its zone), pause, rate limit, GitHub reserve', () => {
    const until = ago(-3_600_000)
    const all = {
      adminSwitchedOff: true,
      breaker: { until: null },
      usageLimit: { until },
      paused: { by: 'you', since: null },
      throttle: { until },
      reserve: { until },
    }
    const alertText = (over: Record<string, unknown>): string =>
      said(render.homeView(inbox({ needsYou: [], health: { ...health, ...over } }), NOW))
    const ordered: [string, string][] = [
      ['adminSwitchedOff', 'Claude is switched off for this account.'],
      ['breaker', 'Reviews failed several times in a row'],
      ['usageLimit', render.limitEnd(until)],
      ['paused', 'Reviewing is paused.'],
      ['throttle', 'Reviews are waiting out a rate limit.'],
      ['reserve', 'Reviews and background checks are waiting for GitHub requests.'],
    ]
    let remaining: Record<string, unknown> = { ...all }
    for (const [key, words] of ordered) {
      assert.ok(alertText(remaining).includes(words), `${key}: ${words}`)
      remaining = Object.fromEntries(Object.entries(remaining).filter(([k]) => k !== key))
    }
    assert.equal(
      build(render.homeView(inbox({ needsYou: [] }), NOW)).elements.some(
        (e) => e.attrs['class'] === 'alert',
      ),
      false,
    )
  })

  it("names the time zone of an absolute time, so a browser zone that differs from the owner's is visible", () => {
    const iso = '2026-12-09T17:00:00.000Z'
    assert.match(
      render.absoluteTime(iso, { zone: 'America/Los_Angeles', withZoneName: true }),
      /9:00.AM PST$/,
    )
    assert.match(
      render.absoluteTime(iso, { zone: 'Asia/Kolkata', withZoneName: true }),
      /10:30.PM GMT\+5:30$/,
    )
    assert.doesNotMatch(render.absoluteTime(iso, { zone: 'America/Los_Angeles' }), /PST/)
  })

  it('says a review is queued with its place, held, or running, and nothing otherwise', () => {
    assert.equal(render.reviewWords(null), null)
    assert.equal(render.reviewWords({ state: 'reviewing' }), 'Reviewing now')
    assert.equal(
      render.reviewWords({ state: 'queued', place: 2, held: null }),
      'Queued for review · place 2',
    )
    assert.equal(
      render.reviewWords({ state: 'queued', place: null, held: null }),
      'Queued for review',
    )
    assert.equal(
      render.reviewWords({ state: 'queued', place: 1, held: 'paused' }),
      'Queued for review · place 1 (reviews are paused)',
    )
    assert.equal(
      render.reviewWords({ state: 'queued', place: 1, held: 'usage_limit' }),
      'Queued for review · place 1 (waiting for the usage limit to reset)',
    )
  })

  it('words every job state on the pull request page', () => {
    const states: [string, string][] = [
      ['queued', 'Waiting in the queue'],
      ['backlog', 'In the backlog'],
      ['reviewing', 'Reviewing now'],
      ['done', 'Finished'],
      ['failed', 'Failed'],
      ['superseded', 'Replaced by a newer commit'],
      ['dropped', 'Dropped'],
    ]
    const text = said(
      render.pullView(
        pullDoc({
          jobs: states.map(([state], id) => ({
            id,
            state,
            headSha: 'a'.repeat(40),
            at: ago(1000),
          })),
        }),
        NOW,
      ),
    )
    for (const [, words] of states) assert.ok(text.includes(`${words} · commit aaaaaaa`), words)
  })

  it('says nothing waits on the owner here, and offers no Dismiss then', () => {
    const doc = pullDoc({ notifications: [{ ...item({ kind: 'approved' }), waiting: false }] })
    const view = render.pullView(doc, NOW)
    assert.ok(said(view).includes('Nothing is waiting on you here.'))
    assert.deepEqual(
      build(view).elements.filter((e) => e.attrs['data-action'] === 'dismiss'),
      [],
    )
  })

  it('shows a reminder only in the timeline on the pull request page', () => {
    const view = render.pullView(
      pullDoc({ notifications: [{ ...item({ kind: 'reminder', why: null }), waiting: false }] }),
      NOW,
    )
    const text = said(view)
    const notices = text.indexOf('Timeline')
    assert.ok(notices >= 0, 'the page has a Timeline')
    assert.ok(text.indexOf('Reminder') > notices, 'the reminder is listed in the Timeline')
    assert.ok(!text.includes('Needs you'), 'there is no Needs you section for it')
    assert.deepEqual(
      build(view).elements.filter((e) => e.attrs['data-action'] === 'dismiss'),
      [],
      'no Dismiss is offered for it',
    )
  })

  it('says "Older records are not shown." on a pull request page only when its own records were cut', () => {
    const base = { jobs: [{ id: 1, state: 'done', headSha: 'a'.repeat(40), at: ago(1) }] }
    assert.ok(
      said(render.pullView(pullDoc({ ...base, truncated: true }), NOW)).includes(
        'Older records are not shown.',
      ),
    )
    assert.ok(!said(render.pullView(pullDoc(base), NOW)).includes('Older records'))
  })

  it('words a reply with an error apart from a service that cannot be reached', () => {
    const lost = render.refreshFailed(render.newRefreshState(), T0)
    assert.match(
      render.bannerText(lost.state, 'UTC') ?? '',
      /^Could not reach PRowlet since 3:05.PM\. If it does not come back, run prowlet status in a terminal\.$/,
    )
    const answered = render.refreshFailed(render.newRefreshState(), T0, { answered: true })
    assert.match(
      render.bannerText(answered.state, 'UTC') ?? '',
      /^PRowlet answered with an error since 3:05.PM\./,
    )
    assert.match(answered.say[0] ?? '', /answered with an error/)
    assert.doesNotMatch(answered.say[0] ?? '', /Could not reach/)
    const back = render.refreshSucceeded(
      answered.state,
      { name: 'home', title: 'Home' },
      inbox(),
      T0 + 1000,
    )
    assert.equal(render.bannerText(back.state), null)
    assert.equal(back.state.failedAnswered, false)
  })

  it('gives the alert one Resume button only while reviewing is paused', () => {
    const keyOf = (paused: boolean): unknown =>
      build(
        render.homeView(
          inbox({
            needsYou: [],
            health: { ...health, paused: paused ? { by: 'you', since: null } : null },
          }),
          NOW,
        ),
      ).elements.find((e) => e.attrs['data-action'] !== undefined)?.attrs['data-key']
    assert.equal(keyOf(false), undefined)
    assert.equal(keyOf(true), render.ALERT_BUTTON_KEY)
  })

  describe('which failures are "could not reach"', () => {
    type Reply = { status: number; ok: boolean; json(): Promise<unknown> }
    const reply = (status: number, json: () => Promise<unknown>): Reply => ({
      status,
      ok: status >= 200 && status < 300,
      json,
    })
    const failure = async (fetchFn: () => Promise<Reply>): Promise<unknown> => {
      try {
        await render.fetchJson(fetchFn, '/api/inbox')
      } catch (error) {
        return error
      }
      return undefined
    }

    it('counts only a fetch that rejects as unreachable', async () => {
      const error = await failure(() => Promise.reject(new TypeError('fetch failed')))
      assert.ok(error instanceof render.Unreachable)
      assert.equal(render.answeredBadly(error), false)
    })

    it('counts a status that is not ok as an answer', async () => {
      const error = await failure(() => Promise.resolve(reply(500, () => Promise.resolve({}))))
      assert.ok(error instanceof Error && !(error instanceof render.Unreachable))
      assert.equal(render.answeredBadly(error), true)
    })

    it('counts a 200 with a body that is not JSON as an answer', async () => {
      const error = await failure(() =>
        Promise.resolve(reply(200, () => Promise.reject(new SyntaxError('Unexpected token')))),
      )
      assert.ok(error instanceof SyntaxError)
      assert.equal(render.answeredBadly(error), true)
    })

    it('counts a 200 that the page then cannot draw as an answer', async () => {
      const data = await render.fetchJson(
        () => Promise.resolve(reply(200, () => Promise.resolve({ unexpected: true }))),
        '/api/inbox',
      )
      let thrown: unknown
      try {
        render.homeView(data, NOW)
      } catch (error) {
        thrown = error
      }
      assert.ok(thrown instanceof TypeError, 'the view cannot draw the wrong shape')
      assert.equal(render.answeredBadly(thrown), true)
    })

    it('stops the window only on a 403, and returns the JSON otherwise', async () => {
      const refused = await failure(() => Promise.resolve(reply(403, () => Promise.resolve({}))))
      assert.ok(refused instanceof render.NeedsOpen)
      const body = await render.fetchJson(
        () => Promise.resolve(reply(200, () => Promise.resolve({ ok: 1 }))),
        '/api/inbox',
      )
      assert.deepEqual(body, { ok: 1 })
    })

    it('is wired: app.js classes the failure with the helper', () => {
      const script = readFileSync(join(FOLDER, 'app.js'), 'utf8')
      assert.match(script, /answered: answeredBadly\(error\)/)
    })
  })
})

describe('the palette shortcut', () => {
  const key = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    key: 'k',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    target: { tagName: 'BODY', isContentEditable: false },
    ...over,
  })

  it('takes Command+K on a Mac and Ctrl+K elsewhere, in either case of the letter', () => {
    assert.equal(render.isPaletteKey(key({ metaKey: true }), { mac: true }), true)
    assert.equal(render.isPaletteKey(key({ metaKey: true, key: 'K' }), { mac: true }), true)
    assert.equal(render.isPaletteKey(key({ ctrlKey: true }), { mac: false }), true)
    assert.equal(render.isPaletteKey(key({ ctrlKey: true }), { mac: true }), false)
    assert.equal(render.isPaletteKey(key({ metaKey: true }), { mac: false }), false)
    assert.equal(render.isPaletteKey(key(), { mac: true }), false, 'K alone')
    assert.equal(render.isPaletteKey(key({ metaKey: true, key: 'j' }), { mac: true }), false)
  })

  it('knows the shortcut wherever it is typed, so the open palette can keep it from the browser', () => {
    const inInput = key({ metaKey: true, target: { tagName: 'INPUT', isContentEditable: false } })
    assert.equal(render.isPaletteShortcut(inInput, { mac: true }), true)
    assert.equal(render.isPaletteKey(inInput, { mac: true }), false)
    assert.equal(render.isPaletteShortcut(key({ ctrlKey: true }), { mac: true }), false)
    assert.equal(
      render.isPaletteShortcut(key({ metaKey: true, altKey: true }), { mac: true }),
      false,
    )
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(
      app,
      /paletteInput\.addEventListener\('keydown', \(event\) => \{[^}]*isPaletteShortcut\(event\)/s,
    )
  })

  it('refuses Alt or Shift, and an open dialog', () => {
    for (const held of [{ altKey: true }, { shiftKey: true }]) {
      assert.equal(render.isPaletteKey(key({ metaKey: true, ...held }), { mac: true }), false)
      assert.equal(render.isPaletteKey(key({ ctrlKey: true, ...held }), { mac: false }), false)
    }
    assert.equal(
      render.isPaletteKey(key({ metaKey: true }), { mac: true, dialogOpen: true }),
      false,
    )
  })

  it('refuses a key typed into an input, a textarea, a select or editable text', () => {
    for (const target of [
      { tagName: 'INPUT', isContentEditable: false },
      { tagName: 'TEXTAREA', isContentEditable: false },
      { tagName: 'SELECT', isContentEditable: false },
      { tagName: 'DIV', isContentEditable: true },
    ]) {
      assert.equal(render.isPaletteKey(key({ metaKey: true, target }), { mac: true }), false)
    }
    assert.equal(
      render.isPaletteKey(key({ metaKey: true, target: { tagName: 'BUTTON' } }), { mac: true }),
      true,
    )
  })
})

describe('the frame as built', () => {
  const sidebar = (over: Record<string, unknown> = {}) =>
    build(render.sidebarView({ ...inbox({ recentTruncated: false }), ...over }))

  it('puts a plus on every waiting count and every repository count when the waiting list was cut', () => {
    const waiting = [
      item({ id: 1, kind: 'draft_ready', counts: { blocker: 1 } }),
      item({ id: 2, number: 8, kind: 'needs_you', counts: null }),
    ]
    const texts = sidebar({
      truncated: true,
      needsYou: waiting,
      recent: [],
      home: homeFor(waiting),
    }).texts
    for (const count of ['2+', '1+']) assert.ok(texts.includes(count), count)
    assert.equal(texts.filter((t) => t === '2+').length, 1, 'Needs you')
    assert.ok(texts.includes('2+ · 0'), 'the repository: waiting (cut) and finished (a true count)')
    assert.equal(texts.filter((t) => t === '1+').length, 3, 'Drafts ready, Blockers, Your call')
    assert.equal(
      texts.some((t) => t === '2' || t === '1'),
      false,
      'no exact waiting count',
    )
    assert.ok(sidebar({ truncated: false }).texts.includes('0'))
    assert.equal(
      sidebar({ truncated: false, needsYou: [item()], recent: [] }).texts.includes('1+'),
      false,
    )
  })

  it('gives each row its coloured marker, none to a repository, and never hides the words', () => {
    // something in every list, so every row stands
    const waiting = [
      item({ id: 1, kind: 'draft_ready', counts: { blocker: 1 } }),
      item({ id: 3, number: 8, kind: 'needs_you', counts: null }),
    ]
    const { elements } = sidebar({
      needsYou: waiting,
      home: homeFor(waiting, {
        outcomes24h: { commented: 1, requested: 0, approved: 1, noFindings: 1, failed: 1 },
      }),
    })
    const rows = elements.filter((e) => e.name === 'a')
    const marker = (row: Fake): string | null => {
      const mk = row.kids.find(
        (k): k is Fake => typeof k !== 'string' && /^(mk|si) /.test(k.attrs['class'] ?? ''),
      )
      return mk === undefined ? null : `${mk.attrs['class']}|${mk.attrs['aria-hidden']}`
    }
    const byKey = (key: string): Fake => rows.find((r) => r.attrs['data-key'] === key) as Fake
    assert.deepEqual(
      [
        'side-needs',
        'side-drafts',
        'side-blockers',
        'side-call',
        'side-backlog',
        'side-approved',
        'side-changes',
        'side-none',
        'side-failed',
      ].map((key) => marker(byKey(key))?.split(' ')[1]?.split('|')[0]),
      ['amber', 'green', 'coral', 'amber', 'clay', 'green', 'light', 'grey', 'coral'],
    )
    // a top row shows its icon, a nested row a small square: both in the list's colour and hidden from readers
    assert.equal(marker(byKey('side-needs')), 'si amber|true')
    assert.equal(marker(byKey('side-drafts')), 'mk green|true')
    assert.equal(
      marker(rows.find((r) => String(r.attrs['data-key']).startsWith('side-repo-')) as Fake),
      null,
    )
    const repoWords = rows
      .find((r) => String(r.attrs['data-key']).startsWith('side-repo-'))
      ?.kids.find(
        (k): k is Fake => typeof k !== 'string' && k.attrs['class']?.includes('grow') === true,
      )
    assert.equal(
      repoWords?.attrs['class'],
      'cut grow',
      'repository names are in the interface font',
    )
  })

  describe('the stylesheet', () => {
    const css = pageCss(FOLDER)
    const root = /:root\s*\{([^]*?)\n\}/.exec(css)?.[1] ?? ''
    const token = (name: string): string | undefined =>
      new RegExp(`${name}:\\s*([^;]+);`).exec(root)?.[1]?.trim()
    const media = /@media \(max-width: 899px\) \{([^]*?)\n\}\n/.exec(css)?.[1] ?? ''

    it('defines the tokens the frame is laid out with', () => {
      assert.equal(token('--topbar-height'), '52px')
      assert.equal(token('--sidebar-width'), '216px')
      assert.equal(token('--accent'), '#5fe08c')
      assert.match(token('--font-sans') ?? '', /^'Inter',/)
      assert.match(token('--font-mono') ?? '', /^'JetBrains Mono',/)
      assert.equal(token('--hov'), undefined, 'the unused alias is gone')
    })

    it('loads every font from a path the window serves, at the weights it bundles', () => {
      const faces = [...css.matchAll(/@font-face \{([^}]*)\}/g)].map((m) => m[1] ?? '')
      const used = faces.map((face) => ({
        family: /font-family: '([^']+)'/.exec(face)?.[1],
        weight: /font-weight: (\d+)/.exec(face)?.[1],
        url: /url\('([^']+)'\)/.exec(face)?.[1],
      }))
      assert.deepEqual(
        used.map((u) => `${u.family} ${u.weight}`),
        [
          'Inter 400',
          'Inter 500',
          'Inter 600',
          'Inter 700',
          'JetBrains Mono 400',
          'JetBrains Mono 500',
          'JetBrains Mono 700',
        ],
      )
      const served = new Set(FONT_FILES.map((f) => `/${f}`))
      for (const u of used) {
        assert.ok(served.has(u.url ?? ''), `${u.url} is served`)
        assert.equal(existsSync(join(FOLDER, (u.url ?? '').slice(1))), true, `${u.url} exists`)
      }
      // a reference to a shape in the page itself (the owl's mask) loads nothing
      const inPage = [...css.matchAll(/url\(#/g)].length
      assert.equal(
        [...css.matchAll(/url\(/g)].length,
        used.length + inPage,
        'no other url() than the fonts and the owl mask',
      )
      assert.deepEqual([...used.map((u) => u.url)].sort(), [...served].sort())
    })

    it('puts the sidebar above the content as one row below 900 px, its lists behind a button, and keeps the usage limit and the cost', () => {
      // one column, the side menu's row and then the content in the room left
      assert.match(
        media,
        /\.shell \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\);\s*grid-template-rows: auto minmax\(0, 1fr\);/,
      )
      assert.match(media, /\.side \{[^}]*flex-direction: row;/)
      assert.match(media, /#side-lists \{\s*display: none;/)
      assert.match(media, /\.side\.lists-open #side-lists \{[^}]*position: absolute;/)
      // the frame stays the height of the window: the page itself never scrolls
      assert.doesNotMatch(media, /height: auto;\s*min-height: 100vh;/)
      assert.match(media, /\.sb-seg\.q \{\s*display: none;/)
      assert.match(media, /\.statusbar \{\s*flex-wrap: wrap;/)
      assert.equal(/\.sb-cost|\.sb-usage/.test(media), false)
      const segs = build(render.statusBarView(health)).elements.filter((e) =>
        e.attrs['class']?.startsWith('sb-seg'),
      )
      assert.deepEqual(
        segs.map((e) => [e.kids[0], e.attrs['class']]),
        [
          ['1 reviewing', 'sb-seg q'],
          ['2 in line', 'sb-seg q'],
        ],
      )
    })

    it('keeps the tab focus ring inside the tab and lets the tab bar scroll when narrow', () => {
      assert.match(
        css,
        /\.tab a:focus-visible,\s*a\.tab:focus-visible,\s*\.tab-x:focus-visible \{\s*outline-offset: -2px;/,
      )
      assert.match(media, /\.tabbar \{[^}]*overflow-x: auto;/)
    })

    it('gives a row menu button (a summary), like every other control, the focus ring, and keeps the tabs whole while the bar scrolls', () => {
      assert.match(css, /summary:focus-visible,[\s\S]*?\{\s*outline: 2px solid var\(--accent\);/)
      assert.match(css, /\.tabbar \{[^}]*overflow-x: auto;/)
      assert.match(css, /\.tab \{[^}]*flex: 0 0 auto;/)
    })

    it('does not hide the focus ring after a script moves focus to the page or its heading', () => {
      assert.equal(/main:focus\s*\{/.test(css), false)
      assert.equal(/h1:focus\s*\{/.test(css), false)
    })

    it('draws the active sidebar item as an inset pill and the side menu at its width', () => {
      assert.match(
        css,
        /\.side nav\[aria-label='Screens'\] a\[aria-current='page'\],\s*a\.side-row\[aria-current='page'\] \{\s*box-shadow:/,
      )
      assert.equal(/inset 2px 0 0/.test(css), false, 'no left bar')
      assert.match(css, /\.side-row \{[^}]*border-radius/)
      assert.match(css, /\.side \{[^}]*width: var\(--sidebar-width\);/)
    })

    it('has a reduced-motion rule that no other rule can outrank, so nothing can move', () => {
      const own = readFileSync(join(FOLDER, 'window.css'), 'utf8')
      const reduced = own.lastIndexOf('@media (prefers-reduced-motion: reduce)')
      assert.ok(reduced > 0)
      assert.match(
        own.slice(reduced).trim(),
        /^@media \(prefers-reduced-motion: reduce\) \{\s*\*,\s*\*::before,\s*\*::after \{[^}]*animation: none !important;[^}]*\}\s*\}$/,
      )
      // Only an !important of its own could win over that rule, whichever sheet it is in.
      assert.equal(
        css.replace(own.slice(reduced), '').match(/(animation|transition)[^;{}]*!important/g),
        null,
      )
    })
  })

  describe('the removed Menu overlay', () => {
    it('is in no page file', () => {
      for (const name of ['index.html', 'window.css', 'app.js', 'render.js']) {
        const text = readFileSync(join(FOLDER, name), 'utf8')
        for (const gone of ['side-toggle', 'data-side-open', 'escapeAction'])
          assert.equal(text.includes(gone), false, `${name} has ${gone}`)
      }
      assert.equal('escapeAction' in render, false)
    })
  })

  describe('the wiring in app.js', () => {
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')

    it('draws the owl from the inbox on every frame, and from nothing when the inbox could not be read', () => {
      assert.match(
        app,
        /function drawOwl\(inbox, unreachable = false\) \{\s*owl\.dataset\.state = owlState\(inbox\)\s*owlWord\.textContent = owlWords\(inbox, unreachable\)/,
      )
      assert.match(app, /drawOwl\(null, true\)/)
      assert.match(app, /drawOwl\(inbox\)/)
    })

    it('opens a tab for the pull request on screen, and closes one through its button', () => {
      assert.match(
        app,
        /const ref = tabRef\(route\)\s*if \(ref !== null\) tabs = openTab\(tabs, ref\)/,
      )
      assert.match(
        app,
        /const result = closeTab\(tabs, ref, tabRef\(parseRoute\(location\.hash\)\)\)\s*tabs = result\.tabs/,
      )
      assert.match(app, /closest\('button\.tab-x'\)/)
      assert.match(app, /if \(result\.go !== null\) location\.hash = result\.go/)
      assert.match(app, /redraw\(tabbar, tabBarView\(location\.hash, tabs\)/)
    })
  })
})

describe('a page from before an upgrade', () => {
  const T = Date.parse('2026-12-07T15:05:00.000Z')
  /** A session store as the browser's: what one tab keeps across its own reloads. */
  const session = (): {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
  } => {
    const kept = new Map<string, string>()
    return {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
    }
  }

  it('reads the running version from a pulse; a pulse without one says nothing', () => {
    assert.equal(render.pulseApp({ mark: 'm', health: {}, app: '1.2.3' }), '1.2.3')
    for (const body of [null, 'x', {}, { app: 4 }, { app: '' }, { app: 'v'.repeat(65) }])
      assert.equal(render.pulseApp(body), null, JSON.stringify(body))
  })

  it('reloads once for a new version, however often it is heard again', () => {
    const storage = session()
    const claim = (version: string, at: number): boolean =>
      render.claimReload(() => storage, version, at)
    assert.equal(claim('2.0.0', T), true)
    for (let n = 1; n <= 5; n++)
      assert.equal(claim('2.0.0', T + n * 10 * render.RELOAD_GAP_MS), false)
    assert.equal(claim('3.0.0', T + 100 * render.RELOAD_GAP_MS), true)
  })

  it('cannot loop: versions that alternate reload once each, and new ones are a gap apart', () => {
    const storage = session()
    const claim = (version: string, at: number): boolean =>
      render.claimReload(() => storage, version, at)
    // two services answering in turn, every 2 seconds for an hour
    let reloads = 0
    for (let n = 0; n < 1800; n++) if (claim(n % 2 === 0 ? 'a' : 'b', T + n * 2000)) reloads++
    assert.equal(reloads, 2)
    // a service that makes up a new version for every answer
    let madeUp = 0
    for (let n = 0; n < 300; n++) if (claim(`odd-${n}`, T + 10_000_000 + n * 2000)) madeUp++
    assert.equal(madeUp, Math.ceil((300 * 2000) / render.RELOAD_GAP_MS))
  })

  it('keeps a bounded record of what it reloaded for', () => {
    const storage = session()
    for (let n = 0; n < 3 * render.RELOADS_KEPT; n++)
      render.claimReload(() => storage, `${n}`, T + n * 2 * render.RELOAD_GAP_MS)
    const kept = JSON.parse(storage.getItem('prowlet-reloads') ?? '{}') as { versions: string[] }
    assert.equal(kept.versions.length, render.RELOADS_KEPT)
  })

  it('does not reload when the reload cannot be remembered', () => {
    const refused = (): never => {
      throw new Error('storage is refused')
    }
    assert.equal(render.claimReload(refused, '2.0.0', T), false)
    const full = { getItem: () => null, setItem: refused }
    assert.equal(
      render.claimReload(() => full, '2.0.0', T),
      false,
    )
    const broken = { getItem: () => '{', setItem: () => undefined }
    assert.equal(
      render.claimReload(() => broken, '2.0.0', T),
      false,
    )
  })

  it('hands the tabs and what was typed to the page the reload brings up, once', () => {
    const storage = session()
    const left = {
      tabs: [
        { repo: 'acme/api', number: 101 },
        { repo: 'acme/web', number: 7 },
      ],
      tab: 'ask',
      reasons: [['acme/api#101:0a1b2c3d', 'checked by hand']],
      asks: [['acme/web#7', { draft: 'why does this' }]],
    }
    assert.equal(
      render.claimReload(() => storage, '2.0.0', T, left),
      true,
    )
    assert.deepEqual(
      render.takeLeft(() => storage),
      left,
    )
    const nothing = { tabs: [], tab: 'detail', reasons: [], asks: [] }
    assert.deepEqual(
      render.takeLeft(() => storage),
      nothing,
      'a reload by hand later does not bring it back',
    )
    assert.equal(
      render.claimReload(() => storage, '2.0.0', T + 10 * render.RELOAD_GAP_MS, left),
      false,
      'the version is still remembered once its page took what was left',
    )
    assert.equal(
      render.claimReload(() => storage, '3.0.0', T + 10 * render.RELOAD_GAP_MS, left),
      true,
      'and the record is still one that a later version can use',
    )
  })

  it('takes only what a page can have left, and never more tabs than fit', () => {
    const nothing = { tabs: [], tab: 'detail', reasons: [], asks: [] }
    const taken = (text: string): unknown =>
      render.takeLeft(() => ({ getItem: () => text, setItem: () => undefined }))
    const good = { repo: 'acme/api', number: 5 }
    const odd = [null, 4, 'x', {}, { repo: '../x', number: 1 }, { repo: 'acme/api', number: 0 }]
    assert.deepEqual(
      taken(
        JSON.stringify({
          left: {
            tabs: [...odd, { ...good, more: 1 }],
            tab: 'elsewhere',
            reasons: [['k', 'kept'], ['k'], ['k', 4], 'kv', null],
            asks: [
              ['k', 'text'],
              ['k', null],
              [4, {}],
              ['k', { draft: 'why' }],
            ],
          },
        }),
      ),
      { ...nothing, tabs: [good], reasons: [['k', 'kept']], asks: [['k', { draft: 'why' }]] },
    )
    const many = Array.from({ length: 20 }, (_, n) => ({ repo: 'acme/api', number: n + 1 }))
    assert.deepEqual(taken(JSON.stringify({ left: { tabs: many } })), {
      ...nothing,
      tabs: many.slice(-render.MAX_TABS),
    })
    for (const text of ['{', '{}', '4', 'null', '{"left":4}', '{"left":null}'])
      assert.deepEqual(taken(text), nothing, text)
    assert.deepEqual(
      render.takeLeft(() => {
        throw new Error('storage is refused')
      }),
      nothing,
    )
  })

  it('waits while something would be interrupted, and only then', () => {
    const idle = {
      note: '',
      typing: '',
      asks: [{ draft: '', sending: false, cancelling: null }],
      dialog: false,
      menu: false,
      message: false,
      busy: false,
    }
    const held: [string, Record<string, unknown>][] = [
      ['a note half typed', { note: 'Keep the' }],
      ['words in the field that has the focus', { typing: 'why does' }],
      ['a question being sent', { asks: [...idle.asks, { draft: 'why', sending: true }] }],
      ['an open dialog or the palette', { dialog: true }],
      ['an open menu', { menu: true }],
      ['a message on show', { message: true }],
      ['an action under way', { busy: true }],
    ]
    for (const [what, over] of held)
      assert.equal(render.holdsReload({ ...idle, ...over }), true, what)
    const free: [string, Record<string, unknown>][] = [
      ['nothing', {}],
      ['blanks', { note: '  \n ', typing: ' ' }],
      ['a question typed on another pull request', { asks: [{ draft: 'why', sending: false }] }],
      ['a question that was cancelled', { asks: [{ draft: '', sending: false, cancelling: 4 }] }],
    ]
    for (const [what, over] of free)
      assert.equal(render.holdsReload({ ...idle, ...over }), false, what)
  })
})

describe('a name copied by hand', () => {
  it('stands on one line, alone or among other words', () => {
    assert.equal(render.copiedText('acme/\napi\n#131', [], true), 'acme/api#131')
    assert.equal(
      render.copiedText('acme/\napi\n#131\nAdd retry\n2 h', ['acme/\napi\n#131']),
      'acme/api#131\nAdd retry\n2 h',
    )
    assert.equal(render.copiedText('Add retry\n2 h', []), 'Add retry\n2 h')
  })
})

describe('the sidebar rows that stand only while their list is full', () => {
  /** An inbox in which each of the rows that come and go has `count` of its own. */
  const data = (count: 0 | 1) => {
    const waiting =
      count === 0
        ? []
        : [
            item({ id: 1, kind: 'draft_ready', counts: { blocker: 1 } }),
            item({ id: 2, number: 8, kind: 'needs_you', counts: null }),
          ]
    return inbox({
      needsYou: waiting,
      home: {
        outcomes24h: {
          commented: 0,
          approved: 0,
          requested: count,
          noFindings: count,
          failed: count,
        },
      },
    })
  }
  const keys = (count: 0 | 1, hash = ''): unknown[] =>
    build(render.sidebarView(data(count), hash))
      .elements.filter((e) => e.name === 'a')
      .map((e) => e.attrs['data-key'])
      .filter((key) => !String(key).startsWith('side-repo-'))
  const steady = ['side-needs', 'side-backlog', 'side-changes', 'side-approved']
  const passing: [string, string][] = [
    ['side-drafts', '#/needs-you/drafts'],
    ['side-blockers', '#/needs-you/blockers'],
    ['side-call', '#/needs-you/your-call'],
    ['side-requested', '#/posted/requested'],
    ['side-none', '#/posted/no-findings'],
    ['side-failed', '#/posted/failed'],
  ]

  it('has four rows that always stand, and the others only with something in them', () => {
    assert.deepEqual(keys(0), steady)
    assert.deepEqual(keys(1), [
      'side-needs',
      'side-drafts',
      'side-blockers',
      'side-call',
      'side-backlog',
      'side-changes',
      'side-approved',
      'side-requested',
      'side-none',
      'side-failed',
    ])
  })

  it('keeps the row of the list on show when nothing is in it', () => {
    for (const [key, hash] of passing) {
      const shown = keys(0, hash)
      assert.deepEqual(
        shown.filter((k) => k !== key),
        steady,
        key,
      )
      assert.ok(shown.includes(key), key)
    }
  })

  it('lists a repository only with something waiting or finished, or while it is the one on show', () => {
    const view = (hash: string): unknown[] =>
      build(
        render.sidebarView(
          inbox({ home: { repos: [{ repo: 'acme/quiet', waiting: 0, finished: 0 }] } }),
          hash,
        ),
      )
        .elements.map((e) => e.attrs['data-key'])
        .filter((key) => String(key).startsWith('side-repo-'))
    assert.deepEqual(view(''), [])
    assert.deepEqual(view('#/needs-you/repo/acme/quiet'), ['side-repo-acme/quiet'])
  })
})

describe('the addresses of the lists that are gone', () => {
  for (const old of ['#/people', '#/bots', '#/next/people', '#/next/bots']) {
    it(`opens Needs you for ${old}, and marks its row`, () => {
      assert.deepEqual(render.parseRoute(old), render.parseRoute('#/needs-you'))
      const current = build(render.sidebarView(inbox(), old)).elements.filter(
        (e) => e.attrs['aria-current'] === 'page',
      )
      assert.deepEqual(
        current.map((e) => e.attrs['data-key']),
        ['side-needs'],
      )
    })
  }
})
