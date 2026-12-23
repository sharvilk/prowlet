// The People and Bots screens: what each draws from its document, the author chips, the sidebar rows and the routes.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Ui = { author: string | null; menu: string | null }
type Lists = {
  newListsUi(route: unknown): Ui
  chooseChip(ui: Ui, value: unknown, doc: unknown): Ui
  settleUi(ui: Ui, doc: unknown): Ui
  peopleView(doc: unknown, now: number, ui?: Ui): Node[]
  botsView(doc: unknown, now: number): Node[]
}
type Render = {
  parseRoute(hash: string): Record<string, unknown>
  sidebarView(inbox: unknown, hash?: string): Node[]
}
let lists: Lists
let render: Render
before(async () => {
  lists = (await import(pathToFileURL(join(FOLDER, 'lists.js')).href)) as Lists
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const HOUR = 3_600_000
const ago = (ms: number): string => new Date(NOW - ms).toISOString()

const flat = (nodes: (Node | string)[]): Node[] =>
  nodes.flatMap((n) => (typeof n === 'string' ? [] : [n, ...flat(n.children)]))
const textOf = (n: Node | string): string =>
  typeof n === 'string' ? n : n.children.map(textOf).join('')
const words = (nodes: Node[]): string => nodes.map(textOf).join(' | ')
const byClass = (nodes: Node[], name: string): Node[] =>
  flat(nodes).filter((n) =>
    String(n.attrs['class'] ?? '')
      .split(' ')
      .includes(name),
  )

const row = (id: number, author: string | null, title = `Change ${id}`) => ({
  id,
  group: 'majors',
  part: 'draft',
  repo: 'acme/api',
  number: 100 + id,
  title,
  why: null,
  counts: null,
  author,
  top: null,
  review: null,
  at: ago(id * HOUR),
  url: null,
})
const group = (author: string | null, ids: number[]) => ({
  author,
  count: ids.length,
  rows: ids.map((id) => row(id, author)),
})
const peopleDoc = (over: Record<string, unknown> = {}) => ({
  version: 1,
  generatedAt: ago(0),
  truncated: false,
  total: 4,
  authors: [group('sam-r', [3, 1]), group('kai-m', [2]), group(null, [4])],
  ...over,
})

describe('the People screen', () => {
  it('draws one group per author, with its name, count and the Needs you rows', () => {
    const view = lists.peopleView(peopleDoc(), NOW)
    assert.deepEqual(byClass(view, 'lgroup-name').map(textOf), [
      'sam-r',
      'kai-m',
      'Author not recorded',
    ])
    assert.deepEqual(byClass(view, 'grp-n').map(textOf), ['2', '1', '1'])
    assert.equal(byClass(view, 'lrow').length, 4)
    assert.equal(flat(view).filter((n) => n.tag === 'details').length, 4, 'each row has its menu')
    assert.match(words(view), /bots/i)
  })

  it('has a chip per recorded author, and a chosen chip shows that author alone', () => {
    const doc = peopleDoc()
    const view = lists.peopleView(doc, NOW)
    assert.deepEqual(
      byClass(view, 'chip').map((c) => c.attrs['data-chip']),
      ['author:', 'author:sam-r', 'author:kai-m'],
    )
    const chosen = lists.chooseChip(lists.newListsUi(null), 'author:kai-m', doc)
    assert.equal(chosen.author, 'kai-m')
    const one = lists.peopleView(doc, NOW, chosen)
    assert.deepEqual(byClass(one, 'lgroup-name').map(textOf), ['kai-m'])
    assert.match(words(one), /Showing kai-m/)
    assert.equal(lists.chooseChip(chosen, 'author:kai-m', doc).author, null)
    assert.equal(lists.chooseChip(chosen, 'author:', doc).author, null)
    assert.equal(lists.chooseChip(chosen, 'author:nobody', doc), chosen)
    assert.equal(lists.settleUi(chosen, peopleDoc({ authors: [group('sam-r', [1])] })).author, null)
  })

  it('draws chips for the first 30 authors only, and keeps the chosen one', () => {
    const authors = Array.from({ length: 100 }, (_, i) => group(`dev-${i}`, [i + 1]))
    const doc = peopleDoc({ authors, total: 100 })
    const ui = { ...lists.newListsUi(null), author: 'dev-90' }
    const view = lists.peopleView(doc, NOW, ui)
    assert.equal(byClass(view, 'chip').length, 32)
    assert.equal(byClass(lists.peopleView(doc, NOW), 'lgroup-name').length, 100)
  })

  it('says how many of a group are not shown, with a link, and says so once for the page', () => {
    const doc = peopleDoc({
      total: 9,
      authors: [
        { ...group('sam-r', [3, 1]), count: 7 },
        { author: 'kai-m', count: 2, rows: [] },
      ],
    })
    const view = lists.peopleView(doc, NOW)
    assert.deepEqual(byClass(view, 'grp-n').map(textOf), ['7', '2'])
    const left = byClass(view, 'agroup-more')
    assert.deepEqual(left.map(textOf), [
      '5 more not shown: see Needs you',
      '2 more not shown: see Needs you',
    ])
    assert.ok(flat(left).some((n) => n.attrs['href'] === '#/needs-you'))
    assert.equal(words(view).split('have waited longest').length, 2)
    assert.doesNotMatch(words(lists.peopleView(peopleDoc(), NOW)), /not shown|waited longest/)
  })

  it('says when older items were not looked at, and what to do when nothing waits', () => {
    const cut = words(lists.peopleView(peopleDoc({ truncated: true }), NOW))
    assert.match(cut, /4\+/)
    assert.match(cut, /only the newest 1000/)
    const empty = lists.peopleView(peopleDoc({ total: 0, authors: [] }), NOW)
    assert.match(words(empty), /Nothing needs you right now/)
    assert.ok(flat(empty).some((n) => n.attrs['href'] === '#/bots'))
  })
})

const botsDoc = (over: Record<string, unknown> = {}) => ({
  version: 1,
  generatedAt: ago(0),
  days: 14,
  total: 2,
  truncated: false,
  rows: [
    { repo: 'acme/api', number: 7, why: 'a bot opened it', at: ago(HOUR) },
    { repo: 'acme/web', number: 8, why: 'a bot opened it', at: ago(2 * HOUR) },
  ],
  ...over,
})

describe('the Bots screen', () => {
  it('lists each pull request with its GitHub link, the reason and when it was last read', () => {
    const view = lists.botsView(botsDoc(), NOW)
    assert.equal(byClass(view, 'lrow').length, 2)
    const text = words(view)
    assert.match(text, /PRowlet does not review these/)
    assert.match(text, /last read in the past 14 days\. Some may be merged or closed by now/)
    assert.doesNotMatch(text, /Newest first/)
    assert.match(text, /a bot opened it/)
    assert.deepEqual(
      flat(view)
        .filter((n) => n.tag === 'a' && n.attrs['class'] === 'repo')
        .map((n) => n.attrs['href']),
      ['https://github.com/acme/api/pull/7', 'https://github.com/acme/web/pull/8'],
    )
    assert.equal(flat(view).filter((n) => n.attrs['data-action'] !== undefined).length, 0)
  })

  it('says how many it shows of a longer list, and what an empty list means', () => {
    assert.match(words(lists.botsView(botsDoc({ total: 450, truncated: true }), NOW)), /2 of 450/)
    assert.match(
      words(lists.botsView(botsDoc({ total: 0, rows: [] }), NOW)),
      /No pull request from a bot in the repositories PRowlet watches has asked for your review/,
    )
  })
})

describe('the addresses and sidebar rows of People and Bots', () => {
  it('reads both screens at their new addresses and the old ones', () => {
    for (const [hash, name, title] of [
      ['#/people', 'people', 'People'],
      ['#/next/people', 'people', 'People'],
      ['#/bots', 'bots', 'Bots'],
      ['#/next/bots', 'bots', 'Bots'],
    ] as const)
      assert.deepEqual(render.parseRoute(hash), { name, title, api: `/api/lists/${name}` })
  })

  it('counts the waiting pull requests beside People, none beside Bots, and marks the current one', () => {
    const inbox = {
      truncated: false,
      needsYou: [{ kind: 'needs_you' }, { kind: 'needs_you' }],
      home: { outcomes24h: {}, kpis: { queue: { backlog: 0 } }, repos: [], reposMore: 0 },
    }
    for (const hash of ['#/people', '#/next/people']) {
      const links = flat(render.sidebarView(inbox, hash)).filter((n) => n.tag === 'a')
      const people = links.find((n) => n.attrs['data-key'] === 'side-people') as Node
      assert.equal(people.attrs['href'], '#/people')
      assert.equal(people.attrs['aria-current'], 'page')
      assert.deepEqual(byClass([people], 'n').map(textOf), ['2'])
      assert.match(String(people.attrs['title']), /grouped by who wrote them/)
      const bots = links.find((n) => n.attrs['data-key'] === 'side-bots') as Node
      assert.equal(bots.attrs['href'], '#/bots')
      assert.deepEqual(byClass([bots], 'n'), [])
    }
  })
})
