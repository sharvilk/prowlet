// The list screens drawn from their documents: Needs you with its chips, a group's page with the preview and the
// keyboard, and the lists of what ended in the last day. Rows, counts, chips, selection and empty states.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Ui = {
  group: string
  repo: string | null
  selected: number | null
  menu: string | null
  folded?: string[]
}
type Row = Record<string, unknown> & { id: number; repo: string; number: number }
type KeyLike = {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  target?: unknown
}
type Lists = {
  backlogView(doc: unknown, now: number): Node[]
  newListsUi(route: unknown): Ui
  chooseChip(ui: Ui, value: unknown, doc: unknown): Ui
  filterRows(rows: Row[], ui: Ui): Row[]
  selectRow(ui: Ui, rows: Row[], id: number): Ui
  selectedRow(rows: Row[], selected: number | null): Row | null
  visibleRows(doc: unknown, ui: Ui): Row[]
  pressKey(ui: Ui, rows: Row[], key: string): { ui: Ui; open: string | null }
  keyAction(
    event: KeyLike,
    ui: Ui,
    rows: Row[],
    context: { dialogOpen: boolean },
  ): { ui: Ui; open: string | null; handled: boolean }
  clickedRowId(target: unknown): number | null
  selectionWords(rows: Row[], selected: number | null): string | null
  settleUi(ui: Ui, doc: unknown): Ui
  toggleFold(ui: Ui, key: unknown): Ui
  needsYouView(doc: unknown, now: number, ui?: Ui): Node[]
  groupPageView(doc: unknown, now: number, ui?: Ui): Node[]
  finishedView(doc: unknown, now: number, ui?: Ui, route?: unknown): Node[]
  severityParts(counts: unknown): Node[]
}
type Render = {
  FINISHED_ROUTES: Record<string, { title: string; tone: string; outcome: string }>
  parseRoute(hash: string): Record<string, unknown>
  unkeyedFocusables(nodes: Node[]): unknown[]
  sidebarView(inbox: unknown, hash?: string): Node[]
  LIST_HREF: Record<string, string>
}
let lists: Lists
let render: Render
before(async () => {
  lists = (await import(pathToFileURL(join(FOLDER, 'lists.js')).href)) as Lists
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const MIN = 60_000
const HOUR = 60 * MIN
const ago = (ms: number): string => new Date(NOW - ms).toISOString()

const flat = (nodes: (Node | string | null)[]): Node[] => {
  const out: Node[] = []
  const visit = (node: Node | string | null): void => {
    if (node === null || typeof node === 'string') return
    out.push(node)
    node.children.forEach(visit)
  }
  nodes.forEach(visit)
  return out
}
const textOf = (node: Node | string | null): string =>
  node === null ? '' : typeof node === 'string' ? node : node.children.map(textOf).join('')
const words = (nodes: (Node | null)[]): string => nodes.map(textOf).join(' | ')
const byClass = (nodes: Node[], name: string): Node[] =>
  flat(nodes).filter((n) =>
    String(n.attrs['class'] ?? '')
      .split(' ')
      .includes(name),
  )

const waiting = (id: number, over: Record<string, unknown> = {}): Row => ({
  id,
  group: 'majors',
  part: 'draft',
  repo: 'acme/api',
  number: 100 + id,
  title: `Change ${id}`,
  why: null,
  counts: { major: 1 },
  author: 'octocat',
  top: null,
  at: ago(id * HOUR),
  url: `https://github.com/acme/api/pull/${100 + id}`,
  ...over,
})

const needsDoc = (over: Record<string, unknown> = {}) => {
  const rows = [
    waiting(1, {
      group: 'blockers',
      counts: { blocker: 1, major: 1 },
      top: {
        severity: 'blocker',
        title: 'The limit runs after the insert',
        file: 'src/a.ts',
        line: 88,
      },
    }),
    waiting(2, { group: 'blockers', repo: 'acme/web', counts: { blocker: 1 } }),
    waiting(3),
    waiting(4, {
      group: 'sensitive',
      part: 'call',
      counts: null,
      why: 'The change touches workflow files, which PRowlet leaves to you.',
    }),
  ]
  return {
    version: 1,
    generatedAt: ago(0),
    truncated: false,
    total: 4,
    drafts: 3,
    yourCall: 1,
    groups: [
      { key: 'blockers', part: 'draft', count: 2 },
      { key: 'majors', part: 'draft', count: 1 },
      { key: 'sensitive', part: 'call', count: 1 },
    ],
    repos: [
      { repo: 'acme/api', count: 3 },
      { repo: 'acme/web', count: 1 },
    ],
    rows,
    ...over,
  }
}

const pageDoc = (over: Record<string, unknown> = {}) => {
  const finding = (
    severity: string,
    title: string,
    file: string,
    line: number | null,
    lens = 'trace',
  ) => ({
    severity,
    title,
    file,
    line,
    lens,
  })
  return {
    version: 1,
    generatedAt: ago(0),
    truncated: false,
    group: 'blockers',
    part: 'draft',
    total: 3,
    repos: [
      { repo: 'acme/api', count: 2 },
      { repo: 'acme/web', count: 1 },
    ],
    rows: [
      {
        ...waiting(1, { group: 'blockers', counts: { blocker: 1, major: 2 } }),
        top: finding('blocker', 'The limit runs after the insert', 'src/a.ts', 88),
        preview: {
          findings: [
            finding('blocker', 'The limit runs after the insert', 'src/a.ts', 88, 'security'),
            finding('major', 'The 429 has no Retry-After header', 'src/b.ts', null),
          ],
          more: 2,
          from: 'review',
        },
      },
      {
        ...waiting(2, { group: 'blockers', repo: 'acme/web', counts: { blocker: 1 } }),
        top: null,
        preview: { findings: [], more: 0, from: 'none' },
      },
      {
        ...waiting(3, { group: 'blockers', counts: { blocker: 1 } }),
        top: null,
        preview: { findings: [], more: 0, from: 'none' },
      },
    ],
    ...over,
  }
}

const fin = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  kind: 'posted',
  repo: 'acme/api',
  number: 200 + id,
  title: `Done ${id}`,
  why: null,
  counts: { major: 1, minor: 2 },
  withComments: false,
  author: null,
  at: ago(id * 5 * MIN),
  url: `https://github.com/acme/api/pull/${200 + id}`,
  ...over,
})
const finDoc = (rows: unknown[], over: Record<string, unknown> = {}) => ({
  version: 1,
  generatedAt: ago(0),
  name: 'changes',
  total: rows.length,
  outcomes: { commented: rows.length, requested: 0, approved: 27, noFindings: 15, failed: 6 },
  truncated: false,
  rows,
  ...over,
})

describe('Needs you', () => {
  it('has a focusable title, and keys every control', () => {
    const view = lists.needsYouView(needsDoc(), NOW)
    const h1 = flat(view).find((n) => n.tag === 'h1')
    assert.equal(h1?.attrs['id'], 'title')
    assert.equal(h1?.attrs['tabindex'], '-1')
    assert.equal(h1?.attrs['data-key'], 'title')
    assert.equal(textOf(h1 ?? null), 'Needs you')
    assert.deepEqual(render.unkeyedFocusables(view), [])
  })

  it('counts the chosen repository on the tabs, says which one is shown, and offers the way back', () => {
    const ui = { ...lists.newListsUi(null), repo: 'acme/web' }
    const view = lists.needsYouView(needsDoc(), NOW, ui)
    assert.equal(textOf(byClass(view, 'track-tab')[0] ?? null), 'All1')
    const line = byClass(view, 'showing').map(textOf)
    assert.deepEqual(line, ['Showing acme/web · Show all'])
    const back = flat(view).find((n) => n.attrs['data-key'] === 'show-all')
    assert.equal(back?.attrs['data-chip'], 'repo:')
    assert.equal(lists.chooseChip(ui, 'repo:', needsDoc()).repo, null)
    // no repository chosen: the whole count and no line
    const all = lists.needsYouView(needsDoc(), NOW)
    assert.equal(byClass(all, 'showing').length, 0)
    assert.ok(
      all.every((n) => n !== null),
      'the screen is a list of nodes with no hole in it',
    )
    assert.ok(view.every((n) => n !== null))
    // a group chosen by a link: only that group's rows
    const group = lists.needsYouView(needsDoc(), NOW, {
      ...lists.newListsUi(null),
      group: 'blockers',
    })
    assert.equal(byClass(group, 'lrow').length, 2)
  })

  it('lists Drafts ready and Your call, each by group, with the reference, title, top finding or reason, author, age and menu', () => {
    const view = lists.needsYouView(needsDoc(), NOW)
    const text = words(view)
    assert.match(text, /Drafts ready/)
    assert.match(text, /Your call/)
    const names = byClass(view, 'lgroup-name').map(textOf)
    assert.deepEqual(names, ['Blockers', 'Majors', 'Sensitive or workflow files'])
    const rows = byClass(view, 'lrow')
    assert.equal(rows.length, 4)
    const first = textOf(rows[0] ?? null)
    assert.match(first, /acme\/api#101/)
    assert.match(first, /Change 1/)
    assert.match(first, /The limit runs after the insert/)
    assert.match(first, /src\/a\.ts:88/)
    assert.match(first, /octocat/)
    assert.match(first, /1 h/)
    assert.match(first, /Actions/)
    assert.match(textOf(rows[3] ?? null), /workflow files, which PRowlet leaves to you/)
    for (const label of ['Open in GitHub', 'Review again', 'Dismiss'])
      assert.ok(words(view).includes(label), label)
  })

  it('falls back to the counts of a draft that has no recorded finding', () => {
    const view = lists.needsYouView(needsDoc(), NOW)
    assert.match(textOf(byClass(view, 'lrow')[2] ?? null), /1 finding \(1 major\)/)
  })

  it('with a repository chosen the group counts and the sentence come from its rows, not the whole list', () => {
    const doc = needsDoc()
    const ui = { ...lists.newListsUi(null), repo: 'acme/api' }
    const view = lists.needsYouView(doc, NOW, ui)
    // acme/api holds waiting(1), (3) and (4): two drafts in two groups and one of the call
    assert.deepEqual(byClass(view, 'grp-n').map(textOf), ['1', '1', '1'])
    assert.match(words(view), /a private draft for 2 and left 1 for you/)
    const web = lists.needsYouView(doc, NOW, { ...lists.newListsUi(null), repo: 'acme/web' })
    assert.deepEqual(byClass(web, 'grp-n').map(textOf), ['1'])
    assert.match(
      words(web),
      /In acme\/web, PRowlet wrote a private draft for 1 and left 0 for you to decide\./,
    )
    // no repository: the whole list's numbers
    const all = lists.needsYouView(doc, NOW)
    assert.deepEqual(byClass(all, 'grp-n').map(textOf), ['2', '1', '1'])
    assert.match(words(all), /a private draft for 3 and left 1 for you/)
    // a page that holds fewer rows than items says so with a plus
    const cut = lists.needsYouView({ ...doc, total: 9 }, NOW, ui)
    assert.deepEqual(byClass(cut, 'grp-n').map(textOf), ['1+', '1+', '1+'])
  })

  it('draws chips with the true counts, the chosen one pressed, and a repository chip per repository', () => {
    const chips = byClass(lists.needsYouView(needsDoc(), NOW), 'chip')
    assert.deepEqual(
      chips.map((c) => `${textOf(c)}`),
      ['All4', 'Drafts ready3', 'Your call1', 'All repositories4', 'api3', 'web1'],
    )
    assert.deepEqual(
      chips.filter((c) => c.attrs['aria-pressed'] === 'true').map((c) => c.attrs['data-chip']),
      ['group:all', 'repo:'],
    )
    const chosen = lists.needsYouView(needsDoc(), NOW, { ...lists.newListsUi(null), group: 'call' })
    assert.deepEqual(
      byClass(chosen, 'chip')
        .filter((c) => c.attrs['aria-pressed'] === 'true')
        .map((c) => c.attrs['data-chip']),
      ['group:call', 'repo:'],
    )
    assert.ok(byClass(chosen, 'chip on').length === 0 && byClass(chosen, 'chip').length === 6)
  })

  it('shows only the rows a chip leaves, and says so when none match', () => {
    const doc = needsDoc()
    const drafts = lists.needsYouView(doc, NOW, { ...lists.newListsUi(null), group: 'draft' })
    assert.equal(byClass(drafts, 'lrow').length, 3)
    assert.deepEqual(byClass(drafts, 'lgroup-name').map(textOf), ['Blockers', 'Majors'])
    const call = lists.needsYouView(doc, NOW, { ...lists.newListsUi(null), group: 'call' })
    assert.equal(byClass(call, 'lrow').length, 1)
    const web = lists.needsYouView(doc, NOW, { ...lists.newListsUi(null), repo: 'acme/web' })
    assert.deepEqual(
      byClass(web, 'lrow').map((r) => textOf(r).match(/acme\/web#\d+/)?.[0]),
      ['acme/web#102'],
    )
    const none = lists.needsYouView(doc, NOW, {
      ...lists.newListsUi(null),
      group: 'call',
      repo: 'acme/web',
    })
    assert.match(words(none), /Nothing matches these filters\./)
  })

  it('starts on the part its address names', () => {
    assert.equal(lists.newListsUi(render.parseRoute('#/needs-you/drafts')).group, 'draft')
    assert.equal(lists.newListsUi(render.parseRoute('#/needs-you/your-call')).group, 'call')
    assert.equal(lists.newListsUi(render.parseRoute('#/needs-you')).group, 'all')
    assert.equal(lists.newListsUi(render.parseRoute('#/posted/approved')).group, 'all')
  })

  it('says nothing needs you when nothing waits, and nothing else', () => {
    const view = lists.needsYouView(
      needsDoc({ total: 0, drafts: 0, yourCall: 0, groups: [], repos: [], rows: [] }),
      NOW,
    )
    assert.match(words(view), /Nothing needs you right now\./)
    assert.equal(byClass(view, 'empty-list').length, 1)
    assert.ok(flat(view).some((n) => String(n.attrs['class'] ?? '').includes('owl')))
    assert.equal(byClass(lists.needsYouView(needsDoc(), NOW), 'empty-list').length, 0)
    assert.equal(byClass(view, 'chip').length, 0)
  })

  it('says when rows were left out, and when the waiting list was cut', () => {
    const doc = needsDoc({ total: 450, truncated: true })
    const text = words(lists.needsYouView(doc, NOW))
    assert.match(text, /These are the first 4 of 450\./)
    assert.match(
      text,
      /Only the newest 1,000 that wait on you are read, so older ones are not here\./,
    )
  })

  it('links each group to its own page', () => {
    const links = flat(lists.needsYouView(needsDoc(), NOW)).filter(
      (n) => n.tag === 'a' && String(n.attrs['data-key']).startsWith('open-'),
    )
    assert.deepEqual(
      links.map((l) => l.attrs['href']),
      ['#/needs-you/blockers', '#/needs-you/majors', '#/needs-you/sensitive'],
    )
  })

  it('shows a title written as markup as plain text', () => {
    const doc = needsDoc()
    ;(doc.rows[0] as Row).title = '<img src=x onerror=alert(1)>'
    const view = lists.needsYouView(doc, NOW)
    assert.ok(flat(view).every((n) => n.tag !== 'img'))
    assert.match(words(view), /<img src=x onerror=alert\(1\)>/)
  })
})

describe('the chips', () => {
  const doc = needsDoc()
  it('choose a group, a part or a repository, and press the repository again to choose all', () => {
    const ui = lists.newListsUi(null)
    assert.equal(lists.chooseChip(ui, 'group:blockers', doc).group, 'blockers')
    assert.equal(lists.chooseChip(ui, 'group:draft', doc).group, 'draft')
    const web = lists.chooseChip(ui, 'repo:acme/web', doc)
    assert.equal(web.repo, 'acme/web')
    assert.equal(lists.chooseChip(web, 'repo:acme/web', doc).repo, null)
    assert.equal(lists.chooseChip(web, 'repo:', doc).repo, null)
  })

  it('ignore a repository or a group the page does not list, and a value that is not text', () => {
    const ui = lists.newListsUi(null)
    assert.equal(lists.chooseChip(ui, 'repo:acme/unknown', doc), ui)
    assert.equal(lists.chooseChip(ui, 'group:nonsense', doc), ui)
    assert.equal(lists.chooseChip(ui, 'nonsense', doc), ui)
    assert.equal(lists.chooseChip(ui, 42, doc), ui)
  })

  it('filter the rows by group or part and by repository together', () => {
    const rows = doc.rows
    const at = (over: Partial<Ui>) =>
      lists.filterRows(rows, { ...lists.newListsUi(null), ...over }).map((r) => r.id)
    assert.deepEqual(at({}), [1, 2, 3, 4])
    assert.deepEqual(at({ group: 'draft' }), [1, 2, 3])
    assert.deepEqual(at({ group: 'call' }), [4])
    assert.deepEqual(at({ group: 'blockers' }), [1, 2])
    assert.deepEqual(at({ repo: 'acme/web' }), [2])
    assert.deepEqual(at({ group: 'blockers', repo: 'acme/api' }), [1])
    assert.deepEqual(at({ group: 'majors', repo: 'acme/web' }), [])
  })
})

describe("a group's page rows", () => {
  it('carry the same Actions menu as the rows of every other list', () => {
    const view = lists.groupPageView(pageDoc(), NOW)
    const rows = byClass(view, 'lrow')
    assert.equal(rows.length, 3)
    for (const row of rows) {
      const menus = flat([row]).filter((n) => n.attrs['class'] === 'row-menu')
      assert.equal(menus.length, 1)
      assert.match(textOf(menus[0] ?? null), /Actions/)
    }
  })

  it('keeps the way back to Needs you beside the title, as the pull request page does', () => {
    const view = lists.groupPageView(pageDoc(), NOW)
    const back = byClass(view, 'page-back')[0]
    assert.equal(textOf(back ?? null), 'Needs you')
    assert.equal(back?.attrs['href'], '#/needs-you')
    assert.equal(
      flat(view).indexOf(back as Node) < flat(view).findIndex((n) => n.tag === 'h1'),
      true,
    )
  })
})

describe('the finished lists have column headings', () => {
  const route = (list: string) => render.parseRoute(`#/posted/${list}`)
  const since = (word: string) => ({ word, asOf: '2026-11-25T20:30:00.000Z' })
  const headings = (view: Node[]): string[] =>
    flat(byClass(view, 'lhead'))
      .filter((n) => n.tag === 'th')
      .map(textOf)

  it('name each column of the rows, with Author only when a row has one and Now only when a row has a word', () => {
    const plain = lists.finishedView(
      finDoc([fin(1)]),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    assert.deepEqual(headings(plain), ['Pull request', 'What PRowlet did', 'When', 'Actions'])
    const full = lists.finishedView(
      finDoc([fin(1, { author: 'lee-t', since: since('merged') })]),
      NOW,
      lists.newListsUi(null),
      route('approved'),
    )
    assert.deepEqual(headings(full), ['Pull request', 'What PRowlet did', 'Now', 'When', 'Actions'])
  })

  it('are column headers of the table, and a stacked row names its own cells', () => {
    const view = lists.finishedView(
      finDoc([fin(1, { author: 'lee-t' })]),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    assert.ok(
      flat(byClass(view, 'lhead'))
        .filter((n) => n.tag === 'th')
        .every((n) => n.attrs['scope'] === 'col'),
    )
    assert.match(textOf(byClass(view, 'who')[0] ?? null), /^Author: lee-t$/)
  })
})

describe("a group's page", () => {
  it('has a focusable title, a way back, and the table with the first row selected and previewed', () => {
    const view = lists.groupPageView(pageDoc(), NOW)
    const h1 = flat(view).find((n) => n.tag === 'h1')
    assert.equal(textOf(h1 ?? null), 'Blockers')
    assert.equal(h1?.attrs['tabindex'], '-1')
    assert.deepEqual(render.unkeyedFocusables(view), [])
    const rows = byClass(view, 'lrow')
    assert.equal(rows.length, 3)
    assert.deepEqual(
      rows.map((r) => r.attrs['aria-current'] ?? null),
      ['true', null, null],
    )
    assert.match(textOf(rows[0] ?? null), /1 blocker.*2 major/)
    assert.equal(
      flat(view).find((n) => n.attrs['data-key'] === 'page-back')?.attrs['href'],
      '#/needs-you',
    )
  })

  it('previews the selected pull request: its findings with severity, where, title and which pass found it, and its links', () => {
    const view = lists.groupPageView(pageDoc(), NOW)
    const preview = flat(view).find((n) => n.tag === 'aside') as Node
    const text = textOf(preview)
    assert.match(text, /acme\/api#101/)
    assert.match(text, /Draft ready · 3 findings/)
    assert.match(text, /Change 1/)
    assert.match(text, /Blocker.*src\/a\.ts:88.*The limit runs after the insert.*Found by security/)
    assert.match(text, /Major.*src\/b\.ts.*The 429 has no Retry-After header.*Found by trace/)
    assert.match(text, /2 more findings not shown/)
    const links = flat([preview]).filter((n) => n.tag === 'a')
    assert.deepEqual(
      links.map((l) => l.attrs['href']),
      ['#/pull/acme/api/101', 'https://github.com/acme/api/pull/101'],
    )
    assert.match(text, /Review again/)
    assert.match(text, /Dismiss/)
  })

  it('labels a worst finding that is outside the changed files', () => {
    const top = {
      severity: 'major',
      title: 'The guide is not updated',
      file: 'docs/guide.md',
      line: null,
      outside: { exists: true },
    }
    const doc = needsDoc({ rows: [waiting(1, { group: 'blockers', top })] })
    const view = lists.needsYouView(doc, NOW)
    assert.match(view.map(textOf).join('|'), /Not in the changed files: docs\/guide\.md/)
  })

  it('says in the preview how a finding outside the changed files goes away', () => {
    const doc = pageDoc()
    Object.assign((doc.rows[0] as { preview: { findings: object[] } }).preview.findings[0] ?? {}, {
      line: null,
      outside: { exists: false },
    })
    const text = lists.groupPageView(doc, NOW).map(textOf).join('|')
    assert.match(text, /No such file at this commit: /)
    assert.match(text, /It clears when the file is changed/)
  })

  it('previews the row chosen, and says so when a pull request has no finding recorded', () => {
    const second = lists.groupPageView(pageDoc(), NOW, { ...lists.newListsUi(null), selected: 2 })
    const preview = flat(second).find((n) => n.tag === 'aside') as Node
    assert.match(textOf(preview), /acme\/web#102/)
    assert.match(textOf(preview), /No record kept of a review of this pull request\./)
    const rows = byClass(second, 'lrow')
    assert.deepEqual(
      rows.map((r) => r.attrs['aria-current'] ?? null),
      [null, 'true', null],
    )
  })

  it('previews the first row when the one chosen has left the list', () => {
    const view = lists.groupPageView(pageDoc(), NOW, { ...lists.newListsUi(null), selected: 99 })
    assert.match(textOf(flat(view).find((n) => n.tag === 'aside') ?? null), /acme\/api#101/)
  })

  it('shows the reason of a group of your call in its preview', () => {
    const doc = pageDoc({ group: 'sensitive', part: 'call' })
    ;(doc.rows[0] as Row).why = 'The change touches workflow files.'
    ;(doc.rows[0] as Row).part = 'call'
    const text = textOf(flat(lists.groupPageView(doc, NOW)).find((n) => n.tag === 'aside') ?? null)
    assert.match(text, /Needs you/)
    assert.match(text, /The change touches workflow files\./)
  })

  it('filters by repository chip and moves the preview with it', () => {
    const view = lists.groupPageView(pageDoc(), NOW, {
      ...lists.newListsUi(null),
      repo: 'acme/web',
    })
    assert.equal(byClass(view, 'lrow').length, 1)
    assert.match(textOf(flat(view).find((n) => n.tag === 'aside') ?? null), /acme\/web#102/)
    assert.deepEqual(
      lists
        .visibleRows(pageDoc(), { ...lists.newListsUi(null), repo: 'acme/web' })
        .map((r) => r.id),
      [2],
    )
  })

  it('says the group is empty when nothing is in it', () => {
    const view = lists.groupPageView(pageDoc({ total: 0, rows: [], repos: [] }), NOW)
    assert.match(words(view), /Nothing in this group right now\./)
    // the screen keeps its two columns, and there is nothing to preview
    assert.deepEqual(
      flat(view)
        .filter((n) => n.tag === 'aside')
        .map((n) => n.attrs['class']),
      ['column-side'],
    )
    assert.equal(byClass(view, 'gcards').length, 0)
  })

  it('states its keys', () => {
    assert.match(
      words(lists.groupPageView(pageDoc(), NOW)),
      /Press j and k, or the arrows, to move\. Enter opens the pull request\./,
    )
  })
})

describe('the keyboard on a group page', () => {
  let rows: Row[] = []
  let ui: Ui
  before(() => {
    rows = pageDoc().rows as unknown as Row[]
    ui = lists.newListsUi(null)
  })

  it('moves with j and the down arrow, and k and the up arrow, and stops at the ends', () => {
    const one = lists.pressKey(ui, rows, 'j')
    assert.equal(one.ui.selected, 2)
    assert.equal(lists.pressKey(one.ui, rows, 'ArrowDown').ui.selected, 3)
    const end = lists.pressKey({ ...ui, selected: 3 }, rows, 'j')
    assert.equal(end.ui.selected, 3)
    assert.equal(lists.pressKey({ ...ui, selected: 3 }, rows, 'k').ui.selected, 2)
    assert.equal(lists.pressKey({ ...ui, selected: 2 }, rows, 'ArrowUp').ui.selected, 1)
    const top = lists.pressKey(ui, rows, 'k')
    assert.equal(top.ui, ui, 'nothing before the first row')
  })

  it('opens the pull request page of the selected row with Enter, and leaves any other key alone', () => {
    assert.equal(lists.pressKey({ ...ui, selected: 2 }, rows, 'Enter').open, '#/pull/acme/web/102')
    assert.equal(lists.pressKey(ui, rows, 'Enter').open, '#/pull/acme/api/101')
    const other = lists.pressKey(ui, rows, 'x')
    assert.deepEqual([other.ui === ui, other.open], [true, null])
  })

  it('does nothing without rows', () => {
    assert.deepEqual(lists.pressKey(ui, [], 'j'), { ui, open: null })
    assert.deepEqual(lists.pressKey(ui, [], 'Enter'), { ui, open: null })
  })

  it('selects a row by id, and ignores an id the page does not list', () => {
    assert.equal(lists.selectRow(ui, rows, 3).selected, 3)
    assert.equal(lists.selectRow(ui, rows, 99), ui)
    assert.equal(lists.selectedRow(rows, 3)?.id, 3)
    assert.equal(lists.selectedRow(rows, 99)?.id, 1)
    assert.equal(lists.selectedRow([], null), null)
  })
})

describe('the lists of the last 24 hours', () => {
  const route = (list: string) => render.parseRoute(`#/posted/${list}`)

  it('shows a focusable title, the four tabs with the true counts, and the sentence of the list', () => {
    const doc = finDoc([fin(1), fin(2)], {
      total: 38,
      outcomes: { commented: 38, approved: 27, noFindings: 15, failed: 6 },
    })
    const view = lists.finishedView(doc, NOW, lists.newListsUi(null), route('comments'))
    const h1 = flat(view).find((n) => n.tag === 'h1')
    assert.equal(textOf(h1 ?? null), 'Commented')
    assert.equal(h1?.attrs['tabindex'], '-1')
    const tabs = byClass(view, 'ftab').map((t) => [t.attrs['href'], textOf(t)])
    assert.deepEqual(tabs, [
      ['#/posted/comments', 'Commented38'],
      ['#/posted/approved', 'Approved27'],
      ['#/posted/no-findings', 'No findings15'],
      ['#/posted/failed', 'Failed6'],
    ])
    assert.equal(byClass(view, 'ftab on').length, 0)
    assert.equal(flat(view).filter((n) => n.attrs['aria-current'] === 'page').length, 1)
    assert.match(words(view), /Reviews PRowlet posted as comments in the last 24 hours\./)
    assert.deepEqual(render.unkeyedFocusables(view), [])
  })

  it('lists each row with its reference, title, what PRowlet posted by severity, author, when and menu', () => {
    const doc = finDoc([fin(1, { author: 'octocat' }), fin(2, { counts: { blocker: 1 } })])
    const rows = byClass(
      lists.finishedView(doc, NOW, lists.newListsUi(null), route('comments')),
      'lrow',
    )
    assert.equal(rows.length, 2)
    const first = textOf(rows[0] ?? null)
    assert.match(first, /acme\/api#201/)
    assert.match(first, /Done 1/)
    assert.match(first, /1 major.*2 minor/)
    assert.match(first, /octocat/)
    assert.match(first, /5 m/)
    assert.match(first, /Actions/)
    assert.match(textOf(rows[1] ?? null), /1 blocker/)
  })

  it('words a Comment with no findings, an approval with comments, a clean pull request and a failure', () => {
    const at = (list: string, row: unknown) =>
      textOf(
        byClass(
          lists.finishedView(finDoc([row]), NOW, lists.newListsUi(null), route(list)),
          'lrow',
        )[0] ?? null,
      )
    assert.match(
      at(
        'comments',
        fin(1, { counts: null, why: 'Not approved because: another reviewer asked for changes.' }),
      ),
      /Comment posted.*Another reviewer asked for changes\./,
    )
    assert.match(at('approved', fin(1, { kind: 'approved', counts: null })), /Approved/)
    assert.match(
      at(
        'approved',
        fin(1, {
          kind: 'approved',
          counts: { minor: 1 },
          withComments: true,
          why: 'Approved with 1 minor finding (balanced mode).',
        }),
      ),
      /Approved with comments 1 minor/,
    )
    assert.match(
      at('no-findings', fin(1, { kind: 'no_findings', counts: null })),
      /Nothing found, nothing posted/,
    )
    assert.match(
      at('failed', fin(1, { kind: 'failed', counts: null, why: 'The review did not finish.' })),
      /Review did not finish.*The review did not finish\./,
    )
  })

  it('says what did not happen when the list is empty, and that these are the newest when it was cut', () => {
    const empty = lists.finishedView(finDoc([]), NOW, lists.newListsUi(null), route('failed'))
    assert.match(words(empty), /No review failed in the last 24 hours\./)
    const cut = lists.finishedView(
      finDoc([fin(1)], { total: 500, truncated: true }),
      NOW,
      lists.newListsUi(null),
      route('failed'),
    )
    assert.match(words(cut), /These are the newest 1 of 500\./)
    assert.doesNotMatch(
      words(lists.finishedView(finDoc([fin(1)]), NOW, lists.newListsUi(null), route('failed'))),
      /These are the newest/,
    )
  })

  it('shows why pull requests were not approved on Approved only, and only when some were not', () => {
    const held = {
      count: 3,
      cut: false,
      reasonCount: 1,
      reasons: [{ sentence: 'A check failed', count: 3, pulls: ['acme/api#3'] }],
    }
    const approved = lists.finishedView(
      finDoc([fin(1, { kind: 'approved' })], { held }),
      NOW,
      lists.newListsUi(null),
      route('approved'),
    )
    assert.match(words(approved), /Why not approved3 pull requestsA check failed3api #3and 2 more/)
    assert.equal(
      flat(approved).find((n) => n.attrs['data-key'] === 'held-0-acme/api#3')?.attrs['href'],
      '#/pull/acme/api/3',
    )
    const other = lists.finishedView(
      finDoc([fin(1)], { held }),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    assert.doesNotMatch(words(other), /Why not approved/)
    const none = lists.finishedView(
      finDoc([fin(1, { kind: 'approved' })], { held: { count: 0, cut: false, reasons: [] } }),
      NOW,
      lists.newListsUi(null),
      route('approved'),
    )
    assert.doesNotMatch(words(none), /Why not approved/)
  })

  it('says the held count covers the newest Comment reviews when they were cut', () => {
    const held = {
      count: 3,
      cut: true,
      reasonCount: 1,
      reasons: [{ sentence: 'X', count: 3, pulls: [] }],
    }
    const view = lists.finishedView(
      finDoc([fin(1, { kind: 'approved' })], { held }),
      NOW,
      lists.newListsUi(null),
      route('approved'),
    )
    assert.match(words(view), /From the newest comments only\./)
  })

  it('leaves out the author column when no row of the list has an author', () => {
    const view = (rows: unknown[]) =>
      lists.finishedView(finDoc(rows), NOW, lists.newListsUi(null), route('comments'))
    assert.equal(byClass(view([fin(1), fin(2)]), 'who').length, 0)
    assert.equal(byClass(view([fin(1), fin(2, { author: 'octocat' })]), 'who').length, 1)
  })

  it('leaves out columns the records cannot fill: nothing about what happened since', () => {
    const [, , body] = lists.finishedView(
      finDoc([fin(1)]),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    // the table and the side cards: the strip above them always has its four figures
    assert.doesNotMatch(
      textOf(body ?? null),
      /Since then|New commit|Merged|Taken back|comes next|later version/i,
    )
  })
})

describe('the severity words', () => {
  it('name each severity once, in order, and nothing for no findings', () => {
    const parts = lists.severityParts({ nit: 2, blocker: 1, question: 2 })
    assert.deepEqual(parts.map(textOf), ['1 blocker', '2 nits', '2 questions'])
    assert.deepEqual(lists.severityParts(null), [])
    assert.deepEqual(lists.severityParts({}), [])
  })
})

describe('the routes of the list screens', () => {
  it('name every list screen, with the API path it reads', () => {
    const at = (hash: string) => {
      const r = render.parseRoute(hash)
      return [r['name'], r['title'], r['api']]
    }
    assert.deepEqual(at('#/needs-you'), ['needs', 'Needs you', '/api/lists/needs-you'])
    assert.deepEqual(at('#/needs-you/drafts'), ['needs', 'Needs you', '/api/lists/needs-you'])
    assert.deepEqual(at('#/needs-you/your-call'), ['needs', 'Needs you', '/api/lists/needs-you'])
    assert.deepEqual(at('#/needs-you/blockers'), [
      'group',
      'Blockers',
      '/api/lists/needs-you/blockers',
    ])
    assert.deepEqual(at('#/needs-you/too_big'), [
      'group',
      'Too big to review in full',
      '/api/lists/needs-you/too_big',
    ])
    assert.deepEqual(at('#/posted/comments'), ['finished', 'Commented', '/api/lists/changes'])
    assert.deepEqual(at('#/posted/approved'), ['finished', 'Approved', '/api/lists/approved'])
    assert.deepEqual(at('#/posted/no-findings'), [
      'finished',
      'No findings',
      '/api/lists/no-findings',
    ])
    assert.deepEqual(at('#/posted/failed'), ['finished', 'Failed', '/api/lists/failed'])
  })

  it('send an address that names no list to Home, so nothing but these paths is ever read', () => {
    for (const hash of [
      '#/needs-you/nonsense',
      '#/needs-you/../x',
      '#/needs-you/blockers/x',
      '#/posted',
      '#/posted/nope',
      '#/posted/comments/x',
      '#/needs-you/BLOCKERS',
    ])
      assert.equal(render.parseRoute(hash)['name'], 'home', hash)
  })

  it('give every sidebar list link an address that is a screen', () => {
    for (const href of Object.values(render.LIST_HREF))
      assert.notEqual(render.parseRoute(href)['name'], 'home', href)
  })
})

describe('the file', () => {
  const source = readFileSync(join(FOLDER, 'lists.js'), 'utf8')
  it('builds nodes and never markup', () => {
    assert.equal(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(source),
      false,
    )
  })

  it('is wired into the page: app.js draws the three list screens, reads chips, rows and keys, and resets on a new address', () => {
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    for (const needle of [
      "from './lists.js'",
      'needs: (doc, now) => needsYouView',
      'group: (doc, now) => groupPageView',
      'finished: (doc, now, route) => finishedView',
      'button[data-chip]',
      'clickedRowId(',
      'keyAction(',
      'settleUi(',
      'toggleFold(',
      'button[data-fold]',
      'selectionWords(',
      'listsUi = newListsUi(parseRoute(location.hash))',
      'sidebarView(inbox, location.hash)',
    ])
      assert.ok(app.includes(needle), needle)
  })
})

// A stand-in for an element: `closest` answers for the selectors a guard asks, by the tag, role or attribute it is.
const element = (...names: string[]) => ({
  dataset: {} as Record<string, string>,
  closest: (selector: string) =>
    selector
      .split(',')
      .map((part) => part.trim().replace(/:not\(.*$/, ''))
      .some((part) => names.includes(part))
      ? element(...names)
      : null,
})

describe('which keys the group page takes', () => {
  const rows = pageDoc().rows as unknown as Row[]
  let ui: Ui
  before(() => {
    ui = lists.newListsUi(null)
  })
  const press = (event: KeyLike, dialogOpen = false) =>
    lists.keyAction(event, ui, rows, { dialogOpen })

  it('moves the selection on j and the arrows, opens on Enter, and says it handled each', () => {
    const down = press({ key: 'j', target: element() })
    assert.deepEqual([down.ui.selected, down.open, down.handled], [2, null, true])
    const open = press({ key: 'Enter', target: element() })
    assert.deepEqual([open.open, open.handled], ['#/pull/acme/api/101', true])
    const end = lists.keyAction({ key: 'k', target: element() }, ui, rows, { dialogOpen: false })
    assert.deepEqual([end.ui === ui, end.handled], [true, true], 'the key is still taken at an end')
  })

  it('leaves a key typed into an input, a textarea, a select or an editable element to the browser', () => {
    for (const tag of ['input', 'textarea', 'select', '[contenteditable]']) {
      for (const key of ['j', 'k', 'ArrowDown', 'Enter']) {
        const result = press({ key, target: element(tag) })
        assert.deepEqual([result.ui === ui, result.open, result.handled], [true, null, false], tag)
      }
    }
  })

  it('leaves every key alone while the confirmation dialog is open', () => {
    const result = press({ key: 'j', target: element() }, true)
    assert.deepEqual([result.ui === ui, result.open, result.handled], [true, null, false])
    assert.equal(press({ key: 'Enter', target: element() }, true).open, null)
  })

  it('leaves Enter on a link, a button or a summary to that control, but still moves on j', () => {
    for (const tag of ['a', 'button', 'summary']) {
      const enter = press({ key: 'Enter', target: element(tag) })
      assert.deepEqual([enter.open, enter.handled], [null, false], tag)
    }
    assert.equal(press({ key: 'j', target: element('button') }).ui.selected, 2)
  })

  it('leaves a key pressed with Control, Meta, Alt or Shift to the browser', () => {
    for (const flag of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey'])
      for (const key of ['j', 'ArrowUp', 'Enter']) {
        const result = press({ key, [flag]: true, target: element() })
        assert.deepEqual([result.ui === ui, result.open, result.handled], [true, null, false], flag)
      }
  })

  it('leaves other keys alone, and copes with an event that has no target', () => {
    assert.equal(press({ key: 'x', target: element() }).handled, false)
    assert.equal(press({ key: 'j' }).ui.selected, 2)
    assert.equal(press({ key: 'j', target: null }).ui.selected, 2)
  })
})

describe('a click on a row', () => {
  const row = (id: string) => ({ dataset: { row: id } })
  const click = (inside: string[], id = '2') => ({
    closest: (selector: string) => {
      if (inside.includes('control') && selector.startsWith('a, button')) return {}
      return selector === '[data-row]' ? row(id) : null
    },
  })

  it('chooses the row it was on', () => {
    assert.equal(lists.clickedRowId(click([])), 2)
  })

  it('chooses nothing when it was on a link, a button, a summary or an open menu in the row', () => {
    assert.equal(lists.clickedRowId(click(['control'])), null)
  })

  it('chooses nothing outside a row, on a row with no number, or with no target', () => {
    assert.equal(lists.clickedRowId({ closest: () => null }), null)
    assert.equal(lists.clickedRowId(click([], 'x')), null)
    assert.equal(lists.clickedRowId(null), null)
    assert.equal(lists.clickedRowId(undefined), null)
  })
})

describe('what the live region says when the selection moves', () => {
  const rows = pageDoc().rows as unknown as Row[]

  it('names the pull request, its place, and that Enter opens it', () => {
    assert.equal(
      lists.selectionWords(rows, 2),
      'acme/web#102, Change 2, 2 of 3. Press Enter to open it.',
    )
    assert.match(lists.selectionWords(rows, null) ?? '', /^acme\/api#101, Change 1, 1 of 3\./)
  })

  it('says nothing without rows', () => {
    assert.equal(lists.selectionWords([], null), null)
  })
})

describe('a chosen filter that the document no longer lists', () => {
  let ui: Ui
  before(() => {
    ui = lists.newListsUi(null)
  })

  it('drops a repository whose last item left, and keeps one that is still listed', () => {
    assert.equal(lists.settleUi({ ...ui, repo: 'acme/gone' }, needsDoc()).repo, null)
    const kept = { ...ui, repo: 'acme/web' }
    assert.equal(lists.settleUi(kept, needsDoc()), kept)
  })

  it('drops a group, or the Drafts ready or Your call part, that has nothing left', () => {
    assert.equal(lists.settleUi({ ...ui, group: 'forks' }, needsDoc()).group, 'all')
    const noCalls = needsDoc({ yourCall: 0 })
    assert.equal(lists.settleUi({ ...ui, group: 'call' }, noCalls).group, 'all')
    const noDrafts = needsDoc({ drafts: 0 })
    assert.equal(lists.settleUi({ ...ui, group: 'draft' }, noDrafts).group, 'all')
    const kept = { ...ui, group: 'blockers' }
    assert.equal(lists.settleUi(kept, needsDoc()), kept)
    const keptPart = { ...ui, group: 'call' }
    assert.equal(lists.settleUi(keptPart, needsDoc()), keptPart)
  })

  it('leaves the rest of the state, and a group page or a finished list, as it was', () => {
    const state = { ...ui, selected: 3, menu: 'gh-3', repo: 'acme/gone' }
    const settled = lists.settleUi(state, needsDoc())
    assert.deepEqual([settled.selected, settled.menu, settled.group], [3, 'gh-3', 'all'])
    assert.equal(lists.settleUi({ ...ui, group: 'blockers' }, pageDoc()).group, 'blockers')
    assert.equal(lists.settleUi({ ...ui, repo: 'acme/gone' }, pageDoc()).repo, null)
    const finished = { ...ui, group: 'forks' }
    assert.equal(lists.settleUi(finished, finDoc([fin(1)])), finished)
  })

  it('lets the owner leave a repository chip with All repositories on Needs you and on a group page', () => {
    const doc = needsDoc()
    const chosen = lists.chooseChip(ui, 'repo:acme/web', doc)
    assert.equal(chosen.repo, 'acme/web')
    assert.equal(lists.chooseChip(chosen, 'repo:', doc).repo, null)
    const labelled = (view: Node[]) =>
      byClass(view, 'chip')
        .filter((c) => c.attrs['data-chip'] === 'repo:')
        .map(textOf)
    assert.deepEqual(labelled(lists.needsYouView(doc, NOW, chosen)), ['All repositories4'])
    assert.deepEqual(labelled(lists.groupPageView(pageDoc(), NOW, chosen)), ['All repositories3'])
    const pressed = (view: Node[]) =>
      byClass(view, 'chip')
        .filter((c) => c.attrs['data-chip'] === 'repo:')
        .map((c) => c.attrs['aria-pressed'])
    assert.deepEqual(pressed(lists.needsYouView(doc, NOW, chosen)), ['false'])
    assert.deepEqual(pressed(lists.needsYouView(doc, NOW, ui)), ['true'])
  })

  it('counts every kind chip from the chosen repository, and from every repository when none is chosen', () => {
    const doc = needsDoc()
    const kinds = (view: Node[]) =>
      byClass(view, 'chip')
        .filter((c) => String(c.attrs['data-chip']).startsWith('group:'))
        .map(textOf)
    assert.deepEqual(kinds(lists.needsYouView(doc, NOW, ui)), [
      'All4',
      'Drafts ready3',
      'Your call1',
    ])
    const web = lists.chooseChip(ui, 'repo:acme/web', doc)
    assert.deepEqual(kinds(lists.needsYouView(doc, NOW, web)), [
      'All1',
      'Drafts ready1',
      'Your call0',
    ])
    const api = lists.chooseChip(ui, 'repo:acme/api', doc)
    assert.deepEqual(kinds(lists.needsYouView(doc, NOW, api)), [
      'All3',
      'Drafts ready2',
      'Your call1',
    ])
    // a repository with more items than the page holds of it says so with a plus
    const moreRepos = [
      { repo: 'acme/api', count: 3 },
      { repo: 'acme/web', count: 6 },
    ]
    const cut = lists.needsYouView(needsDoc({ total: 9, repos: moreRepos }), NOW, web)
    assert.deepEqual(kinds(cut).slice(1), ['Drafts ready1+', 'Your call0+'])
    // the page is cut, but every row of the chosen repository is on it: the counts are exact
    const whole = lists.needsYouView(needsDoc({ total: 9 }), NOW, web)
    assert.deepEqual(kinds(whole).slice(1), ['Drafts ready1', 'Your call0'])
  })

  it('draws no repository chips on Needs you when no repository is listed', () => {
    const view = lists.needsYouView(needsDoc({ repos: [] }), NOW)
    assert.equal(byClass(view, 'chip').filter((c) => c.attrs['data-chip'] === 'repo:').length, 0)
  })
})

describe('whose findings the preview shows', () => {
  const previewText = (preview: unknown) => {
    const doc = pageDoc()
    ;(doc.rows[0] as Row)['preview'] = preview
    return textOf(flat(lists.groupPageView(doc, NOW)).find((n) => n.tag === 'aside') ?? null)
  }
  const finding = { severity: 'major', title: 'A title', file: 'src/a.ts', line: 1, lens: 'trace' }

  it("says the findings are from this review when the record is the draft's", () => {
    const text = previewText({ findings: [finding], more: 0, from: 'review' })
    assert.match(text, /Findings from this review/)
    assert.doesNotMatch(text, /newest review/)
  })

  it('says the findings are from the newest review when the record may be another one', () => {
    assert.match(
      previewText({ findings: [finding], more: 0, from: 'newest' }),
      /Findings from the newest review.*A title/,
    )
  })

  it('says no record was kept, and not that the review found nothing', () => {
    const text = previewText({ findings: [], more: 0, from: 'none' })
    assert.match(text, /No record kept of a review of this pull request\./)
    assert.doesNotMatch(text, /recorded no findings/)
  })

  it('says a record with no kept finding recorded none', () => {
    assert.match(
      previewText({ findings: [], more: 0, from: 'review' }),
      /Findings from this review.*That review recorded no findings\./,
    )
  })
})

describe('a severity word that is not one of the five', () => {
  it('is drawn grey and as it is, and a name from the object prototype is not a severity', () => {
    for (const odd of ['constructor', '__proto__', 'toString']) {
      const doc = pageDoc()
      ;(doc.rows[0] as Row)['preview'] = {
        findings: [{ severity: odd, title: 'T', file: 'f.ts', line: null, lens: '' }],
        more: 0,
        from: 'review',
      }
      ;(doc.rows[0] as Row)['top'] = { severity: odd, title: 'T', file: 'f.ts', line: null }
      const view = lists.groupPageView(doc, NOW)
      const preview = flat(view).find((n) => n.tag === 'aside') as Node
      const finding = byClass([preview], 'pf-h')[0] as Node
      assert.equal(textOf(byClass([finding], 'pf-sev')[0] ?? null), odd)
      assert.ok(byClass([finding], 'mk').every((m) => String(m.attrs['class']).endsWith(' grey')))
      const row = byClass(view, 'sub')[0] as Node
      assert.ok(byClass([row], 'mk').every((m) => String(m.attrs['class']).endsWith(' grey')))
    }
  })
})

describe('the reasons kept from approval', () => {
  const approvedView = (held: unknown) =>
    lists.finishedView(
      finDoc([fin(1, { kind: 'approved' })], { held }),
      NOW,
      lists.newListsUi(null),
      render.parseRoute('#/posted/approved'),
    )
  const reasons = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      sentence: `Reason ${i}`,
      count: 1,
      pulls: [],
    }))

  it('says how many more reasons there are when the list was cut', () => {
    const text = words(
      approvedView({ count: 12, cut: false, reasonCount: 11, reasons: reasons(8) }),
    )
    assert.match(text, /Why not approved12 pull requests/)
    assert.match(text, /and 3 more reasons/)
  })

  it('says "1 more reason" for one, and nothing when every reason is listed', () => {
    assert.match(
      words(approvedView({ count: 9, cut: false, reasonCount: 9, reasons: reasons(8) })),
      /and 1 more reason(?!s)/,
    )
    assert.doesNotMatch(
      words(approvedView({ count: 8, cut: false, reasonCount: 8, reasons: reasons(8) })),
      /more reason/,
    )
  })
})

describe('an approval that carried comments', () => {
  it('is known by the flag of the document, not by the words of its sentence', () => {
    const at = (row: unknown) =>
      textOf(
        byClass(
          lists.finishedView(
            finDoc([row]),
            NOW,
            lists.newListsUi(null),
            render.parseRoute('#/posted/approved'),
          ),
          'lrow',
        )[0] ?? null,
      )
    const sentence = 'Approved with 1 minor finding (balanced mode).'
    assert.doesNotMatch(
      at(fin(1, { kind: 'approved', counts: null, why: sentence, withComments: false })),
      /Approved with comments/,
    )
    assert.match(
      at(
        fin(1, { kind: 'approved', counts: null, why: 'Words that changed.', withComments: true }),
      ),
      /Approved with comments/,
    )
  })
})

describe('one source for the names', () => {
  const read = (name: string) => readFileSync(join(FOLDER, name), 'utf8')

  it("keeps each group name in render.js, and the finished lists' titles out of lists.js", () => {
    const all = ['render.js', 'home.js', 'lists.js', 'app.js'].map(read).join('\n')
    for (const phrase of ['Sensitive or workflow files', 'Too big to review in full'])
      assert.equal(all.split(`'${phrase}'`).length - 1, 1, phrase)
    for (const title of ['Commented', 'No findings', 'Failed'])
      assert.equal(read('lists.js').includes(`'${title}'`), false, title)
  })

  it('draws the title of a finished list from the shared table', () => {
    const route = (name: string) => render.parseRoute(`#/posted/${name}`)
    for (const [name, list] of Object.entries(render.FINISHED_ROUTES)) {
      const view = lists.finishedView(
        finDoc([fin(1)], { outcomes: { commented: 1, approved: 2, noFindings: 3, failed: 4 } }),
        NOW,
        lists.newListsUi(null),
        route(name),
      )
      const h1 = flat(view).find((n) => n.tag === 'h1') as Node
      assert.equal(textOf(h1), list.title)
    }
  })
})

describe('folding a group of Needs you to its heading', () => {
  let ui: Ui
  before(() => {
    ui = lists.newListsUi(null)
  })
  const groupRows = (view: Node[], key: string): Node[] =>
    byClass(
      flat(view).filter((n) => n.attrs['aria-labelledby'] === `lg-${key}`),
      'lrow',
    )
  const foldButton = (view: Node[], key: string): Node =>
    flat(view).find((n) => n.attrs['data-fold'] === key) as Node

  it('starts with every group open, each with a Hide button that says it is expanded', () => {
    assert.deepEqual(ui.folded, [])
    const view = lists.needsYouView(needsDoc(), NOW, ui)
    assert.equal(groupRows(view, 'blockers').length, 2)
    const button = foldButton(view, 'blockers')
    assert.equal(button.attrs['aria-expanded'], 'true')
    assert.match(textOf(button), /^Hide: Blockers$/)
    assert.deepEqual(render.unkeyedFocusables(view), [])
  })

  it('hides the rows of a folded group and keeps its heading, count and Open group link', () => {
    const folded = lists.toggleFold(ui, 'blockers')
    assert.deepEqual(folded.folded, ['blockers'])
    const view = lists.needsYouView(needsDoc(), NOW, folded)
    assert.equal(groupRows(view, 'blockers').length, 0)
    assert.equal(groupRows(view, 'majors').length, 1, 'the other groups stay open')
    const button = foldButton(view, 'blockers')
    assert.equal(button.attrs['aria-expanded'], 'false')
    assert.match(textOf(button), /^Show: Blockers$/)
    assert.deepEqual(byClass(view, 'lgroup-name').map(textOf).slice(0, 1), ['Blockers'])
    assert.ok(flat(view).some((n) => n.attrs['href'] === '#/needs-you/blockers'))
    assert.ok(words(view).includes('Blockers'))
  })

  it('opens it again when pressed twice, and ignores a name that is not a group', () => {
    const once = lists.toggleFold(ui, 'blockers')
    assert.deepEqual(lists.toggleFold(once, 'blockers').folded, [])
    assert.equal(lists.toggleFold(ui, 'nonsense'), ui)
    assert.equal(lists.toggleFold(ui, undefined), ui)
    assert.deepEqual(
      lists.toggleFold({ group: 'all', repo: null, selected: null, menu: null }, 'majors').folded,
      ['majors'],
    )
  })
})

describe('an empty Backlog', () => {
  it('says once that nothing is in it, and claims no review that never ran', () => {
    const view = lists.backlogView({ rows: [], total: 0, truncated: false }, NOW)
    const said = words(view)
    assert.equal(said.split('Nothing is in the backlog.').length, 2, said)
    assert.doesNotMatch(said, /reviewed (every|all)|all reviewed|caught up/i)
  })
})

describe('what happened since, on Changes asked and Approved', () => {
  const route = (list: string) => render.parseRoute(`#/posted/${list}`)
  const since = (word: string) => ({ word, asOf: '2026-11-25T20:30:00.000Z' })
  const nowOf = (view: Node[]): string[] =>
    byClass(view, 'now').map((n) => textOf(n).replace(/^Now: /, ''))

  it('draws a Now cell on each row of the lists that have one, with the word and the time of the read behind it', () => {
    const rows = [
      fin(1, { since: since('merged') }),
      fin(2, { since: since('new commits since') }),
      fin(3, { since: null }),
    ]
    const view = lists.finishedView(finDoc(rows), NOW, lists.newListsUi(null), route('comments'))
    assert.deepEqual(nowOf(view), ['merged', 'new commits', '–'])
    const cells = byClass(view, 'now')
    assert.match(String(cells[0]?.attrs['title']), /^When PRowlet last looked, /)
    assert.match(
      String(cells[2]?.attrs['title']),
      /has not looked at this pull request again since\./,
    )
    // three rows and the column heading
    assert.equal(byClass(view, 'c-now').length, 4)
    assert.deepEqual(render.unkeyedFocusables(view), [])
  })

  it('keeps the Approved side panel beside the table, never a column of its rows', () => {
    const held = { count: 1, cut: false, reasonCount: 0, reasons: [] }
    const view = lists.finishedView(
      finDoc([fin(1, { since: since('no change') })], { held }),
      NOW,
      lists.newListsUi(null),
      route('approved'),
    )
    const side = byClass(view, 'column-side')
    assert.equal(byClass(side, 'lheld').length, 1)
    assert.equal(byClass(byClass(view, 'ltable'), 'lheld').length, 0)
  })

  it('says in the title of a word that rests on the jobs alone that it has no read time', () => {
    const view = lists.finishedView(
      finDoc([fin(1, { since: { word: 'follow-up queued', asOf: null } })]),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    const [cell] = byClass(view, 'now')
    assert.match(String(cell?.attrs['title']), /own record of its reviews/)
    assert.deepEqual(nowOf(view), ['in line again'])
  })

  it('names the column for a screen reader on every cell', () => {
    const view = lists.finishedView(
      finDoc([fin(1, { since: since('no change') })]),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    const [cell] = byClass(view, 'now')
    assert.ok(cell !== undefined && textOf(cell).startsWith('Now: '))
  })

  it('draws every word the document can carry, as text', () => {
    const words = [
      'new commits since',
      'follow-up queued',
      'follow-up reviewed',
      'approved after the fix',
      'merged',
      'closed',
      'approval withdrawn',
      'no change',
    ]
    const rows = words.map((w, i) => fin(i + 1, { since: since(w) }))
    const view = lists.finishedView(finDoc(rows), NOW, lists.newListsUi(null), route('comments'))
    assert.deepEqual(nowOf(view), [
      'new commits',
      'in line again',
      'reviewed again',
      'approved since',
      'merged',
      'closed',
      'taken back',
      'still open',
    ])
  })

  it('draws a word it does not know as text only, and a hostile one is never markup', () => {
    const view = lists.finishedView(
      finDoc([fin(1, { since: since('<img src=x onerror=alert(1)>') })]),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    assert.deepEqual(nowOf(view), ['<img src=x onerror=alert(1)>'])
    assert.equal(flat(view).filter((n) => n.tag === 'img').length, 0)
  })

  it('has no Now cell on a list whose rows carry no word', () => {
    const view = lists.finishedView(finDoc([fin(1)]), NOW, lists.newListsUi(null), route('failed'))
    assert.equal(byClass(view, 'now').length, 0)
    assert.equal(byClass(view, 'c-now').length, 0)
  })

  it('counts what became of each approval: one with new commits or not read again is still open', () => {
    const words = ['merged', 'no change', 'new commits since', 'approval withdrawn', 'closed']
    const rows = [
      ...words.map((word, i) => fin(i + 1, { kind: 'approved', since: since(word) })),
      fin(6, { kind: 'approved', since: null }),
    ]
    const doc = finDoc(rows, {
      name: 'approved',
      held: { count: 7, cut: false, reasonCount: 0, reasons: [] },
    })
    const view = lists.finishedView(doc, NOW, lists.newListsUi(null), route('approved'))
    assert.deepEqual(byClass(view, 'strip-cell').map(textOf), [
      'Still open3not seen merged or closed',
      'Merged1since the approval',
      'Taken back1by PRowlet',
      'Not approved7got comments instead',
    ])
    assert.deepEqual(render.unkeyedFocusables(view), [])
  })

  it('keeps four figures over every list, and Not approved is 0 when the document names none held', () => {
    const none = lists.finishedView(
      finDoc([fin(1)]),
      NOW,
      lists.newListsUi(null),
      route('comments'),
    )
    assert.deepEqual(byClass(none, 'strip-label').map(textOf), [
      'Still open',
      'Merged',
      'Approved since',
      'To fix first',
    ])
    const doc = finDoc([], { name: 'approved' })
    const view = lists.finishedView(doc, NOW, lists.newListsUi(null), route('approved'))
    assert.equal(
      textOf(byClass(view, 'strip-cell')[3] ?? null),
      'Not approved0got comments instead',
    )
  })
})

describe('the Changes asked list', () => {
  const route = () => render.parseRoute('#/posted/requested')
  const request = (stands: boolean) => ({
    stands,
    label: stands ? 'Request stands' : 'Request taken back',
    detail: stands
      ? "PRowlet's request for changes on commit a1a1a1a is still on the pull request."
      : "PRowlet's request for changes on commit a1a1a1a is taken back: you dismissed the findings it rested on.",
    head: 'a'.repeat(40),
    at: ago(MIN),
  })
  const doc = finDoc(
    [
      fin(1, {
        why: 'Requested changes: 1 blocker.',
        counts: { blocker: 1 },
        request: request(true),
      }),
      fin(2, { why: 'Requested changes: 2 major.', counts: null, request: request(false) }),
    ],
    {
      name: 'requested',
      total: 2,
      outcomes: { commented: 38, requested: 2, approved: 27, noFindings: 15, failed: 6 },
    },
  )

  it('is a route of its own, with its own title and tone', () => {
    assert.equal(route()['name'], 'finished')
    assert.equal(route()['title'], 'Changes asked')
    assert.equal(route()['api'], '/api/lists/requested')
    assert.equal(render.FINISHED_ROUTES['requested']?.outcome, 'requested')
    assert.equal(render.LIST_HREF['requested'], '#/posted/requested')
  })

  it('says each row is a request and whether it stands or was taken back, and not a Comment', () => {
    const view = lists.finishedView(doc, NOW, lists.newListsUi(null), route())
    const h1 = flat(view).find((n) => n.tag === 'h1')
    assert.equal(textOf(h1 ?? null), 'Changes asked')
    const text = words(view)
    assert.match(text, /Request stands/)
    assert.match(text, /Request taken back/)
    assert.match(text, /Requested changes: 1 blocker\./)
    assert.doesNotMatch(text, /Comment posted/)
    assert.match(text, /Pull requests PRowlet asked changes on in the last 24 hours\./)
    assert.deepEqual(render.unkeyedFocusables(view), [])
  })

  it('shows its tab only when it has rows or is the list on show, and counts it apart from Commented', () => {
    const withRequests = lists.finishedView(doc, NOW, lists.newListsUi(null), route())
    const tabs = byClass(withRequests, 'ftab').concat(byClass(withRequests, 'ftab on'))
    const named = tabs.map((t) => textOf(t))
    assert.ok(named.includes('Changes asked2'))
    assert.ok(named.includes('Commented38'))
    const none = lists.finishedView(
      finDoc([fin(1)]),
      NOW,
      lists.newListsUi(null),
      render.parseRoute('#/posted/comments'),
    )
    const noneTabs = byClass(none, 'ftab')
      .concat(byClass(none, 'ftab on'))
      .map((t) => textOf(t))
    assert.ok(!noneTabs.some((t) => t.startsWith('Changes asked')))
  })

  it('tells a Comment row from a request row by its words in the Commented list too', () => {
    const view = lists.finishedView(
      finDoc([fin(1, { why: 'Not approved because: a check is failing.' })]),
      NOW,
      lists.newListsUi(null),
      render.parseRoute('#/posted/comments'),
    )
    assert.doesNotMatch(words(view), /Changes asked/)
  })
})

describe('the figures over a list', () => {
  const cells = (view: Node[]): string[] => byClass(view, 'strip-cell').map(textOf)
  const route = (list: string) => render.parseRoute(`#/posted/${list}`)
  const finished = (list: string, rows: unknown[], over: Record<string, unknown> = {}) =>
    lists.finishedView(finDoc(rows, over), NOW, lists.newListsUi(null), route(list))
  const at = (word: string) => ({ word, asOf: '2026-11-25T20:30:00.000Z' })
  /** The same pull request, listed again by an older review of it. */
  const older = (id: number, of: number, over: Record<string, unknown> = {}) =>
    fin(id, { number: 200 + of, ...over })

  it('counts what waits on Needs you, and dashes the longest wait when nothing does', () => {
    assert.deepEqual(cells(lists.needsYouView(needsDoc(), NOW)), [
      'Needs you4waiting now',
      'Drafts ready3for you to post or drop',
      'Your call1nothing was posted',
      'Waiting longest4 hsince it was left to you',
    ])
    const none = needsDoc({ total: 0, drafts: 0, yourCall: 0, groups: [], repos: [], rows: [] })
    assert.deepEqual(
      cells(lists.needsYouView(none, NOW)).map((words) => words.slice(0, words.indexOf(' ') + 3)),
      cells(lists.needsYouView(needsDoc(), NOW)).map((words) =>
        words.slice(0, words.indexOf(' ') + 3),
      ),
      'the same four figures, in the same order',
    )
    assert.match(cells(lists.needsYouView(none, NOW))[0] ?? '', /^Needs you0/)
    assert.match(cells(lists.needsYouView(none, NOW))[3] ?? '', /^Waiting longest–/)
  })

  it("counts a group's page, with rows and with none", () => {
    assert.deepEqual(cells(lists.groupPageView(pageDoc(), NOW)), [
      'In this group3waiting on you now',
      'Repositories2with at least one',
      'Authors1who asked for your review',
      'Waiting longest3 hsince it was left to you',
    ])
    const none = lists.groupPageView(pageDoc({ total: 0, rows: [], repos: [] }), NOW)
    assert.deepEqual(cells(none), [
      'In this group0waiting on you now',
      'Repositories0with at least one',
      'Authors0who asked for your review',
      'Waiting longest–since it was left to you',
    ])
  })

  it("narrows a group's figures to the chosen repository, and marks an author count the page cut", () => {
    const doc = pageDoc({
      total: 80,
      repos: [
        { repo: 'acme/api', count: 60 },
        { repo: 'acme/web', count: 20 },
      ],
    })
    const all = cells(lists.groupPageView(doc, NOW))
    assert.deepEqual(all.slice(0, 3), [
      'In this group80waiting on you now',
      'Repositories2with at least one',
      'Authors1+who asked for your review',
    ])
    const chosen = lists.chooseChip(lists.newListsUi(null), 'repo:acme/web', doc)
    assert.deepEqual(cells(lists.groupPageView(doc, NOW, chosen)).slice(0, 2), [
      'In this group20waiting on you now',
      'Repositories1with at least one',
    ])
  })

  it('marks what it counts over a cut list with a plus', () => {
    const rows = [fin(1, { since: at('merged') }), fin(2, { since: null })]
    for (const list of ['comments', 'approved'])
      assert.deepEqual(
        byClass(finished(list, rows, { total: 400, truncated: true }), 'strip-value')
          .slice(0, 2)
          .map(textOf),
        ['1+', '1+'],
        list,
      )
  })

  it("keeps the place of a group's rows and preview over a redraw, and names each reason's links apart", () => {
    const split = byClass(lists.groupPageView(pageDoc(), NOW), 'split')[0]
    assert.equal(split?.attrs['data-scroll'], 'split')
    const reason = (sentence: string) => ({ sentence, count: 1, pulls: ['acme/api#3'] })
    const held = { count: 1, cut: false, reasonCount: 2, reasons: [reason('One'), reason('Two')] }
    const keys = byClass(finished('approved', [], { held }), 'held-pull').map(
      (n) => n.attrs['data-key'],
    )
    assert.equal(keys.length, 2)
    assert.equal(new Set(keys).size, 2)
  })

  it('counts each commented pull request once, by its newest review', () => {
    const rows = [
      fin(1, { since: at('merged') }),
      // not looked at again since: open, and its major is still to fix
      fin(2, { since: null, counts: { major: 1 } }),
      fin(3, { since: at('approved after the fix') }),
      fin(4, { since: at('closed') }),
      fin(5, { since: at('no change'), counts: { minor: 3 } }),
      older(6, 1, { since: at('no change') }),
      older(7, 2, { since: null }),
    ]
    assert.deepEqual(cells(finished('comments', rows)), [
      'Still open2not seen merged or closed',
      'Merged1since the comments',
      'Approved since1after a fix',
      'To fix first1with a blocker or a major',
    ])
    assert.deepEqual(byClass(finished('comments', []), 'strip-value').map(textOf), [
      '0',
      '0',
      '0',
      '0',
    ])
  })

  it('counts the requests for changes once per pull request, its findings too', () => {
    const stands = { stands: true, label: 'Request stands', detail: 'x', head: 'a', at: ago(MIN) }
    const back = { ...stands, stands: false, label: 'Request taken back' }
    // not confirmed or not found on GitHub: neither stands nor was it taken back
    const lost = { ...stands, stands: false, label: 'Request not found' }
    const rows = [
      fin(4, { request: lost, counts: { minor: 1 } }),
      fin(1, { request: stands, counts: { blocker: 1 } }),
      fin(2, { request: back, counts: { major: 2 }, since: at('merged') }),
      older(3, 1, { request: stands, counts: { blocker: 1, major: 4 } }),
    ]
    assert.deepEqual(cells(finished('requested', rows)), [
      'Still asked1the request stands',
      'Merged1since the request',
      'Taken back1by PRowlet',
      'Serious findings3blockers and majors',
    ])
    assert.deepEqual(byClass(finished('requested', []), 'strip-value').map(textOf), [
      '0',
      '0',
      '0',
      '0',
    ])
  })

  it('has Approved figures of zero when nothing was approved', () => {
    const view = finished('approved', [])
    assert.deepEqual(byClass(view, 'strip-value').map(textOf), ['0', '0', '0', '0'])
  })

  for (const list of ['no-findings', 'failed']) {
    it(`counts the reviews, pull requests and cost of ${list}, a pull request reviewed twice once`, () => {
      const rows = [fin(1, { costUsd: 1 }), older(2, 1, { costUsd: 0.5 })]
      assert.deepEqual(cells(finished(list, rows)), [
        'Reviews2in the last 24 hours',
        'Pull requests1each counted once',
        'Repositories1with at least one',
        'Used$1.50at API prices, not a bill',
      ])
      assert.deepEqual(byClass(finished(list, []), 'strip-value').map(textOf), [
        '0',
        '0',
        '0',
        '$0.00',
      ])
    })
  }

  it('puts a plus on a cost that is only part of it, and says why', () => {
    const used = (rows: unknown[], over: Record<string, unknown> = {}) => {
      const cell = byClass(finished('failed', rows, over), 'strip-cell')[3] as Node
      return [textOf(cell), cell.attrs['title'] ?? null]
    }
    const unreported = 'At least this much: Claude did not report the cost of every step.'
    assert.deepEqual(used([fin(1, { costUsd: 1, costPartial: true })]), [
      'Used$1.00+at API prices, not a bill',
      unreported,
    ])
    assert.deepEqual(used([fin(1, { costUsd: 1 }), fin(2, { costUsd: null })]), [
      'Used$1.00+at API prices, not a bill',
      unreported,
    ])
    assert.deepEqual(used([fin(1, { costUsd: 1 })], { total: 300, truncated: true }), [
      'Used$1.00+at API prices, not a bill',
      'At least this much: only the listed reviews are counted.',
    ])
    assert.deepEqual(used([fin(1, { costUsd: null })]), ['Used–no cost was reported', null])
    assert.deepEqual(used([fin(1, { costUsd: 1 })]), ['Used$1.00at API prices, not a bill', null])
  })

  it('shows a tab for a rare result only while it holds something or is on show', () => {
    const tabs = (list: string, count: number) =>
      byClass(
        finished(list, [], {
          outcomes: {
            commented: 0,
            approved: 0,
            requested: count,
            noFindings: count,
            failed: count,
          },
        }),
        'ftab',
      ).map((t) => t.attrs['href'])
    const steady = ['#/posted/comments', '#/posted/approved']
    const rare = ['#/posted/requested', '#/posted/no-findings', '#/posted/failed']
    assert.deepEqual(tabs('comments', 0), steady)
    assert.deepEqual(tabs('comments', 1), [...steady, ...rare])
    for (const list of ['requested', 'no-findings', 'failed'])
      assert.deepEqual(tabs(list, 0), [...steady, `#/posted/${list}`], list)
  })
})
