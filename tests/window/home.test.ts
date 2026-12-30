// Home's content, drawn from the `home` block the service sends: each number and when it is left out, the one alert and
// the conditions that raise it, the lists with their true counts, Needs you grouped by reason, what is being reviewed,
// the per-hour chart with its spoken words, and what was done today.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { pageCss } from './pageCss.js'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Ui = { list: string; open: string[] | null; menu?: string | null }
type Render = {
  homeView(inbox: unknown, now: number, ui?: Ui): Node[]
  kpiStrip(inbox: unknown, now: number): Node
  homeAlert(inbox: unknown): Node | null
  chartWords(bucket: unknown): string
  dollars(amount: number): string
  compactDuration(ms: number): string
  newHomeUi(): Ui
  chooseList(ui: Ui, name: string): Ui
  setMenu(ui: Ui, key: unknown, open: boolean): Ui
  tabBarView(hash: string, tabs: unknown[]): Node[]
  chartTop(max: number): number
  sharedOwner(groups: unknown[]): string | null
  toggleGroup(ui: Ui, key: string, inbox: unknown): Ui
  HOME_LISTS: string[]
  HOME_GROUPS: string[]
  ALERT_BUTTON_KEY: string
  toDom(doc: unknown, node: Node | string): unknown
}
let render: Render
before(async () => {
  const shared = await import(pathToFileURL(join(FOLDER, 'render.js')).href)
  const home = await import(pathToFileURL(join(FOLDER, 'home.js')).href)
  render = { ...shared, ...home } as Render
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
const byClass = (nodes: (Node | null)[], name: string): Node[] =>
  flat(nodes).filter((n) => n.attrs['class'] === name)
/** The body rows of Home's table, whatever tint they have. */
const tableRows = (nodes: (Node | null)[]): Node[] =>
  flat(nodes).filter((n) => n.tag === 'tr' && String(n.attrs['class']).startsWith('hm-row'))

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
  queue: { reviewing: 0, queued: 0, backlog: 0, failed: 0 },
  today: { reviews: 3, attempts: 4, outputTokens: 1200, costUsd: 1.5, partial: false },
}

const row = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  repo: 'acme/api',
  number: 100 + id,
  title: `Change ${id}`,
  author: 'sam' as string | null,
  at: ago(id * 10 * MIN),
  url: `https://github.com/acme/api/pull/${100 + id}` as string | null,
  ...over,
})
const group = (
  key: string,
  count: number,
  rows = [row(1)],
  over: Record<string, unknown> = {},
) => ({
  key,
  part: ['blockers', 'majors', 'minors'].includes(key) ? 'draft' : 'call',
  count,
  repos: [{ repo: 'acme/api', count }],
  oldestAt: rows[0]?.at ?? ago(MIN),
  rows,
  more: Math.max(0, count - rows.length),
  ...over,
})

type Kpis = {
  needsYou: { total: number; drafts: number; yourCall: number; newLastHour: number }
  queue: { queued: number; backlog: number; oldestQueuedAt: string | null }
  reviewed: { lastHour: number; arrivedLastHour: number }
  wait: { medianMs: number | null; reviews: number }
  today: { reviews: number; costUsd: number | null; partial: boolean; dailyCap: number | null }
}
const baseHome = () => ({
  kpis: {
    needsYou: { total: 5, drafts: 3, yourCall: 2, newLastHour: 0 },
    queue: { queued: 4, backlog: 0, oldestQueuedAt: ago(50 * MIN) },
    reviewed: { lastHour: 2, arrivedLastHour: 3 },
    wait: { medianMs: 97 * MIN, reviews: 6 },
    today: { reviews: 9, costUsd: 12.345, partial: false, dailyCap: null },
  } as Kpis,
  growing: null as null | { arrived: number; reviewed: number; hours: number },
  outcomes24h: { commented: 11, requested: 0, approved: 7, noFindings: 3, failed: 1 } as {
    commented: number
    requested?: number
    approved: number
    noFindings: number
    failed: number
  },
  finished: {
    commented: [],
    requested: [],
    approved: [],
    noFindings: [],
    failed: [],
  } as {
    commented: unknown[]
    requested?: unknown[]
    approved: unknown[]
    noFindings: unknown[]
    failed: unknown[]
  },
  doneToday: {
    commented: 4,
    requested: 0,
    approved: 3,
    draftsLeft: 1,
    noFindings: 1,
    yourCall: 2,
    failed: 0,
  },
  endedToday: {
    commented: 4,
    requested: 0,
    approved: 3,
    draftsLeft: 1,
    noFindings: 1,
    yourCall: 2,
    failed: 0,
  },
  repos: [] as unknown[],
  reposMore: 0,
  groups: [group('blockers', 3, [row(1), row(2)])],
  reviewing: [] as unknown[],
  next: [] as unknown[],
  nextMore: 0,
  chart: Array.from({ length: 7 }, (_, i) => ({
    start: ago((6 - i) * HOUR),
    label: `${String(6 + i).padStart(2, '0')}:00`,
    arrived: 0,
    reviewed: 0,
    partial: i === 6,
  })),
})
type Home = ReturnType<typeof baseHome>

const inbox = (over: Record<string, unknown> = {}, home: Partial<Home> = {}) => ({
  version: 2,
  generatedAt: ago(0),
  counts: { needsYou: 5, superseded: 0, replaced: 0 },
  truncated: false,
  recentTruncated: false,
  needsYou: [],
  recent: [] as unknown[],
  health,
  ...over,
  home: { ...baseHome(), ...home },
})
const finished = (id: number, kind: string) => ({
  id,
  kind,
  repo: 'acme/web',
  number: 50 + id,
  title: `Done ${id}`,
  why: null,
  counts: null,
  at: ago(id * HOUR),
  ageMs: id * HOUR,
  url: `https://github.com/acme/web/pull/${50 + id}`,
  review: null,
})

describe('the five numbers', () => {
  const cells = (data: unknown) =>
    (render.kpiStrip(data, NOW).children as Node[]).map((cell) => ({
      label: textOf((cell.children as Node[])[0] ?? null),
      text: textOf(cell),
    }))
  const amber = (data: unknown) => byClass([render.kpiStrip(data, NOW)], 'strip-value waits')

  it('shows Needs you in colour with its drafts and your call, and says nothing waits on you when nothing does', () => {
    const [needs] = amber(inbox())
    assert.equal(textOf(needs ?? null), '5')
    const text = cells(inbox())[0]?.text ?? ''
    assert.match(text, /3 drafts, 2 your call/)
    const none = inbox(
      {},
      {
        kpis: {
          ...baseHome().kpis,
          needsYou: { total: 0, drafts: 0, yourCall: 0, newLastHour: 0 },
        },
      },
    )
    assert.match(cells(none)[0]?.text ?? '', /Needs you0nothing waits on you/)
    assert.equal(amber(none).length, 0)
    assert.match(
      cells(inbox({ truncated: true }))[0]?.text ?? '',
      /5\+/,
      'a cut waiting list shows a plus',
    )
  })

  it('colours only Needs you', () => {
    assert.equal(amber(inbox()).length, 1)
    assert.equal(byClass([render.kpiStrip(inbox(), NOW)], 'strip-value').length, 5)
  })

  it('gives the queue with its oldest waiting age, the backlog apart, and says nothing waits when nothing does', () => {
    const queue = cells(inbox())[1]?.text ?? ''
    assert.match(queue, /In line.*4.*longest waits 50 m/)
    // the figure is about the line, so it does not lead to the backlog
    assert.ok(
      !flat([render.kpiStrip(inbox(), NOW)]).some((n) => n.attrs['data-key'] === 'kpi-backlog'),
    )
    const backlog = inbox(
      {},
      { kpis: { ...baseHome().kpis, queue: { queued: 0, backlog: 12, oldestQueuedAt: null } } },
    )
    const text = cells(backlog)[1]?.text ?? ''
    assert.match(text, /12 in the backlog/)
    const link = flat([render.kpiStrip(backlog, NOW)]).find(
      (n) => n.attrs['data-key'] === 'kpi-backlog',
    )
    assert.equal(link?.attrs['href'], '#/backlog', 'the backlog figure opens the Backlog list')
    const idle = inbox(
      {},
      { kpis: { ...baseHome().kpis, queue: { queued: 0, backlog: 0, oldestQueuedAt: null } } },
    )
    assert.match(cells(idle)[1]?.text ?? '', /In line0nothing waits/)
  })

  it('gives the reviews run in the last hour with the new requests of that hour', () => {
    const text = cells(inbox())[2]?.text ?? ''
    assert.match(text, /Reviewed, last hour.*2.*3 new requests/)
  })

  it('gives the median wait with the window it is over, and leaves it out when no review has a wait', () => {
    const text = cells(inbox())[3]?.text ?? ''
    assert.match(text, /Usual wait.*1 h 37 m.*before a review starts/)
    const cell = (render.kpiStrip(inbox(), NOW).children as Node[])[3]
    assert.equal(
      cell?.attrs['title'],
      'Half of the 6 reviews of the last 24 hours started sooner, half later.',
    )
    const none = inbox({}, { kpis: { ...baseHome().kpis, wait: { medianMs: null, reviews: 0 } } })
    assert.equal(
      cells(none).some((c) => c.label === 'Usual wait'),
      false,
    )
    assert.equal(cells(none).length, 5)
  })

  it("gives today's cost with the reviews against the cap, and leaves it out when no cost was reported", () => {
    assert.match(cells(inbox())[4]?.text ?? '', /Started today.*9.*no daily limit/)
    assert.match(cells(inbox())[5]?.text ?? '', /Used today\$12\.35at API prices, not a bill/)
    const capped = inbox(
      {},
      {
        kpis: {
          ...baseHome().kpis,
          today: { reviews: 9, costUsd: 3, partial: true, dailyCap: 40 },
        },
      },
    )
    const text = cells(capped)[4]?.text ?? ''
    assert.match(text, /Started today.*9.*of 40 a day/)
    // a partial figure shows a plus, and its cell says why
    assert.match(cells(capped)[5]?.text ?? '', /\$3\.00\+/)
    assert.match(
      String((render.kpiStrip(capped, NOW).children as Node[])[5]?.attrs['title']),
      /At least this much: Claude did not report the cost of every step\./,
    )
    const none = inbox(
      { health: { ...health, today: { ...health.today, attempts: 0, costUsd: null } } },
      {
        kpis: {
          ...baseHome().kpis,
          today: { reviews: 0, costUsd: null, partial: false, dailyCap: null },
        },
      },
    )
    // Without a cost the reviews started still show against the cap, with no dollar figure, and nothing has run.
    const text2 = cells(none)[4]?.text ?? ''
    assert.equal(cells(none).length, 5, 'no cell for a cost nobody reported')
    assert.match(text2, /Started today.*0.*no cost recorded yet today/)
    assert.doesNotMatch(text2, /\$/)
    // passes ran but Claude Code gave no cost: that is what is said
    const silent = inbox(
      {},
      {
        kpis: {
          ...baseHome().kpis,
          today: { reviews: 2, costUsd: null, partial: false, dailyCap: null },
        },
      },
    )
    assert.match(
      cells(silent)[4]?.text ?? '',
      /cost not reported: Claude Code did not say what today’s passes cost/,
    )
    const withCap = inbox(
      {},
      {
        kpis: {
          ...baseHome().kpis,
          today: { reviews: 12, costUsd: null, partial: false, dailyCap: 40 },
        },
      },
    )
    assert.match(cells(withCap)[4]?.text ?? '', /Started today.*12.*of 40 a day/)
    assert.equal(cells(withCap).length, 5)
  })

  it('writes short durations', () => {
    assert.equal(render.compactDuration(0), 'under 1 m')
    assert.equal(render.compactDuration(48 * MIN), '48 m')
    assert.equal(render.compactDuration(2 * HOUR), '2 h')
    assert.equal(render.compactDuration(2 * HOUR + 5 * MIN), '2 h 5 m')
    assert.equal(render.compactDuration(26 * HOUR), '1 d 2 h')
  })
})

describe('the one alert', () => {
  const alert = (health_: Record<string, unknown> = {}, home: Partial<Home> = {}) =>
    render.homeAlert(inbox({ health: { ...health, ...health_ } }, home))

  it('is absent when nothing is off', () => {
    assert.equal(alert(), null)
    assert.equal(byClass(render.homeView(inbox(), NOW), 'callout hm-banner').length, 0)
  })

  it('says the queue is growing, with the figures, when the service says so', () => {
    const node = alert({}, { growing: { arrived: 12, reviewed: 4, hours: 3 } })
    const text = textOf(node)
    assert.match(text, /Requests arrive faster than reviews run\./)
    assert.match(
      text,
      /12 requests arrived and 4 reviews ran in the last 3 hours; 4 wait in the queue\./,
    )
  })

  it('names each hold in plain words, with what and why', () => {
    assert.match(
      textOf(alert({ service: { running: false, pid: null } })),
      /PRowlet is not running\..*prowlet status/,
    )
    assert.match(textOf(alert({ adminSwitchedOff: true })), /switched off.*administrator/)
    assert.match(
      textOf(alert({ breaker: { until: null } })),
      /Reviews are held after failing in a row\..*failed several times in a row/,
    )
    assert.match(
      textOf(alert({ usageLimit: { until: ago(-HOUR) } })),
      /waiting for the Claude usage limit, until .* or sooner\..*keeps checking.*switch accounts/,
    )
    assert.match(
      textOf(alert({ paused: { by: 'you', since: null } })),
      /Reviewing is paused\..*until you resume/,
    )
    assert.match(textOf(alert({ throttle: { until: ago(-HOUR) } })), /rate limit/)
    assert.match(textOf(alert({ reserve: { until: ago(-HOUR) } })), /GitHub requests/)
  })

  it('puts a hold before growth, and offers at most two actions that exist', () => {
    const both = alert(
      { paused: { by: 'you', since: null } },
      { growing: { arrived: 12, reviewed: 1, hours: 3 } },
    )
    assert.match(textOf(both), /Reviewing is paused\./)
    assert.doesNotMatch(textOf(both), /faster than reviews/)
    const waiting = { usageLimit: { until: ago(-HOUR) } }
    const button = (over: Record<string, unknown>): string =>
      textOf(byClass([alert(over)], 'callout-buttons')[0] as Node)
    assert.match(button(waiting), /^Check now/)
    const pausedToo = { ...waiting, paused: { by: 'you', since: null } }
    assert.match(button(pausedToo), /^Resume/)
    assert.doesNotMatch(textOf(alert(pausedToo)), /or sooner|keeps checking/)
    const quiet = textOf(alert({ ...waiting, quietHours: { until: ago(-HOUR / 2) } }))
    assert.match(quiet, /When quiet hours end, PRowlet checks again/)
    assert.doesNotMatch(quiet, /keeps checking/)
    const cases: Record<string, unknown>[] = [
      { service: { running: false, pid: null } },
      { adminSwitchedOff: true },
      { breaker: { until: null } },
      { usageLimit: { until: ago(-HOUR) } },
      { usageLimit: { until: ago(-HOUR) }, paused: { by: 'prowlet', since: null } },
      { paused: { by: 'you', since: null } },
      { paused: { by: 'prowlet', since: null } },
      { throttle: { until: ago(-HOUR) } },
      { reserve: { until: ago(-HOUR) } },
    ]
    for (const c of cases) {
      const acts = byClass([alert(c)], 'callout-buttons')[0]
      const actions = (acts?.children ?? []) as Node[]
      assert.ok(actions.length >= 1 && actions.length <= 2, JSON.stringify(c))
      for (const a of actions) {
        const ok =
          a.attrs['href'] === '#/activity' ||
          a.attrs['href'] === '#/usage' ||
          (a.tag === 'button' &&
            (a.attrs['data-action'] === 'resume' || a.attrs['data-copy'] === 'status'))
        assert.ok(ok, JSON.stringify(a.attrs))
      }
    }
    const growth = alert({}, { growing: { arrived: 12, reviewed: 1, hours: 3 } })
    assert.deepEqual(
      ((byClass([growth], 'callout-buttons')[0]?.children ?? []) as Node[]).map(
        (a) => a.attrs['href'],
      ),
      ['#/usage', '#/activity'],
    )
  })

  it('offers Resume only while paused, under the alert key', () => {
    const paused = alert({ paused: { by: 'you', since: null } })
    const buttons = flat([paused]).filter((n) => n.tag === 'button')
    assert.deepEqual(
      buttons.map((b) => [b.attrs['data-action'], b.attrs['data-key']]),
      [['resume', render.ALERT_BUTTON_KEY]],
    )
    assert.equal(
      flat([alert({ breaker: { until: null } })]).filter((n) => n.tag === 'button').length,
      0,
    )
  })
})

describe('the lists panel', () => {
  const listUi = (list: string): Ui => ({ list, open: null })
  const labels = (data: unknown) =>
    flat(render.homeView(data, NOW))
      .filter((n) => typeof n.attrs['data-list'] === 'string')
      .map((n) => [n.attrs['data-list'], textOf(n)])
  /** The body rows of the table, each as the texts of its cells by column. */
  const rowsOf = (view: Node[]) =>
    tableRows(view).map((r) =>
      Object.fromEntries(
        (r.children as Node[]).map((c) => [String(c.attrs['class']).slice(5), textOf(c)]),
      ),
    )

  it('has Today and the five lists with their true counts for the last 24 hours, not the number of rows listed', () => {
    const data = inbox({ recent: [finished(1, 'approved')] })
    assert.deepEqual(labels(data), [
      ['today', 'Today'],
      ['needs', 'Needs you5'],
      ['changes', 'Commented11'],
      ['approved', 'Approved7'],
      ['none', 'No findings3'],
      ['failed', 'Failed1'],
    ])
    // the order of the sidebar and of the lists' own tabs
    assert.deepEqual(render.HOME_LISTS, [
      'today',
      'needs',
      'changes',
      'approved',
      'requested',
      'none',
      'failed',
      'own',
    ])
  })

  it('adds a Changes asked tab with its own count only when a request finished in the last 24 hours', () => {
    const data = inbox(
      {},
      { outcomes24h: { commented: 11, requested: 3, approved: 7, noFindings: 3, failed: 1 } },
    )
    assert.deepEqual(
      labels(data).map(([list, text]) => [list, text]),
      [
        ['today', 'Today'],
        ['needs', 'Needs you5'],
        ['changes', 'Commented11'],
        ['approved', 'Approved7'],
        ['requested', 'Changes asked3'],
        ['none', 'No findings3'],
        ['failed', 'Failed1'],
      ],
    )
    // the Commented count has no request in it, and no tab says so when none finished
    assert.ok(!labels(inbox()).some(([list]) => list === 'requested'))
  })

  it('shows a plus on Needs you when its list was cut, and marks the list on show', () => {
    assert.deepEqual(labels(inbox({ truncated: true }))[1], ['needs', 'Needs you5+'])
    const pressed = flat(render.homeView(inbox(), NOW, { list: 'approved', open: null }))
      .filter((n) => typeof n.attrs['data-list'] === 'string')
      .map((n) => [n.attrs['data-list'], n.attrs['aria-pressed']])
    assert.deepEqual(pressed, [
      ['today', 'false'],
      ['needs', 'false'],
      ['changes', 'false'],
      ['approved', 'true'],
      ['none', 'false'],
      ['failed', 'false'],
    ])
    assert.equal(byClass(render.homeView(inbox(), NOW), 'track-tab').length, 6)
  })

  it('links View all with its count to the screen of the list on show', () => {
    const view = flat(render.homeView(inbox(), NOW, listUi('needs'))).find(
      (n) => n.attrs['class'] === 'hm-view-all',
    )
    assert.equal(view?.attrs['href'], '#/needs-you')
    assert.match(textOf(view ?? null), /^View all 5/)
  })

  it('lists the finished reviews of the chosen kind from the rows of that kind, and says so when there is none', () => {
    const data = inbox(
      {},
      {
        outcomes24h: { commented: 0, approved: 2, noFindings: 0, failed: 1 },
        finished: {
          commented: [],
          approved: [finished(1, 'approved'), finished(3, 'approved')],
          noFindings: [],
          failed: [finished(2, 'failed')],
        },
      },
    )
    const approved = words(render.homeView(data, NOW, { list: 'approved', open: null }))
    assert.match(approved, /Done 1/)
    assert.match(approved, /Done 3/)
    assert.doesNotMatch(approved, /Done 2/)
    assert.match(
      words(render.homeView(data, NOW, { list: 'none', open: null })),
      /Nothing here in the last 24 hours\./,
    )
    assert.doesNotMatch(approved, /These are the newest/)
  })

  it('says how many of a tab are listed when its count is larger than the rows Home keeps', () => {
    const data = inbox(
      {},
      {
        outcomes24h: { commented: 0, approved: 37, noFindings: 0, failed: 0 },
        finished: {
          commented: [],
          approved: [finished(1, 'approved')],
          noFindings: [],
          failed: [],
        },
      },
    )
    const view = render.homeView(data, NOW, { list: 'approved', open: null })
    assert.match(words(view), /These are the newest 1\. See all 37/)
    const link = flat(view).find((n) => n.attrs['data-key'] === 'see-all')
    assert.equal(link?.attrs['href'], '#/posted/approved')
  })

  it('tags a finished row whose pull request is queued or being reviewed again', () => {
    const queued = { ...finished(1, 'approved'), review: { state: 'queued', place: 3 } }
    const running = { ...finished(2, 'approved'), review: { state: 'reviewing' } }
    const data = inbox(
      {},
      {
        outcomes24h: { commented: 0, approved: 2, noFindings: 0, failed: 0 },
        finished: { commented: [], approved: [queued, running], noFindings: [], failed: [] },
      },
    )
    const text = words(render.homeView(data, NOW, { list: 'approved', open: null }))
    assert.match(text, /Queued again · place 3/)
    assert.match(text, /Reviewing again/)
  })

  it('gives the queued-again tag its own full-width line under the row, and shows a Comment row’s severities beside its label', () => {
    const queued = {
      ...finished(1, 'posted'),
      counts: { blocker: 1, major: 2 },
      review: { state: 'queued', place: 1, held: 'paused' },
    }
    const data = inbox(
      {},
      {
        outcomes24h: { commented: 1, approved: 0, noFindings: 0, failed: 0 },
        finished: { commented: [queued], approved: [], noFindings: [], failed: [] },
      },
    )
    const nodes = render.homeView(data, NOW, listUi('changes'))
    const [rowNode] = tableRows(nodes)
    const kids = (rowNode?.children ?? []) as Node[]
    const line = kids[kids.length - 1]
    assert.equal(line?.attrs['class'], 'hm-c-note', 'the tag is the last part of the row')
    assert.match(textOf(line ?? null), /Queued again · place 1 \(reviews are paused\)/)
    assert.equal(rowsOf(nodes)[0]?.['res'], 'Commented')
    assert.equal(rowsOf(nodes)[0]?.['why'], '1 blocker, 2 major')
    // a row with nothing queued has no such line
    const quiet = inbox(
      {},
      {
        outcomes24h: { commented: 1, approved: 0, noFindings: 0, failed: 0 },
        finished: {
          commented: [{ ...queued, review: null }],
          approved: [],
          noFindings: [],
          failed: [],
        },
      },
    )
    assert.deepEqual(byClass(render.homeView(quiet, NOW, listUi('changes')), 'hm-c-note'), [])
  })

  it('puts what needs you first on Today, then reviewing, then the line, then what finished', () => {
    const waiting = (id: number, kind: string, counts: unknown = null) => ({
      ...finished(id, kind),
      title: `Waits ${id}`,
      why: 'the head moved',
      counts,
    })
    const job = (n: number) => ({ repo: 'acme/api', number: n, title: `Job ${n}`, at: ago(MIN) })
    const data = inbox(
      {
        needsYou: [
          waiting(1, 'needs_you'),
          waiting(2, 'draft_ready', { minor: 1 }),
          waiting(3, 'draft_ready', { blocker: 1 }),
        ],
      },
      {
        reviewing: [job(7)],
        next: [job(8)],
        finished: {
          commented: [finished(5, 'posted')],
          approved: [finished(4, 'approved')],
          noFindings: [],
          failed: [],
        },
      },
    )
    const rows = rowsOf(render.homeView(data, NOW))
    assert.deepEqual(
      rows.map((r) => r['res']),
      [
        'Draft ready',
        'Draft ready',
        'Your call',
        'Reviewing',
        'In line, 1',
        'Approved',
        'Commented',
      ],
    )
    assert.match(rows[0]?.['pr'] ?? '', /Waits 3/, 'the most serious draft is first')
    assert.equal(rows[2]?.['why'], 'the head moved')
  })

  it('draws no column of times or costs without a figure, and fills the ones the rows carry', () => {
    const rows = [finished(1, 'approved')]
    const data = (more: Record<string, unknown>) =>
      inbox(
        {},
        {
          finished: {
            commented: [],
            approved: rows.map((r) => ({ ...r, ...more })),
            noFindings: [],
            failed: [],
          },
        },
      )
    const tableClass = (over: Record<string, unknown>) =>
      flat(render.homeView(data(over), NOW)).find((n) => n.tag === 'table')?.attrs['class']
    assert.equal(tableClass({ waitedMs: null, tookMs: null, costUsd: null }), 'hm-table')
    const full = { waitedMs: 3 * MIN, tookMs: 5 * MIN, costUsd: 1.5, costPartial: true }
    assert.equal(tableClass(full), 'hm-table has-wait has-took has-cost')
    const [r] = rowsOf(render.homeView(data(full), NOW))
    assert.deepEqual([r?.['wait'], r?.['took'], r?.['cost']], ['3 m', '5 m', '$1.50+'])
  })

  it('keeps Open in GitHub and Review again, without Dismiss, in a finished row menu', () => {
    const data = inbox(
      {},
      {
        outcomes24h: { commented: 0, approved: 1, noFindings: 0, failed: 0 },
        finished: {
          commented: [],
          approved: [finished(1, 'approved')],
          noFindings: [],
          failed: [],
        },
      },
    )
    const actions = flat(render.homeView(data, NOW, { list: 'approved', open: null }))
      .filter((n) => typeof n.attrs['data-action'] === 'string' || n.attrs['target'] === '_blank')
      .map((n) => n.attrs['data-action'] ?? 'github')
    assert.deepEqual(actions, ['github', 'review-again'])
  })

  it('remembers the list and the groups opened, and ignores a name that is not one', () => {
    const ui = render.newHomeUi()
    assert.deepEqual(ui, { list: 'today', open: null, menu: null })
    assert.equal(render.chooseList(ui, 'failed').list, 'failed')
    assert.equal(render.chooseList(ui, 'nonsense'), ui)
    const data = inbox(
      {},
      { groups: [group('blockers', 1), group('majors', 1), group('other', 1)] },
    )
    const first = render.toggleGroup(ui, 'majors', data)
    assert.deepEqual(first.open, ['blockers', 'majors'], 'the first group was open by default')
    assert.deepEqual(render.toggleGroup(first, 'blockers', data).open, ['majors'])
    assert.equal(render.toggleGroup(ui, 'nonsense', data), ui)
  })
})

describe('Needs you, grouped by reason', () => {
  const NAMES: Record<string, string> = {
    blockers: 'Blockers',
    majors: 'Majors',
    minors: 'Minor, nits and questions',
    unrated: 'No severity recorded',
    sensitive: 'Sensitive or workflow files',
    too_big: 'Too big to review in full',
    disagreed: 'Verdict and findings disagreed',
    forks: 'Forks and hidden text',
    other: 'Other',
  }
  const all = Object.keys(NAMES).map((key, i) => group(key, 1, [row(i + 1)]))
  const NEEDS: Ui = { list: 'needs', open: null }
  const needs = (data: unknown) => render.homeView(data, NOW, NEEDS)
  const bodyRows = (view: Node[]) => tableRows(view)

  it('names every group the service can send, with its count, in the order sent', () => {
    const view = needs(inbox({}, { groups: all }))
    const names = byClass(view, 'hm-grp-name').map(textOf)
    assert.deepEqual(names, Object.values(NAMES))
    assert.deepEqual([...render.HOME_GROUPS], Object.keys(NAMES))
  })

  it('opens the first group and closes the others, and opens a group the page chose', () => {
    const toggles = (ui: Ui) =>
      flat(render.homeView(inbox({}, { groups: all }), NOW, ui))
        .filter((n) => typeof n.attrs['data-group'] === 'string')
        .map((n) => [n.attrs['data-group'], n.attrs['aria-expanded']])
    assert.deepEqual(toggles(NEEDS).slice(0, 3), [
      ['blockers', 'true'],
      ['majors', 'false'],
      ['minors', 'false'],
    ])
    assert.deepEqual(
      toggles({ list: 'needs', open: ['forks'] }).filter((t) => t[1] === 'true'),
      [['forks', 'true']],
    )
    assert.deepEqual(
      toggles({ list: 'needs', open: [] }).filter((t) => t[1] === 'true'),
      [],
    )
  })

  it('shows the count, the repositories and the oldest age on a group, from its own records', () => {
    const g = group('blockers', 7, [row(1), row(2)], {
      repos: [
        { repo: 'acme/api', count: 4 },
        { repo: 'acme/web', count: 3 },
      ],
      oldestAt: ago(2 * HOUR),
    })
    const view = needs(inbox({}, { groups: [g] }))
    const [head] = bodyRows(view)
    const cells = (head?.children ?? []) as Node[]
    assert.equal(textOf(cells[0] ?? null), '7 waiting')
    assert.equal(textOf(byClass(view, 'row-sub cut hm-grp-repos')[0] ?? null), 'api 4, web 3')
    assert.equal(textOf(cells.find((c) => c.attrs['class'] === 'hm-c-age') ?? null), '2 h')
  })

  it('keeps the owner in a meta line when the repositories on Home do not share one', () => {
    const g = {
      ...group('blockers', 7),
      repos: [
        { repo: 'acme/api', count: 4 },
        { repo: 'globex/web', count: 3 },
      ],
    }
    const view = needs(inbox({}, { groups: [g] }))
    assert.equal(
      textOf(byClass(view, 'row-sub cut hm-grp-repos')[0] ?? null),
      'acme/api 4, globex/web 3',
    )
  })

  it('folds Today by reason only when more than ten wait', () => {
    const data = (total: number) =>
      inbox(
        {},
        {
          groups: all,
          kpis: {
            ...baseHome().kpis,
            needsYou: { total, drafts: total, yourCall: 0, newLastHour: 0 },
          },
        },
      )
    const groupsShown = (total: number) =>
      byClass(render.homeView(data(total), NOW), 'hm-grp-name').length
    assert.equal(groupsShown(10), 0)
    assert.equal(groupsShown(11), 9)
    assert.match(words(render.homeView(data(11), NOW)), /grouped by reason.*All 11/)
  })

  it('says what Other and the unrated group hold, and leaves the groups that name themselves unexplained', () => {
    const view = render.homeView(
      inbox({}, { groups: [group('unrated', 1), group('other', 1), group('blockers', 1)] }),
      NOW,
      { list: 'needs', open: ['unrated', 'other', 'blockers'], menu: null },
    )
    const hints = byClass(view, 'hm-words hm-hint').map(textOf)
    assert.equal(hints.length, 2)
    assert.match(hints[0] ?? '', /no recorded severity/)
    assert.match(hints[1] ?? '', /Every other reason/)
  })

  it('gives the frame its title first: Home, and one sentence that is true now', () => {
    const [head] = render.homeView(inbox(), NOW)
    const [title, says] = (head?.children ?? []) as Node[]
    assert.equal(textOf(title ?? null), 'Home')
    assert.equal(title?.attrs['id'], 'title')
    assert.equal(textOf(says ?? null), 'Five pull requests need you. Four are in line.')
  })

  it('lists at most the rows the service sent and says how many more are in the group', () => {
    const rows = [row(1), row(2), row(3), row(4)]
    const view = needs(inbox({}, { groups: [group('blockers', 9, rows)] }))
    assert.equal(bodyRows(view).length, 5, 'the group and its four rows')
    assert.deepEqual(byClass(view, 'hm-words grp-more').map(textOf), [
      '5 more in this group, Blockers',
    ])
    const exact = needs(inbox({}, { groups: [group('blockers', 2, [row(1), row(2)])] }))
    assert.equal(byClass(exact, 'hm-words grp-more').length, 0)
  })

  it('draws a row with the reference, the title, the author and the age', () => {
    const view = needs(
      inbox({}, { groups: [group('blockers', 1, [row(3, { title: 'T'.repeat(300) })])] }),
    )
    const [, r] = bodyRows(view)
    const link = flat([r ?? null]).find((n) => n.attrs['data-key'] === 'ref-3')
    assert.equal(textOf(link ?? null), 'acme/api#103')
    assert.equal(link?.attrs['href'], '#/pull/acme/api/103')
    const title = byClass([r ?? null], 'row-title cut')[0]
    assert.equal(textOf(title ?? null), 'T'.repeat(300))
    assert.equal((title?.children[0] as Node).attrs['title'], 'T'.repeat(300))
    assert.equal(textOf(byClass([r ?? null], 'hm-who')[0] ?? null), ', sam')
    assert.equal(textOf(byClass([r ?? null], 'hm-c-age')[0] ?? null), '30 m')
  })

  it('leaves the author out when PRowlet has none', () => {
    const view = needs(inbox({}, { groups: [group('blockers', 1, [row(1, { author: null })])] }))
    assert.equal(byClass(view, 'hm-who').length, 0)
  })

  it('gives each group one action, Open first, to the oldest item pull request page, and never Post all', () => {
    const view = needs(inbox({}, { groups: all }))
    const firsts = flat(view).filter(
      (n) =>
        typeof n.attrs['data-key'] === 'string' && String(n.attrs['data-key']).startsWith('first-'),
    )
    assert.equal(firsts.length, 9)
    assert.equal(firsts[0]?.attrs['href'], '#/pull/acme/api/101')
    assert.match(textOf(firsts[0] ?? null), /^Open first in Blockers/)
    assert.doesNotMatch(words(view), /Post all/)
    const notice = needs(
      inbox({}, { groups: [group('other', 1, [row(1, { repo: null, number: null, url: null })])] }),
    )
    assert.equal(
      flat(notice).filter((n) => String(n.attrs['data-key'] ?? '').startsWith('first-')).length,
      0,
    )
  })

  it("says nothing needs you, in the page's words, when there are no groups", () => {
    const empty = needs(inbox({}, { groups: [] }))
    assert.match(words(empty), /Nothing needs you right now\./)
    const stage = flat(empty).filter((n) =>
      String(n.attrs['class']).startsWith('owl-stage at-empty'),
    )
    assert.equal(stage.length, 1)
    assert.equal(stage[0]?.attrs['aria-hidden'], 'true')
    const busy = needs(inbox({}, { groups: [group('other', 1, [row(1)])] }))
    assert.doesNotMatch(words(busy), /Nothing needs you/)
  })

  it('says older items are not shown, and how many were replaced, only when so', () => {
    assert.match(
      words(render.homeView(inbox({ truncated: true }), NOW)),
      /Only the newest 1,000 that wait on you are read, so older ones are not here\./,
    )
    assert.doesNotMatch(words(render.homeView(inbox(), NOW)), /newest 1,000/)
    assert.match(
      words(render.homeView(inbox({ counts: { needsYou: 1, superseded: 2, replaced: 2 } }), NOW)),
      /2 older items were replaced/,
    )
  })
})

describe('a few pull requests that wait, one row each', () => {
  const waiting = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    kind: 'needs_you',
    repo: 'acme/api',
    number: 100 + id,
    title: `Change ${id}`,
    why: 'A long sentence with the reason in full.',
    counts: null,
    at: ago(id * MIN),
    ageMs: id * MIN,
    url: null,
    review: null,
    ...over,
  })
  const figures = { waitedMs: 3 * MIN, tookMs: 9 * MIN, costUsd: 4.27, costPartial: false }
  const shown = (key: string, over: Record<string, unknown> = {}): Node[] =>
    tableRows(
      render.homeView(
        inbox({ needsYou: [waiting(1, over)] }, { groups: [group(key, 1, [row(1, figures)])] }),
        NOW,
      ),
    )

  it('has its wait, its length and its cost', () => {
    const [first] = shown('blockers', { kind: 'draft_ready', counts: { blocker: 1 } })
    assert.match(textOf(first ?? null), /1 blocker.*3 m.*9 m.*\$4\.27/)
  })

  it('says the reason in the few words of its group, with the whole sentence under the pointer', () => {
    const [first] = shown('sensitive')
    assert.match(textOf(first ?? null), /Your call.*Sensitive or workflow files/)
    const why = flat([first ?? null]).find((n) => String(n.attrs['class']).startsWith('hm-reason'))
    assert.equal(why?.attrs['title'], 'A long sentence with the reason in full.')
    // "Other" says nothing, so there the sentence itself stands
    assert.match(textOf(shown('other')[0] ?? null), /A long sentence with the reason/)
  })
})

describe('what is being reviewed', () => {
  const job = (n: number, at: string) => ({
    repo: 'acme/api',
    number: n,
    title: `Job ${n}`,
    at,
    url: `https://github.com/acme/api/pull/${n}`,
  })

  it('says nothing is being reviewed when nothing is, and does not invent a pass', () => {
    const text = words(render.homeView(inbox(), NOW))
    assert.match(text, /Nothing is being reviewed right now\./)
    assert.doesNotMatch(text, /pass \d/)
    assert.doesNotMatch(text, /lanes/)
  })

  it('shows the running review with its reference and how long ago it started, and says the pass is not recorded', () => {
    const view = render.homeView(inbox({}, { reviewing: [job(7, ago(4 * MIN))] }), NOW)
    const link = flat(view).find((n) => n.attrs['data-key'] === 'now-acme/api#7')
    assert.equal(link?.attrs['href'], '#/pull/acme/api/7')
    assert.equal(textOf(link ?? null), 'Job 7')
    assert.match(words(view), /acme\/api#7, since /)
    assert.match(words(view), /Reviewing now4 mso far/)
    assert.match(words(view), /What it finds shows here when the review ends\./)
    assert.doesNotMatch(words(view), /Nothing is being reviewed/)
  })

  const stopped = {
    ...health,
    service: { running: false, pid: null },
    interrupted: true,
  }

  it('puts no figure of the line beside a review that was cut off', () => {
    const data = inbox({ health: stopped }, { reviewing: [job(7, ago(4 * MIN))] })
    data.home.kpis.queue.queued = 3
    const text = words(render.homeView(data, NOW))
    assert.match(text, /InterruptedJob 7/)
    assert.match(text, /PRowlet stopped during this review\./)
    assert.doesNotMatch(text, /so far/)
  })

  it('says reviews when two were cut off, which take no place', () => {
    for (const places of [1, 3]) {
      const reviewing = [job(7, ago(4 * MIN)), job(8, ago(MIN))]
      const text = words(
        render.homeView(inbox({ health: { ...stopped, places } }, { reviewing }), NOW),
      )
      assert.match(text, /PRowlet stopped during these reviews\./)
      assert.doesNotMatch(text, / places/)
    }
  })

  it('counts the places taken only while they are enough for what runs', () => {
    const text = (places: number): string => {
      const reviewing = [job(7, ago(4 * MIN)), job(8, ago(MIN))]
      return words(render.homeView(inbox({ health: { ...health, places } }, { reviewing }), NOW))
    }
    assert.match(text(3), /2 of 3 places/)
    assert.doesNotMatch(text(1), / places/)
  })

  it('writes an amount over a thousand dollars with a comma', () => {
    assert.equal(render.dollars(1234.56), '$1,234.56')
    assert.equal(render.dollars(0), '$0.00')
    assert.equal(render.dollars(6.5), '$6.50')
  })

  it('lists the next queued reviews in order, how many more wait, and that reviews are paused when they are', () => {
    const data = inbox(
      { health: { ...health, paused: { by: 'you', since: null } } },
      { next: [job(8, ago(30 * MIN)), job(9, ago(10 * MIN))], nextMore: 5 },
    )
    const view = render.homeView(data, NOW)
    const text = words(view)
    assert.match(text, /Next in line\. Reviewing is paused\./)
    assert.match(text, /NextJob 8found 30 m ago.*NextJob 9found 10 m ago/)
    assert.match(text, /and 5 more in line/)
    assert.doesNotMatch(
      words(render.homeView(inbox({}, { next: [job(8, ago(MIN))] }), NOW)),
      /paused/,
    )
  })
})

describe('arrived against reviewed', () => {
  const chart = (counts: [number, number][]) =>
    counts.map(([arrived, reviewed], i) => ({
      start: ago((counts.length - 1 - i) * HOUR),
      label: `${String(8 + i).padStart(2, '0')}:00`,
      arrived,
      reviewed,
      partial: i === counts.length - 1,
    }))

  it('speaks each hour in words from its own counts', () => {
    assert.match(
      render.chartWords({ arrived: 3, reviewed: 2, label: '14:00', partial: false }),
      /^Asked 3, reviewed 2 at 2:00.PM$/,
    )
    assert.match(
      render.chartWords({ arrived: 1, reviewed: 0, label: '15:00', partial: true }),
      /^Asked 1, reviewed 0 at 3:00.PM, hour still in progress$/,
    )
    const view = render.homeView(
      inbox(
        {},
        {
          chart: chart([
            [3, 2],
            [0, 1],
            [4, 4],
            [1, 0],
            [0, 0],
            [2, 2],
            [5, 3],
          ]),
        },
      ),
      NOW,
    )
    const spoken = flat(view)
      .filter((n) => n.tag === 'li' && /^Asked/.test(textOf(n)))
      .map(textOf)
    assert.equal(spoken.length, 7)
    assert.match(spoken[0] ?? '', /^Asked 3, reviewed 2 at 8:00.AM$/)
    assert.match(spoken[6] ?? '', /^Asked 5, reviewed 3 at 2:00.PM, hour still in progress$/)
  })

  const rects = (view: Node[]) => flat(view).filter((n) => n.tag === 'rect')
  const axis = (view: Node[]) =>
    flat(view)
      .filter((n) => n.attrs['class'] === 'hm-axis' && n.attrs['text-anchor'] === 'middle')
      .map(textOf)

  it('labels the chart as a list, hides the drawing from a screen reader and sets each bar by the largest count', () => {
    const view = render.homeView(
      inbox(
        {},
        {
          chart: chart([
            [10, 5],
            [0, 0],
            [2, 10],
          ]),
        },
      ),
      NOW,
    )
    const list = flat(view).find((n) =>
      String(n.attrs['aria-label']).startsWith('Asked and reviewed'),
    )
    assert.equal(list?.attrs['aria-label'], 'Asked and reviewed in each of the last 3 hours')
    assert.equal(byClass(view, 'hm-chart')[0]?.attrs['aria-hidden'], 'true')
    assert.deepEqual(
      rects(view).map((r) => r.attrs['height']),
      [110, 22],
      'an hour with no request has no bar',
    )
    assert.match(words(view), /2 asked.*10 reviewed/, 'the hour in progress, in words')
  })

  it('draws a count above zero tall enough to see, and picks a round top for the scale', () => {
    assert.deepEqual(
      [1, 2, 3, 6, 10, 11, 38].map((n) => render.chartTop(n)),
      [2, 2, 4, 6, 10, 20, 40],
    )
    const view = render.homeView(
      inbox(
        {},
        {
          chart: chart([
            [1, 0],
            [200, 1],
          ]),
        },
      ),
      NOW,
    )
    assert.equal(rects(view)[0]?.attrs['height'], 2)
  })

  it('labels every other hour, ending with the one in progress', () => {
    const counts: [number, number][] = Array.from({ length: 7 }, () => [1, 1])
    const view = render.homeView(inbox({}, { chart: chart(counts) }), NOW)
    assert.deepEqual(axis(view), ['8 AM', '10 AM', '12 PM', '2 PM'])
    assert.equal(byClass(view, 'hm-bar current').length, 1)
  })

  it('draws no bars, and says so, when nobody asked and nothing was reviewed', () => {
    const view = render.homeView(inbox(), NOW)
    assert.equal(byClass(view, 'hm-chart').length, 0)
    assert.match(words(view), /Nobody asked and no review finished in the last 7 hours\./)
  })
})

describe('done today', () => {
  const endedRows = (view: Node[]) =>
    (byClass(view, 'hm-done-rows')[0]?.children ?? []).map((r) =>
      ((r as Node).children as Node[]).map(textOf).filter((t) => t !== ''),
    )
  it('lists the four finished outcomes with their true counts and the total in the heading, and the waiting items apart', () => {
    const view = render.homeView(inbox(), NOW)
    const rows = endedRows(view)
    assert.deepEqual(rows, [
      ['Commented', '4'],
      ['Left to you', '3'],
      ['Approved', '3'],
      ['No findings', '1'],
    ])
    assert.match(words(view), /Finished today8 done without you/)
    assert.match(words(view), /Waiting on you now: 3 drafts, 2 your call\./)
    assert.equal(textOf(byClass(view, 'hm-total')[0] ?? null), '11')
    assert.deepEqual(
      flat(view)
        .filter((n) => String(n.attrs['class']).startsWith('hm-arc'))
        .map((n) => n.attrs['class']),
      ['hm-arc light', 'hm-arc amber', 'hm-arc green', 'hm-arc grey'],
      'no arc for a count of zero',
    )
  })

  it('adds a Changes asked row, apart from Commented, only when a request ended today', () => {
    const asked = {
      commented: 4,
      requested: 2,
      approved: 3,
      draftsLeft: 1,
      noFindings: 1,
      yourCall: 2,
      failed: 0,
    }
    const view = render.homeView(inbox({}, { endedToday: asked }), NOW)
    const rows = endedRows(view)
    assert.deepEqual(rows.slice(0, 4), [
      ['Commented', '4'],
      ['Left to you', '3'],
      ['Approved', '3'],
      ['Changes asked', '2'],
    ])
    assert.equal(textOf(byClass(view, 'hm-total')[0] ?? null), '13')
    // and none when no request ended
    const plain = endedRows(render.homeView(inbox(), NOW))
    assert.ok(!plain.some((r) => r[0] === 'Changes asked'))
  })

  it('says nothing ended today when every count is zero', () => {
    const zero = {
      commented: 0,
      requested: 0,
      approved: 0,
      draftsLeft: 0,
      noFindings: 0,
      yourCall: 0,
      failed: 0,
    }
    const view = render.homeView(inbox({}, { endedToday: zero }), NOW)
    assert.equal(endedRows(view).length, 0)
    assert.match(words(view), /No review has finished today\./)
  })

  it('leaves the line of what waits now out when nothing does', () => {
    const idle = {
      ...baseHome().kpis,
      needsYou: { total: 0, drafts: 0, yourCall: 0, newLastHour: 0 },
    }
    const view = render.homeView(inbox({}, { kpis: idle }), NOW)
    assert.doesNotMatch(words(view), /Waiting on you now/)
  })
})

describe('what the page may carry', () => {
  it('drops a list, group or toggle attribute that is not one of the fixed ones', () => {
    const made: Record<string, string>[] = []
    const doc = {
      createTextNode: (t: string) => t,
      createElement: () => {
        const attrs: Record<string, string> = {}
        made.push(attrs)
        return {
          style: { setProperty: () => undefined },
          setAttribute: (n: string, v: string) => void (attrs[n] = v),
          appendChild: () => undefined,
        }
      },
    }
    const h = render.toDom
    h(doc, {
      tag: 'button',
      attrs: {
        'data-list': 'evil',
        'data-group': 'evil',
        'aria-expanded': 'maybe',
        'aria-pressed': 'yes',
      },
      children: [],
    })
    h(doc, {
      tag: 'button',
      attrs: {
        'data-list': 'failed',
        'data-group': 'forks',
        'aria-expanded': 'true',
        'aria-pressed': 'false',
      },
      children: [],
    })
    assert.deepEqual(made[0], {})
    assert.deepEqual(made[1], {
      'data-list': 'failed',
      'data-group': 'forks',
      'aria-expanded': 'true',
      'aria-pressed': 'false',
    })
  })

  it('wires the list and group buttons in the page, from the data already read', () => {
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(app, /button\[data-list\]/)
    assert.match(app, /button\[data-group\]/)
    assert.match(app, /home: \(doc, now\) => homeView\(doc, now, homeUi\)/)
    assert.match(app, /JSON\.stringify\(homeUi\)/)
    assert.match(app, /from '\.\/home\.js'/)
  })
})

describe('the Actions menu of a row', () => {
  const detailsOf = (view: Node[]): Node[] => flat(view).filter((n) => n.tag === 'details')

  it('keeps which menu is open by its key, and closes only the one that was open', () => {
    const ui = render.newHomeUi()
    const open = render.setMenu(ui, 'menu-3', true)
    assert.equal(open.menu, 'menu-3')
    assert.equal(render.setMenu(open, 'menu-3', true), open)
    assert.equal(
      render.setMenu(open, 'menu-4', false),
      open,
      'another menu closing changes nothing',
    )
    assert.equal(render.setMenu(open, 'menu-3', false).menu, null)
    assert.equal(render.setMenu(open, 'menu-4', true).menu, 'menu-4')
    assert.equal(render.setMenu(ui, 'nonsense', true), ui)
    assert.equal(render.setMenu(ui, undefined, true), ui)
  })

  it('is drawn open again after a redraw when the page says it was open, and only that one', () => {
    const data = inbox({}, { groups: [group('blockers', 2, [row(1), row(2)])] })
    const needs: Ui = { list: 'needs', open: null }
    const closed = detailsOf(render.homeView(data, NOW, needs))
    assert.equal(closed.length, 2)
    assert.ok(closed.every((d) => d.attrs['open'] === null || d.attrs['open'] === undefined))
    const redrawn = detailsOf(render.homeView(data, NOW + MIN, { ...needs, menu: 'menu-2' }))
    assert.deepEqual(
      redrawn.map((d) => d.attrs['open'] ?? null),
      [null, 'open'],
    )
  })

  it('lets the open attribute through only with its own value', () => {
    const made: Record<string, string>[] = []
    const doc = {
      createTextNode: (text: string) => ({ text }),
      createElement: () => {
        const attrs: Record<string, string> = {}
        made.push(attrs)
        return {
          style: { setProperty: () => undefined },
          setAttribute: (name: string, value: string) => {
            attrs[name] = value
          },
          appendChild: () => undefined,
        }
      },
    }
    render.toDom(doc, { tag: 'details', attrs: { open: 'yes' }, children: [] })
    render.toDom(doc, { tag: 'details', attrs: { open: 'open' }, children: [] })
    assert.deepEqual(made, [{}, { open: 'open' }])
  })

  it('is closed by Escape with focus back on its button, and by a click outside, in the page', () => {
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.match(app, /event\.key !== 'Escape'/)
    assert.match(app, /menu\.open = false\s*\n\s*menu\.querySelector\('summary'\)\?\.focus\(\)/)
    assert.match(app, /document\.addEventListener\('click'/)
    assert.match(app, /!menu\.contains\(event\.target\)\) menu\.open = false/)
    assert.match(app, /'toggle'/)
    assert.match(app, /setMenu\(homeUi,/)
  })
})

describe('the Home tab and the Home screen do not share a class', () => {
  it('lists only open pull requests in the side menu: Home has no tab of its own', () => {
    assert.deepEqual(render.tabBarView('#/', []), [])
  })

  it('scopes the screen rule to the main element, with no rule for a bare .home', () => {
    const css = pageCss(FOLDER)
    assert.doesNotMatch(css, /^\.home\s*[{,]/m)
    assert.doesNotMatch(css, /,\s*\.home\s*\{/)
    assert.match(css, /^main > \.home \{/m)
    assert.doesNotMatch(css, /\.tab\.home|\.tab\s+\.home/)
  })

  it('keeps Home out of render.js: the shared helpers and the frame stay, the screen is in home.js', () => {
    const shared = readFileSync(join(FOLDER, 'render.js'), 'utf8')
    const home = readFileSync(join(FOLDER, 'home.js'), 'utf8')
    assert.doesNotMatch(shared, /export function homeView/)
    assert.match(home, /export function homeView/)
    assert.match(home, /from '\.\/render\.js'/)
    assert.doesNotMatch(shared, /from '\.\/home\.js'/)
  })
})

describe('Home with several reviews at once', () => {
  const job = (n: number, over: Record<string, unknown> = {}) => ({
    repo: 'an-organisation-with-a-long-name/and-a-repository-with-one-too',
    number: n,
    title: `Job ${n}`,
    at: ago(4 * MIN),
    url: null,
    ...over,
  })
  const data = (places: number | undefined, waits?: string) =>
    inbox(
      { health: { ...health, ...(places === undefined ? {} : { places }) } },
      {
        reviewing: [job(1), job(2)],
        next: [job(3, waits === undefined ? {} : { waits })],
      },
    )

  it('says why the next one waits, passes in the plural and how many may run', () => {
    const text = words(render.homeView(data(3, 'big'), NOW))
    assert.match(text, /waits for the big review now running/)
    assert.match(text, /What they find shows here as each review ends\./)
    // how many may run is said by the status bar and Settings, not beside the reviews of the last hour
    assert.doesNotMatch(words([render.kpiStrip(data(3), NOW)]), /at once/)
  })

  it('says how many run by what runs, also when only one place is left', () => {
    const text = words(render.homeView(data(undefined), NOW))
    assert.match(text, /What they find shows here as each review ends\./)
    assert.doesNotMatch(text, / places/)
    assert.doesNotMatch(text, /waits for/)
    assert.match(words([render.kpiStrip(data(undefined), NOW)]), /3 new requests/)
  })
})

describe('the tabs that stand only while their list is full', () => {
  const tabs = (count: number, list = 'today') => {
    const data = inbox(
      { own: Array.from({ length: count }, (_, i) => finished(i + 1, 'own_review')) },
      {
        outcomes24h: {
          commented: 0,
          approved: 0,
          requested: count,
          noFindings: count,
          failed: count,
        },
      },
    )
    return flat(render.homeView(data, NOW, { list, open: null }))
      .filter((n) => typeof n.attrs['data-list'] === 'string')
      .map((n) => n.attrs['data-list'])
  }
  const steady = ['today', 'needs', 'changes', 'approved']

  it('keeps Today, Needs you, Commented and Approved, and draws the rest with something in it', () => {
    assert.deepEqual(tabs(0), steady)
    assert.deepEqual(tabs(1), [
      'today',
      'needs',
      'changes',
      'approved',
      'requested',
      'none',
      'failed',
      'own',
    ])
  })

  it('keeps the tab of the list on show when its last row has left', () => {
    for (const list of ['requested', 'none', 'failed'])
      assert.deepEqual(
        tabs(0, list).filter((name) => name !== list),
        steady,
        list,
      )
    for (const list of ['requested', 'none', 'failed']) assert.ok(tabs(0, list).includes(list))
    assert.equal(tabs(0, 'own').includes('own'), false, 'Your own has no rows to come back to')
  })
})
