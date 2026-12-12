// The Backlog list drawn from its document (rows, why, the cut, the empty state, Review now), and the parts of the
// window that lead to it. Fixtures are invented (acme/api).

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Lists = {
  backlogView(doc: unknown, now: number, ui?: unknown): Node[]
  newListsUi(route: unknown): unknown
}
type Render = {
  parseRoute(hash: string): Record<string, unknown>
  parseAction(data: Record<string, unknown>): Record<string, unknown> | null
  confirmView(
    action: Record<string, unknown>,
    doc: unknown,
    now?: number,
    today?: unknown,
  ): { title: string; text: string; confirm: string }
  LIST_HREF: Record<string, string>
  setShownZone(zone: unknown): boolean
}
let lists: Lists
let render: Render
before(async () => {
  lists = (await import(pathToFileURL(join(FOLDER, 'lists.js')).href)) as Lists
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const HOUR = 60 * 60_000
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
const byClass = (nodes: Node[], name: string): Node[] =>
  flat(nodes).filter((n) =>
    String(n.attrs['class'] ?? '')
      .split(' ')
      .includes(name),
  )

const row = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  repo: 'acme/api',
  number: 200 + id,
  title: `Pull ${id}`,
  author: 'sam',
  why: 'Open at the first start',
  at: ago(id * HOUR),
  ...over,
})
const doc = (rows: unknown[], over: Record<string, unknown> = {}) => ({
  version: 1,
  generatedAt: ago(0),
  total: rows.length,
  truncated: false,
  rows,
  ...over,
})

describe('the Backlog list', () => {
  it('is a screen at #/backlog reading /api/lists/backlog, and the sidebar and Home link to it', () => {
    assert.deepEqual(render.parseRoute('#/backlog'), {
      name: 'backlog',
      title: 'Backlog',
      api: '/api/lists/backlog',
    })
    assert.equal(render.LIST_HREF['backlog'], '#/backlog')
  })

  it('draws every row with its number, title, author, why and how long it has waited, oldest first as given', () => {
    const view = lists.backlogView(
      doc([
        row(5),
        row(2, { why: 'Found later, but already open before the first start', author: null }),
      ]),
      NOW,
    )
    const rows = byClass(view, 'brow').filter(
      (n) => n.tag === 'li' && String(n.attrs['class']).includes('lrow'),
    )
    assert.equal(rows.length, 2)
    const first = textOf(rows[0] ?? null)
    assert.match(first, /acme\/api#205/)
    assert.match(first, /Pull 5/)
    assert.match(first, /Why: Open at the first start/)
    assert.match(first, /Author: sam/)
    assert.match(first, /Waiting 5 h/)
    assert.match(textOf(rows[1] ?? null), /Found later, but already open before the first start/)
    assert.match(textOf(view[0] ?? null), /Backlog\s*2/)
  })

  it('words the Held back time in the page’s zone, not the computer’s', () => {
    const at = '2026-12-07T07:00:00.000Z'
    const held = (): string => {
      const time = flat(lists.backlogView(doc([row(1, { at })]), NOW)).find((n) => n.tag === 'time')
      return String(time?.attrs['title'])
    }
    assert.equal(render.setShownZone('Asia/Kolkata'), true)
    assert.match(held(), /^Held back Dec 7, 2026, 12:30.PM$/)
    assert.equal(render.setShownZone('America/Los_Angeles'), true)
    assert.match(held(), /^Held back Dec 6, 2026, 11:00.PM$/)
  })

  it('offers Review now in each row’s menu, as the existing review-again action, and no Dismiss', () => {
    const view = lists.backlogView(doc([row(1)]), NOW)
    const buttons = flat(view).filter((n) => n.attrs['data-action'] !== undefined)
    assert.deepEqual(
      buttons.map((b) => [b.attrs['data-action'], b.attrs['data-from'], textOf(b)]),
      [['review-again', 'backlog', 'Review now (acme/api number 201)']],
    )
  })

  it('carries which way the row entered the backlog on its Review now button', () => {
    const later = row(2, { why: 'Found later, but already open before the first start' })
    const view = lists.backlogView(doc([row(1), later]), NOW)
    const buttons = flat(view).filter((n) => n.attrs['data-action'] !== undefined)
    assert.deepEqual(
      buttons.map((b) => b.attrs['data-from']),
      ['backlog', 'backlog-later'],
    )
  })

  it('says how many were cut, and says what the backlog is and that nothing waits when it is empty', () => {
    const cut = textOf({
      tag: 'x',
      attrs: {},
      children: lists.backlogView(doc([row(1)], { total: 250, truncated: true }), NOW),
    })
    assert.match(cut, /Showing the oldest 1 of 250\./)
    const empty = textOf({
      tag: 'x',
      attrs: {},
      children: lists.backlogView(doc([], { total: 0 }), NOW),
    })
    assert.match(empty, /already waiting for your review when PRowlet first started/)
    assert.match(empty, /Nothing is in the backlog\. Nothing waits there/)
  })
})

describe('Review now from the Backlog', () => {
  it('is the review-again action with its origin kept, and is told apart in its confirmation', () => {
    const plain = render.parseAction({ action: 'review-again', repo: 'acme/api', number: '201' })
    assert.deepEqual(plain, { kind: 'review-again', repo: 'acme/api', number: 201 })
    const fresh = render.parseAction({
      action: 'review-again',
      repo: 'acme/api',
      number: '201',
      from: 'backlog',
    })
    assert.deepEqual(fresh, {
      kind: 'review-again',
      repo: 'acme/api',
      number: 201,
      from: 'backlog',
    })
    // another origin, or the origin on another action, is ignored
    assert.deepEqual(
      render.parseAction({
        action: 'review-again',
        repo: 'acme/api',
        number: '201',
        from: 'elsewhere',
      }),
      plain,
    )
    assert.deepEqual(
      render.parseAction({ action: 'dismiss', repo: 'acme/api', number: '201', from: 'backlog' }),
      { kind: 'dismiss', repo: 'acme/api', number: 201 },
    )
    const view = render.confirmView(fresh as Record<string, unknown>, undefined, NOW)
    assert.equal(view.title, 'Review now?')
    assert.equal(view.confirm, 'Review now')
    assert.match(view.text, /held it back at the first start and has not reviewed it/)
    const later = render.confirmView(
      { ...fresh, from: 'backlog-later' } as Record<string, unknown>,
      undefined,
      NOW,
    )
    assert.match(later.text, /found it after the first start, when it was already open before it/)
    assert.doesNotMatch(later.text, /at the first start and has not/)
    assert.equal(
      render.confirmView(plain as Record<string, unknown>, undefined, NOW).title,
      'Review again?',
    )
  })
})
