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
  compactDuration(ms: number): string
  newHomeUi(): Ui
  chooseList(ui: Ui, name: string): Ui
  setMenu(ui: Ui, key: unknown, open: boolean): Ui
  tabBarView(hash: string, tabs: unknown[]): Node[]
  step(n: number, max: number): number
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
  version: 1,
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
    (render.kpiStrip(data, NOW).children as Node[]).map((li) => ({
      label: textOf((li.children as Node[])[0] ?? null),
      text: textOf(li),
    }))

  it('shows Needs you in colour with its drafts and your call, and the new items of the last hour only when there are some', () => {
    const [needs] = byClass([render.kpiStrip(inbox(), NOW)], 'kpi-v amber')
    assert.equal(textOf(needs ?? null), '5')
    const text = cells(inbox())[0]?.text ?? ''
    assert.match(text, /3 drafts · 2 your call/)
    assert.doesNotMatch(text, /new in the last hour/)
    const fresh = inbox(
      {},
      {
        kpis: {
          ...baseHome().kpis,
          needsYou: { total: 5, drafts: 3, yourCall: 2, newLastHour: 2 },
        },
      },
    )
    assert.match(cells(fresh)[0]?.text ?? '', /2 new in the last hour/)
    assert.match(
      cells(inbox({ truncated: true }))[0]?.text ?? '',
      /5\+/,
      'a cut waiting list shows a plus',
    )
  })

  it('colours only Needs you', () => {
    const tones = byClass([render.kpiStrip(inbox(), NOW)], 'kpi-v amber')
    assert.equal(tones.length, 1)
    assert.equal(byClass([render.kpiStrip(inbox(), NOW)], 'kpi-v').length, 4)
  })

  it('gives the queue with its oldest waiting age, the backlog apart, and says nothing waits when nothing does', () => {
    const queue = cells(inbox())[1]?.text ?? ''
    assert.match(queue, /Queue.*4.*oldest waiting 50 m/)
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
    assert.match(text, /nothing is waiting/)
  })

  it('gives the reviews run in the last hour with the requests that arrived, and that reviews run one at a time', () => {
    const text = cells(inbox())[2]?.text ?? ''
    assert.match(text, /Reviews run in the last hour.*2.*3 arrived.*one review at a time/)
  })

  it('gives the median wait with the window it is over, and leaves it out when no review has a wait', () => {
    const text = cells(inbox())[3]?.text ?? ''
    assert.match(text, /Median wait.*1 h 37 m.*last 24 hours.*request to review, 6 reviews/)
    const none = inbox({}, { kpis: { ...baseHome().kpis, wait: { medianMs: null, reviews: 0 } } })
    assert.equal(
      cells(none).some((c) => c.label === 'Median wait'),
      false,
    )
    assert.equal(cells(none).length, 4)
  })

  it("gives today's cost with the reviews against the cap, and leaves it out when no cost was reported", () => {
    assert.match(
      cells(inbox())[4]?.text ?? '',
      /Started today.*9.*no daily cap.*\$12\.35 at API prices/,
    )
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
    assert.match(text, /Started today.*9.*of 40 allowed/)
    assert.match(text, /some figures missing/)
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
    assert.match(cells(withCap)[4]?.text ?? '', /Started today.*12.*of 40 allowed/)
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
    assert.equal(byClass(render.homeView(inbox(), NOW), 'alert').length, 0)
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
      textOf(byClass([alert(over)], 'alert-acts')[0] as Node)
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
      const acts = byClass([alert(c)], 'alert-acts')[0]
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
      ((byClass([growth], 'alert-acts')[0]?.children ?? []) as Node[]).map((a) => a.attrs['href']),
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
  const tabs = (data: unknown, ui?: Ui) =>
    byClass(render.homeView(data, NOW, ui), 'ltab on').concat(
      byClass(render.homeView(data, NOW, ui), 'ltab'),
    )
  const labels = (data: unknown) =>
    flat(render.homeView(data, NOW))
      .filter((n) => typeof n.attrs['data-list'] === 'string')
      .map((n) => [n.attrs['data-list'], textOf(n)])

  it('has the five lists with their true counts for the last 24 hours, not the number of rows listed', () => {
    const data = inbox({ recent: [finished(1, 'approved')] })
    assert.deepEqual(labels(data), [
      ['needs', 'Needs you5'],
      ['changes', 'Commented11'],
      ['approved', 'Approved7'],
      ['none', 'No findings3'],
      ['failed', 'Failed1'],
    ])
    assert.deepEqual(render.HOME_LISTS, [
      'needs',
      'changes',
      'requested',
      'approved',
      'none',
      'failed',
      'own',
    ])
  })

  it('adds a Requested changes tab with its own count only when a request finished in the last 24 hours', () => {
    const data = inbox(
      {},
      { outcomes24h: { commented: 11, requested: 3, approved: 7, noFindings: 3, failed: 1 } },
    )
    assert.deepEqual(
      labels(data).map(([list, text]) => [list, text]),
      [
        ['needs', 'Needs you5'],
        ['changes', 'Commented11'],
        ['requested', 'Requested changes3'],
        ['approved', 'Approved7'],
        ['none', 'No findings3'],
        ['failed', 'Failed1'],
      ],
    )
    // the Commented count has no request in it, and no tab says so when none finished
    assert.ok(!labels(inbox()).some(([list]) => list === 'requested'))
  })

  it('shows a plus on Needs you when its list was cut, and marks the list on show', () => {
    assert.deepEqual(labels(inbox({ truncated: true }))[0], ['needs', 'Needs you5+'])
    const pressed = flat(render.homeView(inbox(), NOW, { list: 'approved', open: null }))
      .filter((n) => typeof n.attrs['data-list'] === 'string')
      .map((n) => [n.attrs['data-list'], n.attrs['aria-pressed']])
    assert.deepEqual(pressed, [
      ['needs', 'false'],
      ['changes', 'false'],
      ['approved', 'true'],
      ['none', 'false'],
      ['failed', 'false'],
    ])
    assert.equal(tabs(inbox()).length, 5)
  })

  it('links View all with its count to the screen of the list on show', () => {
    const view = flat(render.homeView(inbox(), NOW)).find((n) => n.attrs['class'] === 'view-all')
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
      /Nothing finished here in the last 24 hours\./,
    )
    assert.doesNotMatch(approved, /Showing the newest/)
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
    assert.match(
      words(render.homeView(data, NOW, { list: 'approved', open: null })),
      /Showing the newest 1 of 37\./,
    )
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

  it('gives the queued-again tag its own full-width line after the row, and shows a Comment row’s severities beside its tag', () => {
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
    const nodes = render.homeView(data, NOW, { list: 'changes', open: null })
    const [rowNode] = byClass(nodes, 'recent-row')
    const kids = (rowNode?.children ?? []).filter((k): k is Node => typeof k !== 'string')
    const line = kids[kids.length - 1]
    assert.equal(
      line?.attrs['class'],
      'again-line',
      'the tag is the last part of the row, on its own line',
    )
    assert.match(textOf(line ?? null), /Queued again · place 1 \(reviews are paused\)/)
    const cell = kids.find((k) => k.attrs['class'] === 'kind-cell')
    assert.match(textOf(cell ?? null), /Comment posted1 blocker2 major/)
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
    assert.deepEqual(
      byClass(render.homeView(quiet, NOW, { list: 'changes', open: null }), 'again-line'),
      [],
    )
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
    assert.deepEqual(ui, { list: 'needs', open: null, menu: null })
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

  it('names every group the service can send, with its count, in the order sent', () => {
    const view = render.homeView(inbox({}, { groups: all }), NOW)
    const names = byClass(view, 'grp-name').map(textOf)
    assert.deepEqual(names, Object.values(NAMES))
    assert.deepEqual([...render.HOME_GROUPS], Object.keys(NAMES))
  })

  it('opens the first group and closes the others, and opens a group the page chose', () => {
    const toggles = (ui: Ui) =>
      flat(render.homeView(inbox({}, { groups: all }), NOW, ui))
        .filter((n) => typeof n.attrs['data-group'] === 'string')
        .map((n) => [n.attrs['data-group'], n.attrs['aria-expanded']])
    assert.deepEqual(toggles(render.newHomeUi()).slice(0, 3), [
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
    const view = render.homeView(inbox({}, { groups: [g] }), NOW)
    assert.deepEqual(byClass(view, 'grp-n').map(textOf), ['7'])
    assert.deepEqual(byClass(view, 'grp-meta cut').map(textOf), ['api 4 · web 3 · oldest 2 h'])
  })

  it('keeps the owner in a meta line when the repositories on Home do not share one', () => {
    const g = {
      ...group('blockers', 7),
      repos: [
        { repo: 'acme/api', count: 4 },
        { repo: 'globex/web', count: 3 },
      ],
      oldestAt: ago(2 * HOUR),
    }
    const view = render.homeView(inbox({}, { groups: [g] }), NOW)
    assert.deepEqual(byClass(view, 'grp-meta cut').map(textOf), [
      'acme/api 4 · globex/web 3 · oldest 2 h',
    ])
  })

  it('says what Other and the unrated group hold, and leaves the groups that name themselves unexplained', () => {
    const view = render.homeView(
      inbox({}, { groups: [group('unrated', 1), group('other', 1), group('blockers', 1)] }),
      NOW,
      { list: 'needs', open: ['unrated', 'other', 'blockers'], menu: null },
    )
    const hints = byClass(view, 'grp-hint').map(textOf)
    assert.equal(hints.length, 2)
    assert.match(hints[0] ?? '', /no recorded severity/)
    assert.match(hints[1] ?? '', /Every other reason/)
  })

  it('has no breadcrumb row on Home: the title is there for a screen reader and drawn nowhere', () => {
    const [title] = render.homeView(inbox(), NOW)
    assert.equal(title?.attrs['class'], 'sr')
    assert.equal(textOf(title ?? null), 'Home')
  })

  it('lists at most the rows the service sent and says how many more are in the group', () => {
    const rows = [row(1), row(2), row(3), row(4)]
    const view = render.homeView(inbox({}, { groups: [group('blockers', 9, rows)] }), NOW)
    assert.equal(byClass(view, 'grp-row').length, 4)
    assert.deepEqual(byClass(view, 'grp-more').map(textOf), ['5 more in this group, Blockers'])
    const exact = render.homeView(
      inbox({}, { groups: [group('blockers', 2, [row(1), row(2)])] }),
      NOW,
    )
    assert.equal(byClass(exact, 'grp-more').length, 0)
  })

  it('draws a row with the reference in mono, the title cut to one line, the author and the age', () => {
    const view = render.homeView(
      inbox({}, { groups: [group('blockers', 1, [row(3, { title: 'T'.repeat(300) })])] }),
      NOW,
    )
    const [r] = byClass(view, 'grp-row')
    const kids = (r?.children ?? []) as Node[]
    assert.equal(textOf(kids[0] ?? null), 'acme/api#103')
    assert.equal(kids[0]?.attrs['href'], '#/pull/acme/api/103')
    assert.equal(kids[1]?.attrs['class'], 'cut ttl')
    assert.equal(kids[1]?.attrs['title'], 'T'.repeat(300))
    assert.equal(textOf(kids[2] ?? null), 'sam')
    assert.equal(textOf(kids[3] ?? null), '30 m')
  })

  it('leaves the author empty when PRowlet has none', () => {
    const view = render.homeView(
      inbox({}, { groups: [group('blockers', 1, [row(1, { author: null })])] }),
      NOW,
    )
    assert.equal(textOf(byClass(view, 'who cut')[0] ?? null), '')
  })

  it('gives each group one action, Open first, to the oldest item pull request page, and never Post all', () => {
    const view = render.homeView(inbox({}, { groups: all }), NOW)
    const firsts = flat(view).filter(
      (n) =>
        typeof n.attrs['data-key'] === 'string' && String(n.attrs['data-key']).startsWith('first-'),
    )
    assert.equal(firsts.length, 9)
    assert.equal(firsts[0]?.attrs['href'], '#/pull/acme/api/101')
    assert.match(textOf(firsts[0] ?? null), /^Open first in Blockers/)
    assert.doesNotMatch(words(view), /Post all/)
    const notice = render.homeView(
      inbox({}, { groups: [group('other', 1, [row(1, { repo: null, number: null, url: null })])] }),
      NOW,
    )
    assert.equal(
      flat(notice).filter((n) => String(n.attrs['data-key'] ?? '').startsWith('first-')).length,
      0,
    )
  })

  it("says nothing needs you, in the page's words, when there are no groups", () => {
    const empty = render.homeView(inbox({}, { groups: [] }), NOW)
    assert.match(words(empty), /Nothing needs you right now\./)
    assert.equal(
      flat(empty).filter((n) => String(n.attrs['class'] ?? '').includes('mascot-watching')).length,
      1,
    )
    const mascot = flat(empty).find((n) =>
      String(n.attrs['class'] ?? '').includes('mascot-watching'),
    )
    assert.equal(mascot?.attrs['aria-hidden'], 'true')
    const busy = render.homeView(inbox({}, { groups: [group('other', 1, [row(1)])] }), NOW)
    assert.equal(
      flat(busy).filter((n) => String(n.attrs['class'] ?? '').includes('mascot-watching')).length,
      0,
    )
  })

  it('says older items are not shown, and how many were replaced, only when so', () => {
    assert.match(
      words(render.homeView(inbox({ truncated: true }), NOW)),
      /only the newest 1000 are looked at/,
    )
    assert.doesNotMatch(words(render.homeView(inbox(), NOW)), /only the newest 1000/)
    assert.match(
      words(render.homeView(inbox({ counts: { needsYou: 1, superseded: 2, replaced: 2 } }), NOW)),
      /2 older items were replaced/,
    )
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
    const [r] = byClass(view, 'now-row')
    const kids = (r?.children ?? []) as Node[]
    assert.equal(textOf(kids[0] ?? null), 'acme/api#7')
    assert.equal(kids[0]?.attrs['href'], '#/pull/acme/api/7')
    assert.equal(textOf(kids[1] ?? null), 'started 4 m ago')
    assert.equal(textOf(kids[2] ?? null), 'Job 7')
    assert.match(words(view), /the pass in progress is not shown/)
    assert.doesNotMatch(words(view), /Nothing is being reviewed/)
  })

  it('lists the next queued reviews in order, how many more wait, and that reviews are paused when they are', () => {
    const data = inbox(
      { health: { ...health, paused: { by: 'you', since: null } } },
      { next: [job(8, ago(30 * MIN)), job(9, ago(10 * MIN))], nextMore: 5 },
    )
    const view = render.homeView(data, NOW)
    const text = words(view)
    assert.match(text, /Next in line\. Reviewing is paused\./)
    assert.match(text, /acme\/api#8found 30 m agoJob 8.*acme\/api#9found 10 m agoJob 9/)
    assert.match(text, /and 5 more queued/)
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
      /^Arrived 3, reviewed 2 at 2:00.PM$/,
    )
    assert.match(
      render.chartWords({ arrived: 1, reviewed: 0, label: '15:00', partial: true }),
      /^Arrived 1, reviewed 0 at 3:00.PM, hour still in progress$/,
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
      .filter((n) => n.attrs['class'] === 'sr' && /^Arrived/.test(textOf(n)))
      .map(textOf)
    assert.equal(spoken.length, 7)
    assert.match(spoken[0] ?? '', /^Arrived 3, reviewed 2 at 8:00.AM$/)
    assert.match(spoken[6] ?? '', /^Arrived 5, reviewed 3 at 2:00.PM, hour still in progress$/)
  })

  it('labels the chart as a list, hides the bars from a screen reader and sets each bar by a step of the largest count', () => {
    const view = render.homeView(
      inbox(
        {},
        {
          chart: chart([
            [10, 5],
            [0, 0],
            [0, 0],
            [0, 0],
            [0, 0],
            [0, 0],
            [2, 10],
          ]),
        },
      ),
      NOW,
    )
    const [list] = byClass(view, 'chart')
    assert.match(String(list?.attrs['aria-label']), /Arrived and reviewed per hour, last 7 hours/)
    const bars = byClass(view, 'bars')
    assert.ok(bars.every((b) => b.attrs['aria-hidden'] === 'true'))
    const classes = flat(view)
      .filter((n) => /^bar /.test(String(n.attrs['class'])))
      .map((n) => n.attrs['class'])
    assert.deepEqual(classes.slice(0, 2), ['bar arr h20', 'bar rev h10'])
    assert.deepEqual(classes.slice(-2), ['bar arr h4', 'bar rev h20'])
    assert.match(words(view), /ArrivedReviewed/)
  })

  it('draws a count above zero at least one step tall, and zero as none', () => {
    assert.equal(render.step(0, 100), 0)
    assert.equal(render.step(1, 100), 1)
    assert.equal(render.step(2, 100), 1)
    assert.equal(render.step(100, 100), 20)
    assert.equal(render.step(5, 0), 0)
    const view = render.homeView(
      inbox(
        {},
        {
          chart: chart([
            [1, 0],
            [0, 0],
            [0, 0],
            [0, 0],
            [0, 0],
            [0, 0],
            [200, 1],
          ]),
        },
      ),
      NOW,
    )
    const classes = flat(view)
      .filter((n) => /^bar /.test(String(n.attrs['class'])))
      .map((n) => n.attrs['class'])
    assert.deepEqual(classes.slice(0, 2), ['bar arr h1', 'bar rev h0'])
    assert.deepEqual(classes.slice(-2), ['bar arr h20', 'bar rev h1'])
  })

  it('labels every other hour, and marks the hour in progress', () => {
    const counts: [number, number][] = Array.from({ length: 7 }, () => [1, 1])
    const view = render.homeView(inbox({}, { chart: chart(counts) }), NOW)
    assert.deepEqual(byClass(view, 'hr').map(textOf), [
      '8 AM',
      '',
      '10 AM',
      '',
      '12 PM',
      '',
      '2 PM',
    ])
    assert.equal(byClass(view, 'col partial').length, 1)
  })

  it('draws no bars, and says so, when nothing arrived and nothing was reviewed', () => {
    const view = render.homeView(inbox(), NOW)
    assert.equal(byClass(view, 'chart').length, 0)
    assert.match(words(view), /No request arrived and no review finished in the last 7 hours\./)
  })
})

describe('done today', () => {
  it('lists the four finished outcomes with their true counts and the total in the heading, and the waiting items apart', () => {
    const view = render.homeView(inbox(), NOW)
    const rows = byClass(view, 'done-row').map((r) =>
      (r.children as Node[]).map(textOf).filter((t) => t !== ''),
    )
    assert.deepEqual(rows, [
      ['Commented', '4'],
      ['Approved', '3'],
      ['No findings', '1'],
      ['Failed', '0'],
      ['Left to you', '3'],
    ])
    assert.match(words(view), /Ended today · 11/)
    assert.match(words(view), /Waiting on you now: 3 drafts, 2 your call\./)
    const fills = flat(view)
      .filter((n) => /^fill /.test(String(n.attrs['class'])))
      .map((n) => n.attrs['class'])
    assert.deepEqual(fills, [
      'fill blue w20',
      'fill green w15',
      'fill grey w5',
      'fill coral w0',
      'fill amber w15',
    ])
  })

  it('adds a Requested changes row, apart from Commented, only when a request ended today', () => {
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
    const rows = byClass(view, 'done-row').map((r) =>
      (r.children as Node[]).map(textOf).filter((t) => t !== ''),
    )
    assert.deepEqual(rows.slice(0, 3), [
      ['Commented', '4'],
      ['Requested changes', '2'],
      ['Approved', '3'],
    ])
    assert.match(words(view), /Ended today · 13/)
    // and none when no request ended
    const plain = byClass(render.homeView(inbox(), NOW), 'done-row').map((r) =>
      (r.children as Node[]).map(textOf).filter((t) => t !== ''),
    )
    assert.ok(!plain.some((r) => r[0] === 'Requested changes'))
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
    assert.equal(byClass(view, 'done-row').length, 0)
    assert.match(words(view), /Ended today · 0/)
    assert.match(words(view), /No review has ended today\./)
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
    const closed = detailsOf(render.homeView(data, NOW))
    assert.equal(closed.length, 2)
    assert.ok(closed.every((d) => d.attrs['open'] === null || d.attrs['open'] === undefined))
    const redrawn = detailsOf(
      render.homeView(data, NOW + MIN, { ...render.newHomeUi(), menu: 'menu-2' }),
    )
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
  it('names the tab link start, never home', () => {
    const [first] = render.tabBarView('#/', [])
    const link = flat([first ?? null]).find((n) => n.tag === 'a')
    assert.equal(link?.attrs['class'], 'tab start')
    assert.doesNotMatch(String(link?.attrs['class']), /\bhome\b/)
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
    assert.match(text, /the passes in progress are not shown/)
    assert.match(words([render.kpiStrip(data(3), NOW)]), /up to 3 reviews at once/)
  })

  it('says today’s words with one place', () => {
    const text = words(render.homeView(data(undefined), NOW))
    assert.match(text, /the pass in progress is not shown/)
    assert.doesNotMatch(text, /waits for/)
    assert.match(words([render.kpiStrip(data(undefined), NOW)]), /one review at a time/)
  })
})
