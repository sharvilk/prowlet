// What the window's labels and counts say: the repository rows in the sidebar open what waits in them, a list row says
// when its pull request is queued or being reviewed again, Activity says its chips count only the newest rows, and a
// missing figure says why it is missing.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Ui = { group: string; repo: string | null; pinned?: boolean }
type Render = {
  parseRoute(hash: string): Record<string, unknown>
  againWords(review: unknown): string | null
  againTag(review: unknown): Node | null
  pullName(repo: string | null, num: number, key: string): Node
  h(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): Node
  toDom(doc: unknown, node: unknown): unknown
}
type Lists = {
  newListsUi(route: unknown): Ui
  settleUi(ui: Ui, doc: unknown): Ui
  chooseChip(ui: Ui, value: unknown, doc: unknown): Ui
}
type Screens = {
  activityView(doc: unknown, now: number): Node[]
  usageView(doc: unknown, now: number): Node[]
}
let render: Render
let lists: Lists
let screens: Screens

before(async () => {
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
  lists = (await import(pathToFileURL(join(FOLDER, 'lists.js')).href)) as Lists
  screens = (await import(pathToFileURL(join(FOLDER, 'screens.js')).href)) as Screens
})

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const textOf = (node: Node | string | null): string =>
  node === null ? '' : typeof node === 'string' ? node : node.children.map(textOf).join('')
const said = (nodes: Node[]): string => nodes.map(textOf).join('|')

describe('a repository row in the sidebar', () => {
  it('opens Needs you filtered to that repository, and the address is a screen of its own', () => {
    const route = render.parseRoute('#/needs-you/repo/acme/api')
    assert.equal(route['name'], 'needs')
    assert.equal(route['repo'], 'acme/api')
    assert.equal(route['api'], '/api/lists/needs-you')
    for (const bad of [
      '#/needs-you/repo/acme',
      '#/needs-you/repo/../api',
      '#/needs-you/repo/acme/..',
      '#/needs-you/repo/acme/api/extra',
    ]) {
      assert.notEqual(render.parseRoute(bad)['repo'], 'acme/api', bad)
      assert.equal(
        render.parseRoute(bad)['name'] === 'needs' && 'repo' in render.parseRoute(bad),
        false,
        bad,
      )
    }
  })

  it('keeps its repository chosen when nothing waits there, so the page can say so', () => {
    const ui = lists.newListsUi(render.parseRoute('#/needs-you/repo/acme/quiet'))
    assert.equal(ui.repo, 'acme/quiet')
    const doc = { repos: [{ repo: 'acme/api', count: 2 }], groups: [], drafts: 0, yourCall: 0 }
    assert.equal(lists.settleUi(ui, doc).repo, 'acme/quiet')
    // a repository chosen with a chip is still dropped when its last item leaves
    const chosen: Ui = { group: 'all', repo: 'acme/gone' }
    assert.equal(lists.settleUi(chosen, doc).repo, null)
  })
})

describe('a pull request that is queued or reviewed again', () => {
  it('says so in words, with its place and what holds it', () => {
    assert.equal(render.againWords({ state: 'reviewing' }), 'Reviewing again')
    assert.equal(render.againWords({ state: 'queued', place: 3 }), 'Queued again · place 3')
    assert.equal(
      render.againWords({ state: 'queued', place: 1, held: 'paused' }),
      'Queued again · place 1 (reviews are paused)',
    )
    assert.equal(
      render.againWords({ state: 'queued', place: 2, held: 'usage_limit' }),
      'Queued again · place 2 (waiting for the usage limit)',
    )
    assert.equal(render.againWords(null), null)
    assert.equal(render.againTag(null), null)
    assert.equal(textOf(render.againTag({ state: 'reviewing' })), 'Reviewing again')
  })
})

describe('Activity', () => {
  const act = (id: number) => ({
    id,
    at: '2026-12-07T11:00:00.000Z',
    kind: 'pass',
    repo: null,
    number: null,
    detail: 'x',
  })

  it('says what its chips count, and that only the newest rows were read when older ones were left out', () => {
    const cut = said(
      screens.activityView({ zone: 'UTC', activity: [act(1), act(2)], truncated: true }, NOW),
    )
    assert.match(
      cut,
      /Only the newest 2 rows are read, and each chip counts its rows among those\./,
    )
    const whole = said(
      screens.activityView({ zone: 'UTC', activity: [act(1)], truncated: false }, NOW),
    )
    assert.match(whole, /Each chip counts its rows among the 1 read\./)
    assert.match(whole, /A dropped review counts under Notices\./)
    assert.match(cut, /A dropped review counts under Notices\./)
    assert.doesNotMatch(whole, /Only the newest/)
  })
})

describe('a figure that is missing', () => {
  const totals = (over: Record<string, unknown> = {}) => ({
    attempts: 0,
    outputTokens: null,
    costUsd: null,
    partialPasses: 0,
    unreportedPasses: 0,
    ...over,
  })
  const doc = (today: unknown) => ({
    windowDays: 30,
    zone: 'UTC',
    truncated: false,
    attempts: [],
    totals: { today, last7Days: totals(), last30Days: totals() },
    reviews: { today: 0, last7Days: 0, last30Days: 0 },
    daily: [],
    passes: [],
    reviewBudgetUsd: null,
  })

  it('says nothing ran when no attempt did, and that Claude Code did not report it when attempts ran without a figure', () => {
    const none = said(screens.usageView(doc(totals()), NOW))
    assert.match(none, /Todaynone yet/)
    assert.doesNotMatch(none, /Claude Code did not report it/)
    const silent = said(screens.usageView(doc(totals({ attempts: 2 })), NOW))
    assert.match(silent, /Todaynot reportedClaude Code did not report it/)
  })

  it('gives each period its window in a tooltip', () => {
    const view = screens.usageView(doc(totals()), NOW)
    const titles: string[] = []
    const visit = (n: Node | string): void => {
      if (typeof n === 'string') return
      if (String(n.attrs['class']).split(' ').includes('kpi')) titles.push(String(n.attrs['title']))
      n.children.forEach(visit)
    }
    view.forEach(visit)
    assert.deepEqual(titles, [
      'Since the start of your day.',
      'The 7 × 24 hours up to now.',
      'Today and the 29 days before it, each from the start of your day.',
    ])
  })
})

describe('a pull request reference in a list', () => {
  const classes = (n: Node | string): string =>
    typeof n === 'string' ? '' : String(n.attrs['class'])

  it('keeps "#number" in a part of its own, so a long repository name gives way first and the number is always whole', () => {
    const link = render.pullName('acme/a-repository-with-a-very-long-name-indeed', 412, 'ref-1')
    const parts = link.children.filter((c): c is Node => typeof c !== 'string')
    assert.deepEqual(parts.map(classes), ['rname', 'rnum'])
    assert.equal(textOf(parts[1] ?? null), '#412')
    assert.equal(textOf(link), 'acme/a-repository-with-a-very-long-name-indeed#412')
    assert.equal(link.attrs['title'], 'acme/a-repository-with-a-very-long-name-indeed#412')
    // the name is two parts: the start that gives way, and the end of the repository's name that is kept
    const name = parts[0]
    const pieces = (name?.children ?? []).filter((c): c is Node => typeof c !== 'string')
    assert.deepEqual(pieces.map(classes), ['rhead', 'rtail'])
    // the kept end is the repository's name, cut at its own start when the name is long
    assert.equal(textOf(pieces[1] ?? null), 'tory-with-a-very-long-name-indeed'.slice(-22))
    assert.equal(
      textOf(pieces[0] ?? null) + textOf(pieces[1] ?? null),
      'acme/a-repository-with-a-very-long-name-indeed',
    )
  })

  it("keeps each repository's own name in the kept end, so two repositories under one long owner read differently", () => {
    const tail = (repo: string): string => {
      const name = render.pullName(repo, 12, 'ref-3').children[0] as Node
      return textOf((name.children[1] as Node | undefined) ?? null)
    }
    assert.equal(tail('acme-payments-platform/api'), '/api')
    assert.equal(tail('acme-payments-platform/web'), '/web')
    assert.notEqual(tail('acme-payments-platform/api'), tail('acme-payments-platform/web'))
  })

  it('sets the width a reference keeps uncut through the style object, only from a small whole number', () => {
    const set: string[] = []
    const fake = {
      createTextNode: (text: string) => text,
      createElement: () => ({
        style: { setProperty: (n: string, v: string) => void set.push(`${n}=${v}`) },
        setAttribute: () => undefined,
        appendChild: () => undefined,
      }),
    }
    const { toDom } = render
    toDom(fake, render.pullName('acme-payments-platform/api', 123456, 'k'))
    // "/api" and "#123456"
    assert.deepEqual(set, ['--keep=11ch'])
    set.length = 0
    toDom(fake, render.h('span', { 'data-keep': 'calc(1px)' }))
    toDom(fake, render.h('span', { 'data-keep': '0' }))
    assert.deepEqual(set, [])
  })

  it('keeps data-from only when it names the Backlog, and drops any other value', () => {
    const kept = (value: string): string | undefined => {
      const attrs: Record<string, string> = {}
      const fake = {
        createElement: () => ({
          style: { setProperty: () => undefined },
          setAttribute: (name: string, text: string) => void (attrs[name] = text),
          appendChild: () => undefined,
        }),
      }
      render.toDom(fake, render.h('button', { 'data-from': value }))
      return attrs['data-from']
    }
    assert.equal(kept('backlog'), 'backlog')
    assert.equal(kept('backlog-later'), 'backlog-later')
    for (const value of ['javascript:1', 'Backlog', 'backlog ', 'home', '', '1'])
      assert.equal(kept(value), undefined, `data-from="${value}"`)
  })

  it('draws a reference with no repository as plain text', () => {
    assert.equal(textOf(render.pullName(null, 0, 'ref-2')), 'PRowlet')
  })
})
