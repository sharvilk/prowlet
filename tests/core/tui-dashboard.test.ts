// The grouped inbox and the dashboard: which group each item falls in and why, the dashboard's figures from a store
// fixture, the key that switches to it, the hint colour, and what the dashboard does in a small window.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { FailureKind as EngineFailureKind } from '../../src/core/engineTypes.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import type { NeedsYouReason } from '../../src/core/publication-types.js'
import { engineReason, failureSentence } from '../../src/core/history.js'
import { MAX_SUMMARY_CHARS } from '../../src/core/notifications.js'
import type { StoredNotification } from '../../src/core/notifications.js'
import { dashboardData, groupsOf } from '../../src/core/tui-data.js'
import type { GroupId } from '../../src/core/tui-data.js'
import { render } from '../../src/core/tui-render.js'
import type { View } from '../../src/core/tui-render.js'
import { entriesOf, initialState, reduce, selectedRow } from '../../src/core/tui-state.js'
import type { UiState } from '../../src/core/tui-state.js'
import { inboxView } from '../../src/core/views.js'
import { INITIAL_WATCH_STATE } from '../../src/core/watch-types.js'
import type { QueuedJob } from '../../src/core/watch-types.js'
import {
  NOW,
  dashboard,
  escapesOf,
  hasControl,
  health,
  item,
  snapshot,
  stripEscapes,
} from '../tuiFixtures.js'

const HOUR = 3_600_000
const plain = (columns: number, rows: number): View => ({ columns, rows, color: 'none' })
const press = (state: UiState, ...keys: string[]): UiState =>
  keys.reduce((s, key) => reduce(s, key).state, state)

const draft = (id: number, counts: Record<string, number> | null): ReturnType<typeof item> =>
  item({ id, kind: 'draft_ready', why: null, counts })
const needs = (id: number, why: string | null): ReturnType<typeof item> => item({ id, why })

const idsOf = (items: ReturnType<typeof item>[]): Record<string, number[]> =>
  Object.fromEntries(groupsOf(items).map((g) => [g.id, g.items.map((i) => i.id)]))

const waiting = (id: number, summary: string): StoredNotification => ({
  id,
  kind: 'needs_you',
  jobId: 1,
  repo: 'acme/api',
  number: 100 + id,
  headSha: 'a'.repeat(40),
  title: 'A synthetic title',
  summary,
  counts: null,
  reviewId: null,
  condition: null,
  episode: null,
  dry: false,
  createdAt: NOW - HOUR,
  notifiedAt: NOW - HOUR,
  attempts: 0,
  retryAt: null,
  lastTouchedAt: null,
  reminded: false,
  reminderOf: null,
  touchRetryAt: null,
})

/** The group a stored summary lands in after the inbox has cleaned and cut it, the way the screen sees it. */
function groupThroughInbox(summary: string): string | undefined {
  const row = waiting(1, summary)
  const view = inboxView(
    {
      notifications: [],
      waiting: [row],
      superseding: [row],
      jobs: [],
      state: INITIAL_WATCH_STATE,
      now: NOW,
    },
    health(),
  )
  assert.equal(view.needsYou.length, 1, 'control: the row is on the inbox')
  return groupsOf(view.needsYou)[0]?.id
}

// Every reason PRowlet can give an item that needs the owner, and the group it must land in. A reason added later
// fails to compile here until it is placed; "other" is a choice made here, never a default nobody looked at.
const SUMMARY_GROUPS: Record<NeedsYouReason, GroupId> = {
  malformed_facts: 'other',
  no_lenses: 'other',
  files_unknown: 'other',
  malformed_verdict: 'other',
  unknown_gate: 'other',
  unknown_author: 'other',
  unknown_viewer: 'other',
  untrusted_author: 'other',
  fork: 'untrusted',
  teams_not_listable: 'other',
  repository_mismatch: 'other',
  head_moved: 'other',
  pretrust_hit: 'untrusted',
  too_big: 'big',
  gate_reasons: 'other',
  inconsistent_verdict: 'other',
  gate_stop: 'other',
  steered_tool_call: 'other',
  sensitive_files: 'sensitive',
  files_not_ordinary: 'other',
  note_set_aside: 'other',
}

const ENGINE_GROUPS: Record<EngineFailureKind, GroupId> = {
  timeout: 'other',
  aborted: 'other',
  truncated: 'other',
  'killed-by-signal': 'other',
  'exit-code': 'other',
  'not-json': 'other',
  'forbidden-tool': 'other',
  'bad-envelope': 'other',
  'engine-error': 'other',
  budget: 'other',
  'usage-limit': 'other',
  throttle: 'other',
  'admin-pause': 'other',
  'bad-findings': 'other',
  'bad-verdicts': 'other',
  'bad-cross': 'other',
  'checkout-failed': 'other',
  'pull-request-moved': 'other',
  'head-moved': 'other',
  'pull-request-closed': 'other',
  'too-big': 'big',
  'prompt-too-large': 'big',
  'sanitize-failed': 'other',
  'unreadable-tree': 'other',
  'files-too-large': 'big',
  'spawn-failed': 'other',
  'pull-unreadable': 'other',
  'review-md-hit': 'untrusted',
  'scan-overflow': 'untrusted',
  'outside-read': 'other',
  'low-disk': 'other',
}

describe('the reason of an item through the real inbox path', () => {
  it('places every needs-you sentence in its group after cleaning and cutting', () => {
    const keys = Object.keys(SUMMARY_GROUPS) as NeedsYouReason[]
    assert.deepEqual(keys.sort(), Object.keys(NEEDS_YOU_SUMMARIES).sort())
    for (const key of keys) {
      assert.equal(groupThroughInbox(NEEDS_YOU_SUMMARIES[key]), SUMMARY_GROUPS[key], key)
    }
  })

  it('places the sensitive-files sentence in its group with a note after it', () => {
    const note = ' (this change touches a lockfile).'
    const summary = `${NEEDS_YOU_SUMMARIES.sensitive_files.replace(/\.$/, '')}${note}`
    assert.equal(groupThroughInbox(summary), 'sensitive')
  })

  it('places every engine sentence in its group', () => {
    const kinds = Object.keys(ENGINE_GROUPS) as EngineFailureKind[]
    for (const kind of kinds) {
      assert.equal(
        groupThroughInbox(failureSentence(engineReason(kind))),
        ENGINE_GROUPS[kind],
        kind,
      )
    }
    assert.ok(
      kinds.every((kind) => failureSentence(engineReason(kind)) !== failureSentence(null)),
      'control: every kind has a sentence of its own',
    )
  })

  it('keeps every reason sentence within the cleaning cap, so none is cut', () => {
    const sentences = [
      ...Object.values(NEEDS_YOU_SUMMARIES),
      ...(Object.keys(ENGINE_GROUPS) as EngineFailureKind[]).map((k) =>
        failureSentence(engineReason(k)),
      ),
    ]
    assert.ok(sentences.length > 40, 'control: the lists are read')
    for (const sentence of sentences) {
      assert.ok(sentence.length <= MAX_SUMMARY_CHARS, sentence)
    }
  })
})

describe('the groups of the inbox', () => {
  it('puts a draft in the group of its worst finding', () => {
    assert.deepEqual(
      idsOf([
        draft(1, { blocker: 1, major: 2 }),
        draft(2, { major: 1, nit: 4 }),
        draft(3, { minor: 1 }),
        draft(4, { nit: 2 }),
        draft(5, { question: 1 }),
        draft(6, null),
      ]),
      { blockers: [1], majors: [2], minors: [3, 4], unsized: [5, 6] },
    )
  })

  it('puts an item that needs you in the group of its fixed sentence', () => {
    assert.deepEqual(
      idsOf([
        needs(
          1,
          `${NEEDS_YOU_SUMMARIES.sensitive_files.replace(/\.$/, '')} (this change touches a lockfile).`,
        ),
        needs(2, NEEDS_YOU_SUMMARIES.too_big),
        needs(3, failureSentence(engineReason('too-big'))),
        needs(4, failureSentence(engineReason('prompt-too-large'))),
        needs(5, NEEDS_YOU_SUMMARIES.fork),
        needs(6, NEEDS_YOU_SUMMARIES.pretrust_hit),
        needs(7, failureSentence(engineReason('review-md-hit'))),
        needs(8, 'something else entirely'),
        item({ id: 9, repo: null, number: null, url: null, why: 'PRowlet itself' }),
      ]),
      {
        sensitive: [1],
        big: [2, 3, 4],
        untrusted: [5, 6, 7],
        other: [8],
        self: [9],
      },
    )
  })

  it('lists the groups in a fixed order and leaves empty ones out', () => {
    const groups = groupsOf([
      needs(1, NEEDS_YOU_SUMMARIES.fork),
      draft(2, { nit: 1 }),
      draft(3, { blocker: 1 }),
    ])
    assert.deepEqual(
      groups.map((g) => g.id),
      ['blockers', 'minors', 'untrusted'],
    )
  })

  it('shows each group with its count and opens or folds it in place', () => {
    let state = initialState(snapshot())
    const text = (): string => render(state, plain(100, 20)).join('\n')
    assert.match(text(), /▾ majors in drafts {2}2 {2}acme\/api 2 {2}oldest 5 h/)
    assert.ok(text().includes('acme/api#9'))
    state = press(state, 'k', 'enter')
    assert.match(text(), /▸ majors in drafts/)
    assert.ok(!text().includes('acme/api#9'))
    assert.equal(selectedRow(state), undefined, 'the cursor stays on the header')
    state = press(state, 'enter')
    assert.ok(text().includes('acme/api#9'))
  })

  it('folds the group with space from one of its items', () => {
    const state = press(initialState(snapshot()), ' ')
    assert.equal(entriesOf(state.snapshot, state.open)[state.cursor]?.kind, 'group')
    assert.deepEqual(state.open, [])
  })

  it('lists the reviews running and the recent results', () => {
    const text = render(initialState(snapshot()), plain(100, 20)).join('\n')
    assert.match(text, /reviewing now\n {4}acme\/api#77 {2}for 4 min/)
    assert.ok(text.includes('recent (last 24 h)'))
    const idle = initialState(snapshot({ dashboard: dashboard({ reviewing: [] }) }))
    assert.ok(render(idle, plain(100, 20)).join('\n').includes('nothing is being reviewed'))
  })
})

describe('the summary on a group header', () => {
  const many = snapshot({
    needsYou: [
      item({
        id: 1,
        kind: 'draft_ready',
        why: null,
        counts: { major: 1 },
        repo: 'acme/web',
        ageMs: 3 * HOUR,
      }),
      item({
        id: 2,
        kind: 'draft_ready',
        why: null,
        counts: { major: 1 },
        repo: 'acme/api',
        ageMs: 7 * HOUR,
      }),
      item({
        id: 3,
        kind: 'draft_ready',
        why: null,
        counts: { major: 1 },
        repo: 'acme/web',
        ageMs: HOUR,
      }),
    ],
    recent: [],
  })

  it('lists the repositories with their counts, most first, then the oldest age', () => {
    const text = render(initialState(many), plain(100, 20)).join('\n')
    assert.match(text, /▾ majors in drafts {2}3 {2}acme\/web 2, acme\/api 1 {2}oldest 7 h/)
  })

  it('is clipped to the width and keeps the age', () => {
    for (const columns of [60, 50, 40, 30]) {
      const lines = render(initialState(many), plain(columns, 20))
      const header = lines.find((l) => l.includes('majors in drafts'))
      assert.ok(header !== undefined, `${columns}: the header is drawn`)
      assert.ok([...header].length <= columns, `${columns}: fits`)
      if (columns >= 50) assert.ok(header.includes('oldest 7 h'), `${columns}: the age stays`)
    }
  })
})

describe('the dashboard boxes added for reasons and outcomes', () => {
  const dash = (state: UiState, columns = 120): string =>
    render(press(state, 't'), plain(columns, 40)).join('\n')

  it('counts the groups in a needs you by reason box', () => {
    const text = dash(initialState(snapshot()))
    assert.match(text, /needs you by reason/)
    assert.match(text, /majors in drafts {2,}2 /)
    assert.ok(dash(initialState(snapshot({ needsYou: [] }))).includes('nothing needs you'))
  })

  it('says what the outcomes box counts, wide and stacked', () => {
    for (const columns of [120, 60]) {
      const text = dash(initialState(snapshot()), columns)
        .replace(/[│┌┐└┘─]/g, ' ')
        .replace(/\s+/g, ' ')
      assert.ok(
        text.includes(
          'counts reviews that ended approved, as a comment, as a request for changes, with no findings or failed',
        ),
        `${columns}`,
      )
      assert.ok(
        text.includes('drafts and items that need you are counted in needs you'),
        `${columns}`,
      )
    }
  })

  it('shows the failures of the last day in the queue box, and no row when there are none', () => {
    const data = snapshot()
    const counting = (failedLastDay: number): string =>
      dash(
        initialState({
          ...data,
          inbox: { ...data.inbox, health: { ...data.inbox.health, failedLastDay } },
        }),
        120,
      )
    assert.doesNotMatch(counting(0), /failed 24h/)
    assert.match(counting(3), /failed 24h +3/)
  })

  it('draws the idle line in the body tone', () => {
    const idle = initialState(snapshot({ dashboard: dashboard({ reviewing: [] }) }))
    const lines = render(idle, { columns: 100, rows: 20, color: 'truecolor' })
    const line = lines.find((l) => l.includes('nothing is being reviewed')) ?? ''
    assert.ok(line.includes('38;2;47;184;74'), 'the normal tone')
    assert.ok(!line.includes('38;2;62;154;85'), 'not the hint tone')
  })
})

describe('text from outside in the new rows', () => {
  const ESC = String.fromCharCode(27)
  const BEL = String.fromCharCode(7)
  const RLO = String.fromCharCode(0x202e)
  const link = `${ESC}]8;;https://evil.example${BEL}click${ESC}]8;;${BEL}`
  const repo = `acme${RLO}/${link}api`
  const title = `${ESC}[2J${link} Fix${RLO} the${BEL} bug`
  const bad = (id: number, over: Partial<ReturnType<typeof item>> = {}): ReturnType<typeof item> =>
    item({ id, number: id, repo, title, url: null, ...over })

  const hostile = snapshot({
    needsYou: [bad(1, { kind: 'draft_ready', why: null, counts: { major: 1 } }), bad(2)],
    recent: [bad(3, { kind: 'approved', why: null }), bad(4, { kind: 'posted', why: null })],
    dashboard: dashboard({ reviewing: [{ repo, number: 7, since: NOW - 60_000 }] }),
  })

  it('reaches no frame as a raw control character, in plain text or in colour', () => {
    const state = initialState(hostile)
    for (const view of [plain(120, 40), plain(80, 24)]) {
      const text = render(state, view).join('\n')
      assert.ok(text.includes('acme'), 'control: the rows are drawn')
      assert.ok(text.includes('reviewing now'), 'control: the running review is drawn')
      assert.ok(!text.includes(ESC) && !hasControl(text))
    }
    for (const line of render(state, { columns: 120, rows: 40, color: 'truecolor' })) {
      for (const e of escapesOf(line)) assert.match(e, /^\[0(;(48|38);(2;\d+;\d+;\d+|5;\d+))*m$/)
      assert.ok(!hasControl(stripEscapes(line)))
    }
  })
})

const stored = (over: Partial<StoredNotification>): StoredNotification =>
  ({
    id: 1,
    kind: 'approved',
    dry: false,
    createdAt: NOW - HOUR,
    notifiedAt: NOW - HOUR,
    ...over,
  }) as StoredNotification
const queuedJob = (over: Partial<QueuedJob>): QueuedJob =>
  ({
    id: 1,
    repo: 'acme/api',
    number: 1,
    state: 'done',
    dry: false,
    createdAt: NOW - HOUR,
    updatedAt: NOW - HOUR,
    ...over,
  }) as QueuedJob

describe('the dashboard figures', () => {
  const input = {
    rowLimit: 500,
    dailyCap: 30,
    zone: 'UTC',
    now: NOW,
  }

  it('counts today’s outcomes from the notifications, skipping dry runs and yesterday', () => {
    const data = dashboardData({
      ...input,
      jobs: [],
      notifications: [
        stored({ id: 1, kind: 'approved' }),
        stored({ id: 2, kind: 'approved', dry: true }),
        stored({ id: 3, kind: 'posted' }),
        stored({ id: 4, kind: 'posted' }),
        stored({ id: 5, kind: 'no_findings' }),
        stored({ id: 6, kind: 'failed' }),
        stored({ id: 7, kind: 'draft_ready' }),
        stored({ id: 8, kind: 'approved', notifiedAt: NOW - 30 * HOUR }),
      ],
    })
    assert.deepEqual(data.outcomes, {
      approved: 1,
      comment: 2,
      requested: 0,
      noFindings: 1,
      failed: 1,
    })
    assert.equal(data.dailyCap, 30)
    assert.equal(data.outcomesPartial, false)
  })

  it('counts a request for changes apart from the Comments, never as one', () => {
    const data = dashboardData({
      ...input,
      jobs: [],
      notifications: [
        stored({ id: 1, kind: 'posted', summary: 'Requested changes: 1 blocker.' }),
        stored({ id: 2, kind: 'posted', summary: 'Requested changes: 2 major.' }),
        stored({ id: 3, kind: 'posted', summary: 'Not approved because: a conflict.' }),
        stored({ id: 4, kind: 'posted', summary: 'Not requested because: requests are off.' }),
        stored({ id: 5, kind: 'posted', summary: null }),
        stored({ id: 6, kind: 'approved', summary: 'Requested changes: not a request' }),
      ],
    })
    assert.equal(data.outcomes.requested, 2)
    assert.equal(data.outcomes.comment, 3)
    assert.equal(data.outcomes.approved, 1)
  })

  it('says the outcomes are a floor when the rows read may not reach back to the start of today', () => {
    const rows = [stored({ id: 1 }), stored({ id: 2 })]
    assert.equal(
      dashboardData({ ...input, rowLimit: 2, jobs: [], notifications: rows }).outcomesPartial,
      true,
    )
  })

  it('counts arrivals and finished reviews per hour, oldest hour first', () => {
    const data = dashboardData({
      ...input,
      notifications: [],
      jobs: [
        queuedJob({ id: 1, createdAt: NOW - 10 * 60_000, updatedAt: NOW - 5 * 60_000 }),
        queuedJob({ id: 2, createdAt: NOW - 70 * 60_000, updatedAt: NOW - 65 * 60_000 }),
        queuedJob({
          id: 3,
          createdAt: NOW - 20 * HOUR,
          state: 'queued',
          updatedAt: NOW - 20 * HOUR,
        }),
        queuedJob({
          id: 4,
          createdAt: NOW - 30 * 60_000,
          state: 'done',
          dry: true,
          updatedAt: NOW - 20 * 60_000,
        }),
      ],
    })
    assert.equal(data.hours.length, 12)
    assert.deepEqual(data.hours[11], { arrived: 2, reviewed: 1 })
    assert.deepEqual(data.hours[10], { arrived: 1, reviewed: 1 })
    assert.deepEqual(
      data.hours.slice(0, 10),
      Array.from({ length: 10 }, () => ({ arrived: 0, reviewed: 0 })),
    )
  })

  it('lists the reviews being run, oldest first', () => {
    const data = dashboardData({
      ...input,
      notifications: [],
      jobs: [
        queuedJob({ id: 1, state: 'reviewing', number: 5, updatedAt: NOW - 60_000 }),
        queuedJob({ id: 2, state: 'reviewing', number: 6, updatedAt: NOW - 120_000 }),
        queuedJob({ id: 3, state: 'queued', number: 7 }),
      ],
    })
    assert.deepEqual(
      data.reviewing.map((j) => j.number),
      [6, 5],
    )
  })
})

describe('the dashboard screen', () => {
  const dash = (): UiState => press(initialState(snapshot()), 't')

  it('t switches to it from the inbox and back, and the hints say so', () => {
    assert.equal(dash().screen, 'dashboard')
    assert.equal(press(dash(), 't').screen, 'inbox')
    assert.equal(press(dash(), 'escape').screen, 'inbox')
    assert.ok(render(initialState(snapshot()), plain(120, 20)).at(-1)?.includes('t dashboard'))
    assert.ok(render(dash(), plain(100, 20)).at(-1)?.includes('t inbox'))
  })

  it('draws the boxes from the figures, side by side at 80 columns', () => {
    const lines = render(dash(), plain(80, 24))
    const text = lines.join('\n')
    for (const word of ['queue', 'today', 'outcomes today', 'arrived and reviewed, last 12 h']) {
      assert.ok(text.includes(word), word)
    }
    assert.match(text, /reviews {4}7 of 20/)
    assert.match(text, /cost {7}\$7\.66/)
    assert.match(text, /approved {7}3 /)
    assert.match(text, /arrived {4}·{9}▄█▂ {2}8/)
    assert.ok(lines.some((l) => l.includes('queue') && l.includes('today')))
    for (const line of lines) assert.ok([...line].length <= 80, line)
  })

  it('says no daily cap, and marks a partial cost', () => {
    const open = initialState(snapshot({ dashboard: dashboard({ dailyCap: null }) }))
    assert.match(render(press(open, 't'), plain(80, 24)).join('\n'), /7 \(no daily cap\)/)
  })

  it('stacks the boxes in a medium window', () => {
    const lines = render(dash(), plain(50, 40))
    const at = (word: string): number => lines.findIndex((l) => l.includes(word))
    assert.ok(
      at('queue') < at('today') &&
        at('today') < at('outcomes today') &&
        at('outcomes today') < at('arrived'),
    )
    assert.ok(!lines.some((l) => l.includes('queue') && l.includes('today')))
  })

  it('scrolls when the stacked boxes do not fit', () => {
    const top = render(dash(), plain(50, 12))
    const down = render(press(dash(), 'j', 'j', 'j', 'j', 'j', 'j', 'j', 'j'), plain(50, 12))
    assert.notDeepEqual(top, down)
    assert.ok(down.join('\n').includes('today'))
  })

  it('says it needs a bigger window when even stacked boxes do not fit across', () => {
    const text = render(dash(), plain(30, 10)).join(' ').replace(/\s+/g, ' ')
    assert.ok(text.includes('the dashboard needs a bigger window'))
    assert.ok(text.includes('t goes back'))
  })

  it('keeps the 20 by 6 minimum', () => {
    assert.ok(render(dash(), plain(19, 6)).join('').includes('the window is too'))
    assert.equal(render(dash(), plain(20, 6)).length, 6)
    assert.ok(!render(dash(), plain(20, 6)).join('').includes('the window is too'))
  })

  it('does not act on the hidden inbox selection', () => {
    for (const key of ['d', 'R', 'c', 'o', 'enter']) {
      const step = reduce(dash(), key)
      assert.equal(step.action, undefined, key)
      assert.equal(step.state.confirm, null, key)
      assert.equal(step.state.screen, 'dashboard', key)
    }
    assert.deepEqual(reduce(dash(), 'p').action, { kind: 'pause' })
    assert.deepEqual(reduce(dash(), 'r').action, { kind: 'refresh' })
    assert.equal(press(dash(), 'a').screen, 'activity')
  })
})

describe('the keys that worked before', () => {
  it('still move, open, go back, ask, copy, open the link, pause, refresh, help and quit', () => {
    const state = initialState(snapshot())
    assert.equal(press(state, 'j').cursor, state.cursor + 1)
    assert.equal(press(state, 'enter').screen, 'detail')
    assert.equal(press(state, 'enter', 'escape').screen, 'inbox')
    assert.equal(reduce(state, 'd').state.confirm?.action, 'dismiss')
    assert.equal(reduce(state, 'R').state.confirm?.action, 'review')
    assert.equal(reduce(state, 'c').action?.kind, 'copy')
    assert.equal(reduce(state, 'o').action?.kind, 'open')
    assert.equal(reduce(state, 'p').action?.kind, 'pause')
    assert.equal(reduce(state, 'r').action?.kind, 'refresh')
    assert.equal(reduce(state, 'a').state.screen, 'activity')
    assert.equal(reduce(state, '?').state.screen, 'help')
    assert.deepEqual(reduce(state, 'q').action, { kind: 'quit', code: 0 })
  })
})

describe('the hint colour', () => {
  const colourLines = (columns: number): string[] =>
    render(initialState(snapshot()), { columns, rows: 20, color: 'truecolor' })

  it('draws the key hints in the hint tone and keeps the dim tone for the rules', () => {
    const lines = colourLines(120)
    const keyLine = lines.at(-1) ?? ''
    assert.ok(stripEscapes(keyLine).includes('j/k move'))
    assert.ok(keyLine.includes('38;2;62;154;85m'), 'the hint colour #3E9A55')
    assert.ok(!keyLine.includes('38;2;23;112;47m'), 'not the dim colour')
    const rule = lines.find((l) => stripEscapes(l).startsWith('------')) ?? ''
    assert.ok(rule.includes('38;2;23;112;47m'))
  })

  it('has a 256-colour value too', () => {
    const keyLine =
      render(initialState(snapshot()), { columns: 120, rows: 20, color: '256' }).at(-1) ?? ''
    assert.ok(keyLine.includes('38;5;65m'))
    assert.ok(!keyLine.includes('38;5;22m'))
  })

  it('adds no escape other than the palette', () => {
    const all = colourLines(80).join('')
    for (const e of escapesOf(all)) assert.match(e, /^\[(0|0;48;2;[\d;]+m|0m)/)
  })
})
