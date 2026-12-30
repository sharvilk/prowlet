// Activity, Usage, Settings and the command palette, drawn from fixtures: the filters, the chart's data and spoken
// labels, the settings' grouping and redaction, the palette's matching, sections and keys, and that an action chosen in
// the palette is only a request for the same confirmation the buttons use. Fixtures are synthetic (acme/api).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Row = Record<string, unknown>
type Ui = { kind: string; repo: string | null; checks?: boolean }
type Item = { id: string; kind: string; label: string | null; run: Record<string, unknown> }
type Results = { sections: { title: string; items: Item[] }[]; items: Item[] }
type Screens = {
  newActivityUi(): Ui
  chooseActivityChip(ui: Ui, value: unknown, doc: unknown): Ui
  filterActivity(rows: Row[], ui: Ui): Row[]
  chipOf(kind: string): string
  chipOfRow(row: Row): string
  isCheck(row: Row): boolean
  isQuietCheck(row: Row): boolean
  splitDetail(detail: string): { lead: string; more: string[] }
  collapseRows(rows: Row[]): { row: Row; count: number; oldest: string }[]
  hiddenChecks(rows: Row[], ui: Ui): number
  activityView(doc: unknown, now: number, ui?: Ui, inbox?: unknown): Node[]
  usageView(doc: unknown, now: number, inbox?: unknown): Node[]
  settingsView(doc: unknown): Node[]
  twoColumns(groups: (Node | null)[]): Node[]
  dayWords(day: unknown, today: string): string
  barClass(share: number): string
  scaleTop(max: number): number
  matchScore(query: string, text: string): number | null
  palettePulls(inbox: unknown, tabs: unknown[], tabsFirst?: boolean): Row[]
  paletteResults(context: unknown, query: string): Results
  runItem(item: Item): Record<string, unknown>
  movePalette(index: number, key: string, count: number): number | null
  paletteView(results: Results, index: number): Node[]
}
let screens: Screens
let render: { setShownZone(zone: unknown): boolean }
before(async () => {
  screens = (await import(pathToFileURL(join(FOLDER, 'screens.js')).href)) as Screens
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as typeof render
})

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const MIN = 60_000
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
const said = (nodes: Node[]): string => nodes.map(textOf).join(' | ')
const byClass = (nodes: Node[], name: string): Node[] =>
  flat(nodes).filter((n) =>
    String(n.attrs['class'] ?? '')
      .split(' ')
      .includes(name),
  )

// ---------------------------------------------------------------------------------------------

const event = (id: number, kind: string, repo: string | null, over: Row = {}): Row => ({
  id,
  at: ago(id * MIN),
  kind,
  repo,
  number: repo === null ? null : 100 + id,
  headSha: null,
  detail: `sentence ${id}`,
  ...over,
})
const history = [
  event(1, 'review_started', 'acme/api'),
  event(2, 'review_done', 'acme/web'),
  event(3, 'posted_draft', 'acme/api'),
  event(4, 'approvals', null),
  event(5, 'usage_limit', null),
  event(6, 'review_failed', 'acme/api'),
  event(7, 'notification', 'acme/web'),
  event(8, 'some_future_kind', null),
]
const activityDoc = (over: Row = {}) => ({
  zone: 'America/Los_Angeles',
  activity: history,
  truncated: false,
  ...over,
})

describe('Activity: what a row says at once, and what waits behind More', () => {
  const split = (detail: string) => screens.splitDetail(detail)

  it('cuts a sentence written now at its first clause', () => {
    assert.deepEqual(
      split('reviewed, comments posted: 36 findings; review 7; large pull request'),
      {
        lead: 'reviewed, comments posted: 36 findings',
        more: ['review 7', 'large pull request'],
      },
    )
    assert.deepEqual(split('you paused reviewing'), { lead: 'you paused reviewing', more: [] })
  })

  it('keeps what became of it beside an earlier version’s first clause', () => {
    for (const [detail, lead] of [
      [
        'review done: 36 findings; posted a Comment review as review 7; large pull request',
        'review done: 36 findings; posted a Comment review as review 7',
      ],
      [
        'review done: 1 finding (dry run: nothing posted); would post a Comment review (findings); more',
        'review done: 1 finding (dry run: nothing posted); would post a Comment review (findings)',
      ],
      [
        'review done: 2 findings; the pull request was merged meanwhile; posted a Comment review as review 7; more',
        'review done: 2 findings; the pull request was merged meanwhile; posted a Comment review as review 7',
      ],
      [
        'review done: 2 findings; the Comment was not posted (paused); left a private draft as review 7; more',
        'review done: 2 findings; the Comment was not posted (paused); left a private draft as review 7',
      ],
      [
        'review done: 2 findings; the approval could not be posted (network); left a private draft as review 7',
        'review done: 2 findings; the approval could not be posted (network); left a private draft as review 7',
      ],
      [
        'review done: 2 findings; the request for changes could not be posted (server); left a private draft as review 7; more',
        'review done: 2 findings; the request for changes could not be posted (server); left a private draft as review 7',
      ],
      [
        'review failed: ran out of time; given up after 3 attempts; reviews are paused until 12:00',
        'review failed: ran out of time; given up after 3 attempts; reviews are paused until 12:00',
      ],
      [
        'head moves: 10 pull requests could not be checked; tried again at the next pass',
        'head moves: 10 pull requests could not be checked; tried again at the next pass',
      ],
      ['review done: 3 findings; large pull request, planned as parts', 'review done: 3 findings'],
    ] as const) {
      assert.equal(split(detail).lead, lead, detail)
    }
  })

  it('never cuts inside brackets', () => {
    assert.deepEqual(split('a (b; c); d'), { lead: 'a (b; c)', more: ['d'] })
  })

  it('reads a routine check whichever version wrote it', () => {
    for (const word of ['found', 'checked GitHub']) {
      const quiet = { kind: 'pass', detail: `${word}: 2 skipped` }
      const queued = { kind: 'pass', detail: `${word}: 1 queued, 2 skipped` }
      assert.deepEqual(
        [quiet, queued].map((row) => [screens.isCheck(row), screens.isQuietCheck(row)]),
        [
          [true, true],
          [true, false],
        ],
      )
      assert.equal(screens.chipOfRow(queued), 'checks')
    }
  })

  it('draws the rest as a details of its own, kept by the oldest of the rows it stands for', () => {
    const rows = [
      event(9, 'review_done', 'acme/api', { number: 1, detail: 'lead; one; two' }),
      event(4, 'review_done', 'acme/api', { number: 1, detail: 'lead; one; two' }),
      event(3, 'paused', null),
    ]
    const nodes = screens.activityView(activityDoc({ activity: rows }), NOW)
    const folds = flat(nodes).filter((n) => n.tag === 'details')
    assert.equal(folds.length, 1, 'a sentence of one clause has no More')
    assert.equal(folds[0]?.attrs['data-section'], 'act-4')
    assert.deepEqual(
      flat(folds)
        .filter((n) => n.tag === 'li' || n.tag === 'summary')
        .map(textOf),
      ['More', 'one', 'two'],
    )
    assert.match(said(nodes), /lead · 2 times/)
  })
})

describe('Activity', () => {
  it('sorts every kind of history row into one chip, and an unknown kind into notices', () => {
    const chips = Object.fromEntries(
      history.map((e) => [e['kind'] as string, screens.chipOf(e['kind'] as string)]),
    )
    assert.deepEqual(chips, {
      review_started: 'reviews',
      review_done: 'reviews',
      posted_draft: 'posts',
      approvals: 'approvals',
      usage_limit: 'holds',
      review_failed: 'failures',
      notification: 'notices',
      some_future_kind: 'notices',
    })
  })

  it("draws today's hours from the inbox the page already has, and nothing without one", () => {
    const inbox = { home: { chart: [{ label: '13:00', arrived: 2, reviewed: 1 }] } }
    const drawn = said(screens.activityView(activityDoc(), NOW, undefined, inbox))
    assert.match(drawn, /Since 1.PM/)
    assert.match(drawn, /2 asked/)
    assert.doesNotMatch(said(screens.activityView(activityDoc(), NOW)), /Since 1|2 asked/)
  })

  it('shows every row with its sentence and ref, and the counts of each chip', () => {
    const nodes = screens.activityView(activityDoc(), NOW)
    const text = said(nodes)
    for (let i = 1; i <= 8; i++) assert.ok(text.includes(`sentence ${i}`), `row ${i}`)
    const chips = byClass(nodes, 'track-tab').map(textOf)
    assert.deepEqual(chips.slice(0, 7), [
      'All8',
      'Reviews2',
      'Posts1',
      'Approvals1',
      'Holds1',
      'Failures1',
      'Notices2',
    ])
    assert.deepEqual(chips.slice(7), ['api3', 'web2'])
  })

  it('leaves out a kind chip with nothing behind it, unless it is the one chosen', () => {
    const doc = { ...activityDoc(), activity: history.filter((e) => e['kind'] !== 'approvals') }
    const chips = byClass(screens.activityView(doc, NOW), 'track-tab').map(textOf)
    assert.equal(
      chips.some((c) => c.startsWith('Approvals')),
      false,
    )
    const chosen = screens.chooseActivityChip(
      screens.newActivityUi(),
      'kind:approvals',
      activityDoc(),
    )
    assert.equal(
      byClass(screens.activityView(doc, NOW, chosen), 'track-tab').some((c) =>
        textOf(c).startsWith('Approvals'),
      ),
      true,
    )
  })

  it('filters by kind, by repository and by both, and a repository chip toggles', () => {
    const doc = activityDoc()
    let ui = screens.chooseActivityChip(screens.newActivityUi(), 'kind:reviews', doc)
    assert.deepEqual(
      screens.filterActivity(history, ui).map((e) => e['id']),
      [1, 2],
    )
    ui = screens.chooseActivityChip(ui, 'repo:acme/api', doc)
    assert.deepEqual(
      screens.filterActivity(history, ui).map((e) => e['id']),
      [1],
    )
    assert.equal(screens.chooseActivityChip(ui, 'repo:acme/api', doc).repo, null)
    const text = said(screens.activityView(doc, NOW, ui))
    assert.ok(text.includes('sentence 1') && !text.includes('sentence 2'))
  })

  it('ignores a chip the page did not draw', () => {
    const ui = screens.newActivityUi()
    assert.equal(screens.chooseActivityChip(ui, 'kind:nonsense', activityDoc()), ui)
    assert.equal(screens.chooseActivityChip(ui, 'repo:elsewhere/x', activityDoc()), ui)
    assert.equal(screens.chooseActivityChip(ui, 42, activityDoc()), ui)
  })

  it('calls out holds and failures, and no other row', () => {
    const nodes = screens.activityView(activityDoc(), NOW)
    const rows = byClass(nodes, 'act-row')
    const marked = rows.filter((r) => /\b(hold|fail)\b/.test(String(r.attrs['class'])))
    assert.deepEqual(
      marked.map((r) => textOf(r).match(/sentence (\d)/)?.[1]),
      ['5', '6'],
    )
  })

  it("writes each time in the owner's zone", () => {
    // The page shows every time in one zone, which the app sets from the service's zone before it draws.
    assert.equal(render.setShownZone('America/Los_Angeles'), true)
    const nodes = screens.activityView(
      activityDoc({
        activity: [event(1, 'review_done', 'acme/api', { at: '2026-12-07T20:00:00.000Z' })],
      }),
      NOW,
    )
    const time = flat(nodes).find((n) => n.tag === 'time')
    assert.ok(time !== undefined)
    assert.match(textOf(time), /12:00 PM/)
    assert.equal(time.attrs['datetime'], '2026-12-07T20:00:00.000Z')
  })

  it('has four figures: the newest entry, the reviews finished, and what was held or failed', () => {
    const cells = (activity: unknown[]) =>
      byClass(screens.activityView(activityDoc({ activity }), NOW), 'strip-cell').map(textOf)
    assert.deepEqual(cells(history), [
      'Newest entry1 mago',
      'Reviews finished1in the newest 8 entries',
      'Held up1waited for something',
      'Failed1did not work',
    ])
    assert.deepEqual(cells([]), [
      'Newest entry–nothing yet',
      'Reviews finished0in the newest 0 entries',
      'Held up0waited for something',
      'Failed0did not work',
    ])
  })

  it('says what an empty, a filtered-out and a cut list are', () => {
    assert.ok(
      said(screens.activityView(activityDoc({ activity: [] }), NOW)).includes(
        'Nothing has happened yet.',
      ),
    )
    assert.equal(
      byClass(screens.activityView(activityDoc({ activity: [] }), NOW), 'track-tab').length,
      0,
    )
    const none = screens.chooseActivityChip(
      screens.newActivityUi(),
      'kind:approvals',
      activityDoc(),
    )
    const filtered = screens.activityView(activityDoc({ activity: [history[0]] }), NOW, none)
    assert.ok(said(filtered).includes('Nothing here matches these filters.'))
    assert.ok(
      said(screens.activityView(activityDoc({ truncated: true }), NOW)).includes(
        'These are the newest 8 entries.',
      ),
    )
    assert.ok(!said(screens.activityView(activityDoc(), NOW)).includes('These are the newest'))
  })
})

// ---------------------------------------------------------------------------------------------

const totals = (over: Row = {}) => ({
  passes: 2,
  unreportedPasses: 0,
  partialPasses: 0,
  inputTokens: 10,
  outputTokens: 1200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 1.5,
  durationMs: 100,
  models: [],
  attempts: 3,
  ...over,
})
const day = (n: number, over: Row = {}) => ({
  day: `2026-11-${String(8 + n).padStart(2, '0')}`,
  attempts: 2,
  reviews: 1,
  outputTokens: 500,
  costUsd: 1,
  partial: false,
  ...over,
})
const usageDoc = (over: Row = {}) => ({
  windowDays: 30,
  zone: 'UTC',
  reviews: { today: 2, last7Days: 5, last30Days: 9 },
  reviewBudgetUsd: 4,
  daily: [
    day(0, { costUsd: 0.5 }),
    day(1, { costUsd: 2 }),
    day(2, { attempts: 0, reviews: 0, costUsd: 0 }),
    day(0, { day: '2026-12-07', partial: true, costUsd: 1 }),
  ],
  passes: [
    { pass: 'security', outputTokens: 750 },
    { pass: 'trace', outputTokens: 250 },
  ],
  totals: {
    today: totals(),
    last7Days: totals({ attempts: 10, costUsd: 12 }),
    last30Days: totals({ attempts: 40, costUsd: 99.5, partialPasses: 1 }),
  },
  attempts: [
    { at: ago(MIN), repo: 'acme/api', number: 2, attempt: 1, outcome: 'done', totals: totals() },
  ],
  truncated: false,
  ...over,
})
const inboxFor = (over: Row = {}) => ({
  health: { usageLimit: null },
  home: { kpis: { today: { reviews: 3, costUsd: 1, partial: false, dailyCap: 10 } } },
  ...over,
})

describe('Usage: a row of the attempts', () => {
  it('has when, which pull request, how it ended, output tokens and cost, each under its own heading', () => {
    const table = flat(screens.usageView(usageDoc(), NOW))
      .filter((n) => n.tag === 'table')
      .at(-1)
    assert.ok(table)
    const cells = (tag: string) =>
      flat([table])
        .filter((n) => n.tag === tag)
        .map(textOf)
    assert.deepEqual(cells('th'), ['When', 'Pull request', 'Result', 'Output tokens', 'Cost'])
    const [when, pull, result, output, cost] = cells('td')
    assert.match(when ?? '', /ago/)
    assert.match(pull ?? '', /acme.*api.*#2/)
    assert.equal(result, 'Completed')
    assert.deepEqual([output, cost], ['1,200', '$1.50'])
  })

  it('says the exact date and time of an attempt when the pointer rests on it', () => {
    const [time] = flat(screens.usageView(usageDoc(), NOW))
      .filter((n) => n.tag === 'time')
      .slice(-1)
    assert.match(String(time?.attrs['title']), /^Dec \d+, 2026, \d+:\d\d.[AP]M$/)
  })
})

describe('Activity: a note row', () => {
  it('names the repository alone, never a number, and is not a link', () => {
    const doc = {
      zone: 'UTC',
      activity: [
        event(1, 'note_added', 'acme/api', {
          at: ago(MIN),
          detail: 'you kept note m-3f9a1c20',
          number: null,
        }),
      ],
      truncated: false,
    }
    const nodes = screens.activityView(doc, NOW)
    const text = said(nodes)
    assert.ok(text.includes('you kept note m-3f9a1c20'))
    assert.ok(text.includes('acme/api'))
    assert.ok(!text.includes('#null'), text)
    assert.ok(!text.includes('#undefined'), text)
    const names = byClass(nodes, 'repo')
    assert.equal(names.length >= 1, true)
    assert.ok(names.every((n) => n.tag !== 'a' && n.attrs['href'] === undefined))
  })

  it('sorts into the Notices chip', () => {
    assert.equal(screens.chipOf('note_added'), 'notices')
    assert.equal(screens.chipOf('note_removed'), 'notices')
  })
})

describe('Activity: checks and dropped reviews', () => {
  const check = (id: number, detail: string, over: Row = {}): Row =>
    event(id, 'pass', null, { detail, ...over })
  const mixed = [
    check(1, 'found: 1 skipped', { at: ago(1 * MIN) }),
    check(2, 'found: 1 skipped', { at: ago(2 * MIN) }),
    check(3, 'found: 1 skipped', { at: ago(3 * MIN) }),
    check(4, 'found: 2 skipped', { at: ago(4 * MIN) }),
    check(5, 'found: 1 queued, 1 skipped', { at: ago(5 * MIN) }),
    check(6, 'GitHub notifications are unavailable: searching instead', { at: ago(6 * MIN) }),
    event(7, 'dropped', 'acme/api', {
      at: ago(7 * MIN),
      detail: 'Dropped: the pull request is closed or merged',
    }),
  ]
  const doc = (activity: Row[] = mixed) => ({ zone: 'UTC', activity, truncated: false })
  const ids = (rows: Row[]) => rows.map((r) => r['id'])

  it('gives the routine check rows their own Checks chip, and leaves other pass rows under Notices', () => {
    assert.deepEqual(
      mixed.map((r) => screens.chipOfRow(r)),
      ['checks', 'checks', 'checks', 'checks', 'checks', 'notices', 'notices'],
    )
  })

  it('hides the checks that found nothing new from All, and counts them; a check that queued something stays', () => {
    const ui = screens.newActivityUi()
    assert.deepEqual(ids(screens.filterActivity(mixed, ui)), [5, 6, 7])
    assert.equal(screens.hiddenChecks(mixed, ui), 4)
    const text = said(screens.activityView(doc(), NOW, ui))
    assert.match(text, /4 checks that found nothing new are hidden\. Show them/)
    const toggle = flat(screens.activityView(doc(), NOW, ui)).find(
      (n) => n.attrs['data-key'] === 'checks-toggle',
    )
    assert.equal(toggle?.attrs['data-chip'], 'checks:show')
  })

  it('shows them when asked, collapsed, and says how to hide them again', () => {
    const ui = screens.chooseActivityChip(screens.newActivityUi(), 'checks:show', doc())
    assert.equal(ui.checks, true)
    assert.deepEqual(ids(screens.filterActivity(mixed, ui)), [1, 2, 3, 4, 5, 6, 7])
    assert.equal(screens.hiddenChecks(mixed, ui), 0)
    const text = said(screens.activityView(doc(), NOW, ui))
    assert.match(text, /4 checks that found nothing new are shown\. Hide them/)
    assert.match(text, /found: 1 skipped · 3 times, 11:57.AM to 11:59.AM/)
    assert.equal(screens.chooseActivityChip(ui, 'checks:hide', doc()).checks, false)
    assert.equal(screens.chooseActivityChip(ui, 'checks:later', doc()), ui)
  })

  it('shows every check under the Checks chip without asking, and counts them in the chips', () => {
    const ui = screens.chooseActivityChip(screens.newActivityUi(), 'kind:checks', doc())
    assert.deepEqual(ids(screens.filterActivity(mixed, ui)), [1, 2, 3, 4, 5])
    const chips = byClass(
      screens.activityView(doc(), NOW, screens.newActivityUi()),
      'track-tab',
    ).map(textOf)
    assert.ok(chips.includes('All7'))
    assert.ok(chips.includes('Checks5'))
    assert.ok(chips.includes('Notices2'), 'the dropped row counts under Notices')
    assert.ok(!chips.includes('Reviews1'), 'it is not a review that ran')
  })

  it('collapses rows that follow each other with the same sentence, and never two different sentences', () => {
    const groups = screens.collapseRows(mixed.slice(0, 4))
    assert.deepEqual(
      groups.map((g) => [g.row['id'], g.count, g.oldest]),
      [
        [1, 3, ago(3 * MIN)],
        [4, 1, ago(4 * MIN)],
      ],
    )
    // each of kind, repository and number alone keeps two rows apart: the other fields are equal
    const same = { detail: 'same', number: 7 }
    const base = event(1, 'review_done', 'acme/api', same)
    const apartBy = (field: Row): Row[] => [base, { ...base, id: 2, ...field }]
    for (const [name, field] of [
      ['kind', { kind: 'review_started' }],
      ['repository', { repo: 'acme/web' }],
      ['number', { number: 8 }],
    ] as [string, Row][]) {
      assert.deepEqual(
        screens.collapseRows(apartBy(field)).map((g) => g.count),
        [1, 1],
        `a different ${name} does not join`,
      )
    }
    assert.deepEqual(
      screens.collapseRows(apartBy({})).map((g) => g.count),
      [2],
      'the control: rows equal in every field do join',
    )
    // separated by another row, the same sentence does not join
    const between = [base, { ...base, id: 2, kind: 'review_started' }, { ...base, id: 3 }]
    assert.deepEqual(
      screens.collapseRows(between).map((g) => g.count),
      [1, 1, 1],
    )
    const apart = [
      check(1, 'found: 1 skipped'),
      check(2, 'found: 2 skipped'),
      check(3, 'found: 1 skipped'),
    ]
    assert.deepEqual(
      screens.collapseRows(apart).map((g) => g.count),
      [1, 1, 1],
    )
  })

  it('shows a dropped review as the reason on the pull request’s row, linking to its page', () => {
    const view = screens.activityView(doc(), NOW, screens.newActivityUi())
    const rows = byClass(view, 'act-row').map(textOf)
    const dropped = rows.find((r) => r.includes('the pull request is closed or merged'))
    // the tag says Dropped once; the text after it is the reason alone
    assert.match(dropped ?? '', /Droppedacme\/api#107 the pull request is closed or merged$/)
    assert.equal((dropped ?? '').match(/Dropped/g)?.length, 1)
    const row = byClass(view, 'act-row').find((n) => textOf(n).includes('closed or merged'))
    assert.match(String(row?.attrs['class']), /hold/, 'the amber bar of an attention row')
    const tag = byClass(view, 'lbl').find((n) => textOf(n) === 'Dropped')
    assert.ok(tag, 'the tag says Dropped, not Review')
    const link = flat(view).find((n) => n.tag === 'a' && textOf(n).includes('acme/api#107'))
    assert.equal(link?.attrs['href'], '#/pull/acme/api/107')
  })
})

describe('Usage', () => {
  it("says what the figures are, in the page's words", () => {
    assert.ok(
      said(screens.usageView(usageDoc(), NOW)).includes(
        'What reviews used of your Claude plan, at API prices. It is not a bill.',
      ),
    )
  })

  it('has a strip of today, 7 days and 30 days with reviews, attempts, output tokens and cost', () => {
    const strip = byClass(screens.usageView(usageDoc(), NOW), 'strip-cell')
    const cells = strip.map(textOf)
    const titles = strip.map((c) => String(c.attrs['title']))
    // the three periods, then one review on average
    assert.equal(cells.length, 4)
    assert.match(cells[0] ?? '', /Today\$1\.502 reviews · 1\.2K tokens/)
    assert.match(titles[0] ?? '', /3 tries in all\./)
    assert.match(cells[1] ?? '', /Last 7 days\$12\.005 reviews · /)
    assert.match(titles[1] ?? '', /10 tries in all\./)
    // a partial figure carries a plus, and its cell says why
    assert.match(cells[2] ?? '', /Last 30 days\$99\.50\+9 reviews · 1\.2K\+ tokens/)
    assert.match(titles[2] ?? '', /40 tries in all\. At least this much: Claude did not report/)
    assert.match(cells[3] ?? '', /One review\$11\.06\+on average · /)
    assert.match(titles[3] ?? '', /At least this much/)
  })

  it('with a review in progress, Today says what it counts and shows "none yet" once, and the cap counts the review that started', () => {
    const doc = usageDoc({
      totals: {
        today: totals({ attempts: 0, costUsd: null, outputTokens: null }),
        last7Days: totals(),
        last30Days: totals(),
      },
      reviews: { today: 0, last7Days: 0, last30Days: 0 },
      attempts: [],
    })
    const view = screens.usageView(
      doc,
      NOW,
      inboxFor({
        home: { kpis: { today: { reviews: 1, costUsd: null, partial: false, dailyCap: 40 } } },
      }),
    )
    const today = textOf(byClass(view, 'strip-cell')[0] as Node)
    assert.match(today, /Todaynone yet0 reviews/)
    assert.equal(today.split('none yet').length - 1, 1)
    assert.equal(said(view).includes('attempts started'), false)
    assert.ok(said(view).includes('1 of 40'))
  })

  it('gives no cost so far beside the chart when nothing is recorded today', () => {
    const day = { day: '2026-12-07', costUsd: 0, reviews: 0, attempts: 0, partial: false }
    const view = screens.usageView(usageDoc({ daily: [day] }), NOW)
    assert.equal(said(view).includes('Today so far'), false)
  })

  it('has no column for the attempt: the result says it when it was not the first', () => {
    const doc = usageDoc() as { attempts: Record<string, unknown>[] }
    const [first] = doc.attempts
    const view = screens.usageView(
      usageDoc({
        attempts: [
          { ...first, attempt: 1, outcome: 'done' },
          { ...first, attempt: 2, outcome: 'done' },
        ],
      }),
      NOW,
    )
    const words = said(view)
    assert.equal(words.split(', try 2').length - 1, 1)
    assert.equal(words.includes(', try 1'), false)
    const heads = flat(view)
      .filter((n) => n.tag === 'th')
      .map(textOf)
    assert.ok(heads.includes('Result'))
    assert.equal(heads.includes('Attempt'), false)
  })

  it('says "not reported" for a cost nobody reported, never zero', () => {
    const doc = usageDoc({
      totals: {
        today: totals({ costUsd: null, outputTokens: null }),
        last7Days: totals(),
        last30Days: totals(),
      },
    })
    const first = byClass(screens.usageView(doc, NOW), 'strip-cell').map(textOf)[0] ?? ''
    assert.match(first, /not reported/)
    assert.doesNotMatch(first, /\$0\.00/)
  })

  it('draws one bar per day against the top of the scale, with a spoken label for each', () => {
    const nodes = screens.usageView(usageDoc(), NOW)
    const days = byClass(nodes, 'day')
    assert.equal(days.length, 4)
    const heights = byClass(nodes, 'bar').map(
      (b) => String(b.attrs['class']).match(/pct-(\d+)/)?.[1],
    )
    assert.deepEqual(heights, ['4', '17', '0', '8'])
    const spoken = days.map((d) => textOf(d))
    assert.equal(spoken[1], 'Mon, Nov 9: $2.00 at API prices, 1 review, 2 tries')
    assert.equal(spoken[2], 'Tue, Nov 10: no review ran')
    assert.equal(spoken[3], 'Mon, Dec 7, today so far: $1.00 at API prices, 1 review, 2 tries')
    assert.ok(
      days.every((d) => typeof d.attrs['title'] === 'string' && d.attrs['title'] === textOf(d)),
    )
  })

  it('marks a partial day, and says today is not over', () => {
    const doc = usageDoc()
    const nodes = screens.usageView(doc, NOW)
    const partial = byClass(nodes, 'bar').filter((b) =>
      String(b.attrs['class']).includes('partial'),
    )
    assert.equal(partial.length, 1)
    assert.equal(
      screens.dayWords(day(29, { day: '2026-12-07', partial: true }), '2026-12-07'),
      'Mon, Dec 7, today so far: $1.00 at API prices, 1 review, 2 tries',
    )
    assert.equal(
      screens.dayWords(day(0, { costUsd: null }), '2026-12-07').includes('cost not reported'),
      true,
    )
    assert.ok(screens.dayWords(day(0, { partial: true }), '2026-12-07').includes(': at least $'))
    // only today is partial here, and its bar has a colour of its own: no bar is paler, so nothing explains one
    const paler = 'A paler bar is a day whose whole cost is not known.'
    assert.ok(!said(nodes).includes(paler))
    const before = usageDoc({ daily: [day(0, { partial: true }), day(29, { day: '2026-12-07' })] })
    assert.ok(said(screens.usageView(before, NOW)).includes(paler))
  })

  it('keeps a bar inside the chart and draws nothing for no share', () => {
    assert.equal(screens.barClass(1), 'pct-20')
    assert.equal(screens.barClass(0), 'pct-0')
    assert.equal(screens.barClass(2), 'pct-20')
    assert.equal(screens.barClass(-1), 'pct-0')
  })

  it('never draws a share above zero as an empty bar: 2 percent and 1 of 100 get the smallest step', () => {
    assert.equal(screens.barClass(0.02), 'pct-1')
    assert.equal(screens.barClass(1 / 100), 'pct-1')
    assert.equal(screens.barClass(0.0001), 'pct-1')
    assert.equal(screens.barClass(0.5), 'pct-10')
  })

  it('draws a pass at 2 percent of the tokens with a filled bar, and one review in a hundred', () => {
    const nodes = screens.usageView(
      usageDoc({
        passes: [
          { pass: 'trace', outputTokens: 98 },
          { pass: 'security', outputTokens: 2 },
        ],
      }),
      Date.parse('2026-12-07T21:00:00Z'),
      null,
    )
    const fills = byClass(nodes, 'fill').map((n) => String(n.attrs['class']))
    assert.ok(
      fills.some((c) => c.includes('pct-1')),
      fills.join(' '),
    )
  })

  it('says no review ran when no day has an attempt', () => {
    const doc = usageDoc({ daily: [day(0, { attempts: 0, reviews: 0, costUsd: 0 })] })
    const text = said(screens.usageView(doc, NOW))
    assert.equal(byClass(screens.usageView(doc, NOW), 'bar').length, 0)
    assert.ok(text.includes('No review has run in this period.'))
  })

  it('shows where the tokens go by pass, as shares of the output tokens', () => {
    const nodes = screens.usageView(usageDoc(), NOW)
    const rows = byClass(nodes, 'passbar').map(textOf)
    assert.equal(rows.length, 2)
    assert.match(rows[0] ?? '', /^Security75% of the output tokens \(750\)$/)
    assert.match(rows[1] ?? '', /^Trace25% of the output tokens \(250\)$/)
    const fills = byClass(nodes, 'fill').map(
      (f) => String(f.attrs['class']).match(/pct-(\d+)/)?.[1],
    )
    assert.deepEqual(fills.slice(0, 2), ['15', '5'])
  })

  it('says so when no pass reported tokens, and writes a share under 1 percent as <1%', () => {
    assert.ok(
      said(screens.usageView(usageDoc({ passes: [] }), NOW)).includes(
        'No pass has reported output tokens in this period.',
      ),
    )
    const tiny = usageDoc({
      passes: [
        { pass: 'big', outputTokens: 100000 },
        { pass: 'small', outputTokens: 1 },
      ],
    })
    assert.ok(said(screens.usageView(tiny, NOW)).includes('<1%'))
  })

  it('shows the limits in force: the daily cap and its use, the spend limit, and the usage-limit state', () => {
    const text = byClass(screens.usageView(usageDoc(), NOW, inboxFor()), 'limit').map(textOf)
    assert.match(text[0] ?? '', /Reviews per day3 of 10/)
    assert.match(text[1] ?? '', /Spend limit per review\$4\.00/)
    assert.match(text[2] ?? '', /Claude usage limitClear/)
    const held = inboxFor({ health: { usageLimit: { until: '2026-12-07T15:00:00.000Z' } } })
    assert.match(
      byClass(screens.usageView(usageDoc(), NOW, held), 'limit').map(textOf)[2] ?? '',
      /Claude usage limituntil Dec \d, \d{1,2}:\d\d.[AP]M .* or sooner/,
    )
  })

  it('words the limits in plain sentences, never in config keys, and says what is left of the daily cap', () => {
    const text = said(screens.usageView(usageDoc(), NOW, inboxFor()))
    assert.equal(/max_reviews_per_day|review_budget_usd/.test(text), false)
    assert.match(text, /7 reviews are left today/)
    const fresh = inboxFor({
      home: { kpis: { today: { reviews: 0, costUsd: 0, partial: false, dailyCap: 40 } } },
    })
    assert.match(
      said(screens.usageView(usageDoc(), NOW, fresh)),
      /None started yet today; 40 reviews are left/,
    )
  })

  it('puts a scale of dollars at the left of the cost chart, from zero in three round steps', () => {
    const axis = byClass(screens.usageView(usageDoc(), NOW), 'y-axis')
    assert.equal(axis.length, 1)
    assert.match(textOf(axis[0] as Node), /^\$[\d.,]+\$[\d.,]+\$[\d.,]+\$0(\.00)?$/)
    assert.deepEqual([75.59, 30, 0].map(screens.scaleTop), [90, 30, 0])
  })

  it('says no limit, and does not guess, when there is none or the lists could not be read', () => {
    const none = inboxFor({
      home: { kpis: { today: { reviews: 3, costUsd: 1, partial: false, dailyCap: null } } },
    })
    const rows = byClass(
      screens.usageView(usageDoc({ reviewBudgetUsd: null }), NOW, none),
      'limit',
    ).map(textOf)
    assert.match(rows[0] ?? '', /Reviews per dayNo limit/)
    assert.match(rows[1] ?? '', /Spend limit per reviewNone/)
    const blind = byClass(screens.usageView(usageDoc(), NOW, null), 'limit').map(textOf)
    assert.match(blind[0] ?? '', /not reported/)
    assert.match(blind[2] ?? '', /not reported/)
  })

  it('lists the attempts, and says older ones are not shown only when cut', () => {
    const text = said(screens.usageView(usageDoc(), NOW))
    assert.ok(text.includes('Completed'))
    assert.ok(!text.includes('These are the newest'))
    assert.ok(
      said(screens.usageView(usageDoc({ truncated: true }), NOW)).includes(
        'These are the newest 1. The figures above count all of them.',
      ),
    )
  })
})

// ---------------------------------------------------------------------------------------------

const settingsDoc = (over: Row = {}) => ({
  account: 'octo-owner',
  watch: {
    allow: 'list',
    safetyNetMinutes: 10,
    repos: [{ pattern: 'acme/api', teams: null, approve: true, publish: 'draft' }],
    skipLabels: ['dependencies'],
    skipAuthors: [],
  },
  schedule: {
    timeZone: 'America/Los_Angeles',
    dailyCap: 400,
    quietHours: null,
    waitForInteractive: false,
    whenInteractiveUnknown: 'run',
    reviewBudgetUsd: 4,
    reviewModel: null,
  },
  notify: { macos: true, webhook: false },
  clonesMaxGib: 20,
  windowPort: 47615,
  other: ['limits.pulls_per_pass = 5'],
  changed: ['schedule.max_reviews_per_day', 'skip.labels'],
  ...over,
})

describe('Settings columns', () => {
  it('split the groups into two columns of about the same length, in file order within each, leaving none out', () => {
    const nodes = screens.settingsView(settingsDoc())
    const cols = byClass(nodes, 'set-col')
    assert.equal(cols.length, 2)
    const rowsIn = (col: Node | undefined): number => byClass(col ? [col] : [], 'set-row').length
    assert.ok(Math.abs(rowsIn(cols[0]) - rowsIn(cols[1])) <= 3)
    const names = cols.map((c) =>
      flat([c])
        .filter((n) => n.tag === 'h2')
        .map(textOf),
    )
    assert.equal(names.flat().length, 7)
    const order = [
      'When it reviews',
      'What it watches',
      'Repositories',
      'Notifications',
      'Account',
      'Other',
      'Also set in the file',
    ]
    for (const col of names) {
      const at = col.map((n) => order.indexOf(n))
      assert.deepEqual(
        at,
        [...at].sort((a, b) => a - b),
      )
    }
  })
})

describe('Settings', () => {
  it('says the two sentences, and has no control', () => {
    const nodes = screens.settingsView(settingsDoc())
    const text = said(nodes)
    assert.ok(text.includes('Change settings in the terminal.'))
    assert.ok(text.includes('This window only shows them; it never changes a setting.'))
    assert.equal(
      flat(nodes).filter((n) => ['button', 'input', 'select', 'textarea', 'form'].includes(n.tag))
        .length,
      0,
    )
  })

  it('groups the settings as config.toml does, each with its key', () => {
    const nodes = screens.settingsView(settingsDoc())
    const sections = flat(nodes)
      .filter((n) => n.tag === 'h2')
      .map(textOf)
    assert.deepEqual(
      [...sections].sort(),
      [
        'Account',
        'What it watches',
        'When it reviews',
        'Notifications',
        'Other',
        'Repositories',
        'Also set in the file',
      ].sort(),
    )
    const keys = byClass(nodes, 'set-key').map(textOf)
    for (const key of [
      'watch.allow',
      'schedule.time_zone',
      'schedule.max_reviews_per_day',
      'notify.webhook',
      'clones.max_gib',
      'window.port',
    ])
      assert.ok(keys.includes(key), key)
  })

  it('does not repeat in "Also set in the file" a key the screen already lists', () => {
    const nodes = screens.settingsView(
      settingsDoc({ other: ['clones.max_gib = 20', 'limits.pulls_per_pass = 5'] }),
    )
    const text = said(nodes)
    assert.ok(text.includes('limits.pulls_per_pass'))
    assert.equal(byClass(nodes, 'set-name').map(textOf).includes('clones.max_gib'), false)
    const only = said(screens.settingsView(settingsDoc({ other: ['window.port = 1'] })))
    assert.equal(only.includes('Also set in the file'), false)
  })

  it('lists no key twice, even when the file repeats every one of them', () => {
    const keys = byClass(screens.settingsView(settingsDoc({ other: [] })), 'set-key').map(textOf)
    const nodes = screens.settingsView(settingsDoc({ other: keys.map((key) => `${key} = 1`) }))
    const listed = [
      ...byClass(nodes, 'set-key').map(textOf),
      ...byClass(nodes, 'set-name').map(textOf),
    ].filter((word) => keys.includes(word))
    assert.ok(keys.includes('github.account'))
    assert.deepEqual(listed, keys)
  })

  it('says for each setting whether it is the default, and what it means', () => {
    const rows = byClass(screens.settingsView(settingsDoc()), 'set-row').map(textOf)
    const cap = rows.find((r) => r.includes('Reviews per day')) ?? ''
    assert.match(cap, /400/)
    assert.match(cap, /Changed/)
    assert.match(cap, /The most reviews started in one day/)
    const zone = rows.find((r) => r.includes('Time zone')) ?? ''
    assert.match(zone, /Default/)
  })

  it('leaves the status out when the document does not say which keys changed', () => {
    const rows = byClass(screens.settingsView(settingsDoc({ changed: undefined })), 'set-status')
    assert.equal(rows.length, 0)
  })

  it('shows the repositories listed and the other keys set in the file', () => {
    const text = said(screens.settingsView(settingsDoc()))
    const listed = flat(screens.settingsView(settingsDoc()))
      .filter((n) => n.tag === 'tr')
      .map((row) => row.children.map((cell) => textOf(cell as Node)))
      .find((cells) => cells[0] === 'acme/api')
    assert.deepEqual(listed?.slice(1, 3), ['draft', 'On'])
    assert.ok(text.includes('limits.pulls_per_pass') && text.includes('5'))
    assert.ok(
      !said(screens.settingsView(settingsDoc({ other: [] }))).includes('Also set in the file'),
    )
  })

  it('never shows a secret: a webhook is Set or Not set, whatever the document holds', () => {
    const SECRET = 'https://hooks.example.com/services/SECRET-PATH-123'
    const set = settingsDoc({ notify: { macos: true, webhook: SECRET }, account: 'octo-owner' })
    const text = said(screens.settingsView(set))
    assert.ok(text.includes('Set'))
    assert.equal(text.includes('SECRET-PATH'), false)
    assert.equal(text.includes('hooks.example.com'), false)
    assert.ok(said(screens.settingsView(settingsDoc())).includes('Not set'))
  })
})

// ---------------------------------------------------------------------------------------------

const item = (id: number, repo: string, over: Row = {}): Row => ({
  id,
  kind: 'draft_ready',
  repo,
  number: 300 + id,
  title: `Title ${id}`,
  why: null,
  counts: { blocker: 1 },
  at: ago(id * MIN),
  ageMs: id * MIN,
  url: `https://github.com/${repo}/pull/${300 + id}`,
  review: null,
  ...over,
})
const palInbox = () => ({
  needsYou: [
    item(1, 'acme/api', { title: 'Synthetic title one' }),
    item(2, 'acme/web'),
    item(3, 'acme/api', { title: 'Synthetic title three' }),
  ],
  recent: [
    item(4, 'acme/api', { kind: 'approved', title: 'Synthetic title four' }),
    item(1, 'acme/api', { title: 'Synthetic title one' }),
  ],
})
const ctx = (over: Row = {}) => ({
  inbox: palInbox(),
  tabs: [{ repo: 'acme/infra', number: 9 }],
  route: { name: 'home' },
  pull: null,
  selected: null,
  ...over,
})
const titles = (r: Results) => r.sections.map((s) => s.title)
const labels = (r: Results, title: string) =>
  r.sections.find((s) => s.title === title)?.items.map((i) => i.id) ?? []

describe('the palette matcher', () => {
  it('needs every word of the query, in any order, as plain letters', () => {
    assert.notEqual(screens.matchScore('api 301', 'acme/api#301 Synthetic'), null)
    assert.notEqual(screens.matchScore('301 api', 'acme/api#301 Synthetic'), null)
    assert.equal(screens.matchScore('api 999', 'acme/api#301 Synthetic'), null)
    assert.equal(screens.matchScore('rlmt', 'acme/api#301 Synthetic'), null)
  })

  it('ignores case and scores a match at a word start above one in the middle', () => {
    const start = screens.matchScore('SYNTH', 'acme/api#301 Synthetic') ?? 0
    const middle = screens.matchScore('etic', 'acme/api#301 Synthetic') ?? 0
    assert.ok(start > middle && middle > 0)
    assert.equal(screens.matchScore('   ', 'anything'), 0)
  })
})

describe('the palette results', () => {
  it('lists what waits on you, what finished, then the open tabs, each pull request once', () => {
    const pulls = screens.palettePulls(palInbox(), [
      { repo: 'acme/infra', number: 9 },
      { repo: 'acme/api', number: 301 },
    ])
    assert.deepEqual(
      pulls.map((p) => `${p['repo']}#${p['number']}`),
      ['acme/api#301', 'acme/web#302', 'acme/api#303', 'acme/api#304', 'acme/infra#9'],
    )
    assert.deepEqual(
      pulls.map((p) => p['waiting']),
      [true, true, true, false, false],
    )
  })

  it('puts the open tabs first, in the strip order, when the "more" button opened the palette', () => {
    const pulls = screens.palettePulls(
      palInbox(),
      [
        { repo: 'acme/infra', number: 9 },
        { repo: 'acme/api', number: 304 },
      ],
      true,
    )
    assert.deepEqual(
      pulls.slice(0, 2).map((p) => `${p['repo']}#${p['number']}`),
      ['acme/infra#9', 'acme/api#304'],
    )
    assert.equal(pulls.length, 5)
  })

  it('leaves out a notice that is about PRowlet itself and a repository the page cannot link', () => {
    const inbox = {
      needsYou: [
        item(1, 'acme/api'),
        { ...item(2, 'acme/api'), repo: null, number: null },
        item(3, 'not a repo'),
      ],
      recent: [],
    }
    assert.equal(screens.palettePulls(inbox, []).length, 1)
  })

  it('shows pull requests, then the views, with nothing typed', () => {
    const r = screens.paletteResults(ctx(), '')
    assert.deepEqual(titles(r), ['Pull requests', 'Go to'])
    assert.equal(labels(r, 'Go to').length, 15)
    assert.ok(labels(r, 'Go to').includes('view:#/memory'))
    assert.ok(labels(r, 'Go to').includes('view:#/backlog'))
    assert.deepEqual(labels(r, 'Pull requests').slice(0, 2), [
      'pull:acme/api#301',
      'pull:acme/web#302',
    ])
  })

  it('matches on repository, number and title, best match first', () => {
    assert.deepEqual(labels(screens.paletteResults(ctx(), 'three'), 'Pull requests'), [
      'pull:acme/api#303',
    ])
    assert.deepEqual(labels(screens.paletteResults(ctx(), 'web 302'), 'Pull requests'), [
      'pull:acme/web#302',
    ])
    assert.deepEqual(labels(screens.paletteResults(ctx(), '#304'), 'Pull requests'), [
      'pull:acme/api#304',
    ])
    assert.equal(screens.paletteResults(ctx(), 'zzzz').items.length, 0)
  })

  it('matches the views by their words', () => {
    const r = screens.paletteResults(ctx(), 'usag')
    assert.deepEqual(labels(r, 'Go to'), ['view:#/usage'])
    assert.deepEqual(labels(screens.paletteResults(ctx(), 'activity'), 'Go to'), [
      'view:#/activity',
    ])
  })

  it('offers the actions on the pull request on screen, and Post the draft only while a draft waits', () => {
    const on = { name: 'pull', repo: 'acme/api', number: 301 }
    const without = screens.paletteResults(
      ctx({ route: on, pull: { draft: null, notifications: [{ waiting: true }] } }),
      '',
    )
    assert.deepEqual(labels(without, 'For acme/api#301'), [
      'action:open',
      'action:review-again',
      'action:dismiss',
    ])
    const withDraft = screens.paletteResults(
      ctx({
        route: on,
        pull: { draft: { headSha: 'a'.repeat(40) }, notifications: [{ waiting: true }] },
      }),
      '',
    )
    assert.deepEqual(labels(withDraft, 'For acme/api#301'), [
      'action:open',
      'action:review-again',
      'action:dismiss',
      'action:post-draft',
    ])
  })

  it('offers Dismiss only for a pull request that waits on you', () => {
    const on = { name: 'pull', repo: 'acme/api', number: 304 }
    const r = screens.paletteResults(
      ctx({ route: on, pull: { draft: null, notifications: [{ waiting: false }] } }),
      '',
    )
    assert.deepEqual(labels(r, 'For acme/api#304'), ['action:open', 'action:review-again'])
  })

  it('takes the selected row of a group page as the target, else the first match of what is typed', () => {
    const selected = screens.paletteResults(
      ctx({ selected: { repo: 'acme/web', number: 302 } }),
      '',
    )
    assert.deepEqual(titles(selected), ['Pull requests', 'For acme/web#302', 'Go to'])
    const typed = screens.paletteResults(ctx(), 'three')
    assert.deepEqual(titles(typed), ['Pull requests', 'For acme/api#303'])
    assert.deepEqual(labels(screens.paletteResults(ctx(), ''), 'Actions'), [])
  })

  it('offers Dismiss for a selected row only when the pull request waits on you', () => {
    const waiting = screens.paletteResults(ctx({ selected: { repo: 'acme/api', number: 301 } }), '')
    assert.ok(labels(waiting, 'For acme/api#301').includes('action:dismiss'))
    const done = screens.paletteResults(ctx({ selected: { repo: 'acme/api', number: 304 } }), '')
    assert.equal(labels(done, 'For acme/api#304').includes('action:dismiss'), false)
    const said = screens.paletteResults(
      ctx({ selected: { repo: 'acme/api', number: 304, waiting: true } }),
      '',
    )
    assert.ok(labels(said, 'For acme/api#304').includes('action:dismiss'))
  })

  it('keeps the target the pull request on screen, else the selected row, even when the query matches another', () => {
    const on = { name: 'pull', repo: 'acme/api', number: 301 }
    const onScreen = screens.paletteResults(
      ctx({ route: on, pull: { draft: null, notifications: [{ waiting: true }] } }),
      'three',
    )
    assert.deepEqual(labels(onScreen, 'Pull requests'), ['pull:acme/api#303'])
    // the typed words match no action, so no action is offered, and never one for the other pull request
    assert.deepEqual(
      titles(onScreen).filter((t) => t.startsWith('For ')),
      [],
    )
    const onScreenAction = screens.paletteResults(
      ctx({ route: on, pull: { draft: null, notifications: [{ waiting: true }] } }),
      'open',
    )
    assert.deepEqual(titles(onScreenAction), ['Pull requests', 'For acme/api#301'].slice(1))
    const selected = screens.paletteResults(
      ctx({ selected: { repo: 'acme/web', number: 302 } }),
      'three',
    )
    assert.deepEqual(labels(selected, 'Pull requests'), ['pull:acme/api#303'])
    assert.deepEqual(
      titles(selected).filter((t) => t.startsWith('For ')),
      [],
    )
    const selectedAction = screens.paletteResults(
      ctx({ selected: { repo: 'acme/web', number: 302 } }),
      'review',
    )
    assert.deepEqual(titles(selectedAction), ['For acme/web#302'])
    // nothing on screen or selected: the first match is the target, and every action is listed for it
    const nothing = screens.paletteResults(ctx(), 'three')
    assert.deepEqual(
      titles(nothing).filter((t) => t.startsWith('For ')),
      ['For acme/api#303'],
    )
  })

  it("filters the actions by what is typed while the target is the screen's own", () => {
    const on = { name: 'pull', repo: 'acme/api', number: 301 }
    const r = screens.paletteResults(
      ctx({ route: on, pull: { draft: null, notifications: [{ waiting: true }] } }),
      'review',
    )
    assert.deepEqual(labels(r, 'For acme/api#301'), ['action:review-again'])
  })
})

describe('what choosing an item does', () => {
  const on = { name: 'pull', repo: 'acme/api', number: 301 }
  const all = () =>
    screens.paletteResults(
      ctx({
        route: on,
        pull: { draft: { headSha: 'a'.repeat(40) }, notifications: [{ waiting: true }] },
      }),
      '',
    )
  const pick = (r: Results, id: string): Item => r.items.find((i) => i.id === id) as Item

  it("turns a pull request and a view into a change of address, and Open in GitHub into the pull request's address", () => {
    const r = all()
    assert.deepEqual(screens.runItem(pick(r, 'pull:acme/web#302')), {
      kind: 'go',
      hash: '#/pull/acme/web/302',
    })
    assert.deepEqual(screens.runItem(pick(r, 'view:#/activity')), {
      kind: 'go',
      hash: '#/activity',
    })
    assert.deepEqual(screens.runItem(pick(r, 'action:open')), {
      kind: 'open',
      url: 'https://github.com/acme/api/pull/301',
    })
  })

  it('turns every action that changes something into a request for its confirmation, never into the action itself', () => {
    const r = all()
    const expected = {
      'action:review-again': 'review-again',
      'action:dismiss': 'dismiss',
      'action:post-draft': 'post-draft',
    }
    for (const [id, kind] of Object.entries(expected)) {
      assert.deepEqual(
        screens.runItem(pick(r, id)),
        { kind: 'confirm', action: { kind, repo: 'acme/api', number: 301 } },
        id,
      )
    }
  })

  it("has no way to run an action but through the page's confirmation", () => {
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    const handler = app.slice(
      app.indexOf("palette.addEventListener('close'"),
      app.indexOf("paletteInput.addEventListener('input'"),
    )
    assert.ok(handler.length > 100)
    assert.match(
      handler,
      /else if \(gate\.busy\(\)\) showNotice\(ANOTHER_RUNNING\)\s+else ask\(run\.action, key\)/,
    )
    assert.match(app, /const ANOTHER_RUNNING = 'Another action is still running\.'/)
    assert.equal(/\bperform\(|\bpost\(|actionRequest\(/.test(handler), false)
    const source = readFileSync(join(FOLDER, 'screens.js'), 'utf8')
    assert.equal(/\bfetch\(|XMLHttpRequest|\bperform\(/.test(source), false)
  })
})

describe('the palette keys and list', () => {
  it('moves with the arrows, wrapping at both ends, and jumps with Home and End', () => {
    assert.equal(screens.movePalette(0, 'ArrowDown', 3), 1)
    assert.equal(screens.movePalette(2, 'ArrowDown', 3), 0)
    assert.equal(screens.movePalette(0, 'ArrowUp', 3), 2)
    assert.equal(screens.movePalette(1, 'Home', 3), 0)
    assert.equal(screens.movePalette(0, 'End', 3), 2)
    assert.equal(screens.movePalette(0, 'a', 3), null)
    assert.equal(screens.movePalette(0, 'ArrowDown', 0), null)
  })

  it('draws the sections as groups of options with the selected one marked', () => {
    const r = screens.paletteResults(ctx(), '')
    const nodes = screens.paletteView(r, 1)
    const options = byClass(nodes, 'palette-item')
    assert.equal(options.length, r.items.length)
    assert.deepEqual(
      options.map((o) => o.attrs['aria-selected']),
      options.map((_, i) => (i === 1 ? 'true' : 'false')),
    )
    assert.deepEqual(
      options.map((o) => o.attrs['id']),
      options.map((_, i) => `palette-opt-${i}`),
    )
    assert.ok(
      options.every(
        (o) => o.attrs['role'] === 'option' && typeof o.attrs['data-palette'] === 'string',
      ),
    )
    assert.ok(textOf(options[0] ?? null).includes('acme/api#301'))
    assert.ok(textOf(options[0] ?? null).includes('Synthetic title one'))
  })

  it('says so when nothing matches', () => {
    const nodes = screens.paletteView(screens.paletteResults(ctx(), 'zzzz'), 0)
    assert.equal(said(nodes), 'Nothing matches.')
  })

  it('puts a hostile title in as text, never as markup', () => {
    const inbox = {
      needsYou: [item(1, 'acme/api', { title: '<img src=x onerror=alert(1)>' })],
      recent: [],
    }
    const nodes = screens.paletteView(screens.paletteResults(ctx({ inbox }), ''), 0)
    assert.equal(
      flat(nodes).some((n) => n.tag === 'img'),
      false,
    )
    assert.ok(said(nodes).includes('<img src=x'))
  })
})

describe('Settings: reviews at once', () => {
  it('has a row with the number beside the other schedule settings, 1 when the service sends none', () => {
    for (const [sent, shown] of [
      [undefined, '1'],
      [3, '3'],
    ] as const) {
      const doc = settingsDoc()
      const schedule = sent === undefined ? doc.schedule : { ...doc.schedule, reviewsAtOnce: sent }
      const rows = byClass(screens.settingsView({ ...doc, schedule }), 'set-row')
      const row = rows.find((r) => textOf(r).includes('schedule.reviews_at_once'))
      assert.ok(row, 'no row')
      assert.ok(textOf(row).includes('Reviews at once'))
      assert.ok(textOf(row).includes(shown))
      assert.ok(textOf(row).includes('The most reviews that run at the same time.'))
    }
  })
})
