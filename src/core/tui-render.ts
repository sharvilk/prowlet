// Draws the terminal UI as lines of text: `render(state, view)` returns exactly `view.rows` strings, each at most
// `view.columns` cells wide, ready to be written one under the other. Pure: the state and the size go in, the
// lines come out, with the colours as escape sequences only when `view.color` asks for them. The words are the
// same in colour and in plain text; colour only adds styling.
//
//   render ─► layout (spans of text with a tone) ─► paint (escape sequences, or none)
//
// Everything a stranger wrote (a pull request's title) reaches here already cleaned by the views, and every
// dynamic string is cleaned again on its way in (`safe`), so no control sequence can pass through to the screen.
//
// Palette: phosphor green on near-black, from the owner's terminal look.
//   #0B0E14 background · #5CF25C bright (title, marker, the thing that needs you) · #2FB84A normal (secondary text)
//   #17702F dim (rules and box borders) · #3E9A55 hint (key hints; 5.5:1 on the background, where dim is 3.1:1)
//   #D8FFD8 text (what you read) · selection = text on #17702F

import { WAITS_WORDS } from './stateWords.js'
import type { OwnMode } from './ownMode.js'
import { OUTSIDE_CLEARS, placeWords } from './outsideDiff.js'
import { formatAge, shortSha } from './history.js'
import { healthLine } from './command-inbox.js'
import {
  cleanLine,
  describeCounts,
  inlineHeadline,
  isRequestSummary,
  LIMITS,
  quoteTitle,
} from './notifyEvent.js'
import { stillHeadWords } from './stateWords.js'
import { CHART_HOURS, groupsOf } from './tui-data.js'
import type { Entry, Row, UiState } from './tui-state.js'
import { draftOf, entriesOf, pullKey, selectedRow } from './tui-state.js'
import { formatCount, formatUsd } from './usage.js'
import { HOLDS_NOTHING } from './findingDismissals.js'
import { OWN_WAITS_WORDS } from './stateWords.js'
import type { HoldingFinding } from './findingDismissals.js'
import { INBOX_CANDIDATE_LIMIT, plainTitle } from './views.js'
import type { InboxItem, PullView, ReviewNow } from './views.js'

export type ColorMode = 'none' | '256' | 'truecolor'

export type View = { columns: number; rows: number; color: ColorMode }

type Tone = 'bright' | 'normal' | 'dim' | 'hint' | 'text' | 'select'
type Span = { text: string; tone: Tone }
type Line = Span[]

const MARKER = '>'
const RULE = '-'
const ELLIPSIS = '…'
const MARGIN = '  '
const MIN_COLUMNS = 20
const MIN_ROWS = 6
const KEEP_TEXT = 1000

// ---------------------------------------------------------------------------------------------
// text and width

/** One line of text with no control, invisible or direction characters: what every dynamic string passes through. */
const safe = (text: string): string => cleanLine(text, KEEP_TEXT)

/** The wide emoji of the Basic Multilingual Plane (East Asian Wide), which terminals draw two cells across. */
const WIDE_BMP_EMOJI: readonly (readonly [number, number])[] = [
  [0x231a, 0x231b],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
]

/** How many cells a character takes: 0 for combining marks, 2 for wide (East Asian and emoji) ones, else 1. */
function cellsOf(cp: number): number {
  if (cp >= 0x300 && cp <= 0x36f) return 0
  if (cp >= 0x231a && cp <= 0x2b55 && WIDE_BMP_EMOJI.some(([low, high]) => cp >= low && cp <= high))
    return 2
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp === 0x1f004 ||
    cp === 0x1f0cf ||
    cp === 0x1f18e ||
    (cp >= 0x1f191 && cp <= 0x1f19a) ||
    (cp >= 0x1f200 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  return wide ? 2 : 1
}

export function widthOf(text: string): number {
  let width = 0
  for (const ch of text) width += cellsOf(ch.codePointAt(0) ?? 0)
  return width
}

/** The text cut to `width` cells, ending in an ellipsis when something was cut. */
export function clip(text: string, width: number): string {
  if (width <= 0) return ''
  if (widthOf(text) <= width) return text
  let out = ''
  let used = 0
  for (const ch of text) {
    const w = cellsOf(ch.codePointAt(0) ?? 0)
    if (used + w > width - 1) break
    out += ch
    used += w
  }
  return `${out}${ELLIPSIS}`
}

/** The text broken into lines of at most `width` cells: at spaces where it can, inside a word (a link) where it must. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = []
  let current = ''
  const push = (word: string): void => {
    let rest = word
    while (widthOf(rest) > width) {
      let piece = ''
      for (const ch of rest) {
        if (widthOf(piece + ch) > width) break
        piece += ch
      }
      if (piece === '') piece = [...rest][0] as string
      if (current !== '') lines.push(current)
      current = ''
      lines.push(piece)
      rest = rest.slice(piece.length)
    }
    if (rest === '') return
    if (current === '') current = rest
    else if (widthOf(current) + 1 + widthOf(rest) <= width) current += ` ${rest}`
    else {
      lines.push(current)
      current = rest
    }
  }
  for (const word of text.split(' ')) if (word !== '') push(word)
  if (current !== '') lines.push(current)
  return lines.length === 0 ? [''] : lines
}

// ---------------------------------------------------------------------------------------------
// lines

const span = (text: string, tone: Tone): Span => ({ text, tone })
const lineText = (line: Line): string => line.map((s) => s.text).join('')

/** The line cut to `width` cells, keeping the spans' tones. */
function clipLine(line: Line, width: number): Line {
  if (widthOf(lineText(line)) <= width) return line
  const kept = [...clip(lineText(line), width)]
  const out: Line = []
  let at = 0
  for (const s of line) {
    const piece = kept.slice(at, at + [...s.text].length).join('')
    at += [...s.text].length
    if (piece !== '') out.push(span(piece, s.tone))
    if (at >= kept.length) break
  }
  return out
}

/** Text in one tone, wrapped to the width, each line indented. */
const paragraph = (text: string, tone: Tone, width: number, indent = MARGIN): Line[] =>
  wrap(safe(text), Math.max(1, width - indent.length)).map((t) => [span(`${indent}${t}`, tone)])

const blank = (): Line => []

// ---------------------------------------------------------------------------------------------
// screens

const who = (item: InboxItem): string =>
  item.repo === null || item.number === null ? '' : pullKey(item.repo, item.number)

function headerLines(state: UiState, width: number): Line[] {
  const titles = {
    inbox: 'inbox',
    dashboard: 'dashboard',
    detail: 'pull request',
    activity: 'activity',
    help: 'help',
  }
  const needs = state.snapshot.inbox.counts.needsYou
  const count = needs === 0 ? 'nothing needs you' : `${needs} need${needs === 1 ? 's' : ''} you`
  const left: Line = [span(' PRowlet', 'bright'), span(`  ${titles[state.screen]}`, 'normal')]
  const gap = Math.max(1, width - widthOf(lineText(left)) - widthOf(count) - 1)
  const head: Line = [...left, span(' '.repeat(gap), 'normal'), span(count, 'normal')]
  return [clipLine(head, width), [span(RULE.repeat(width), 'dim')]]
}

/** The repositories of a group's items with how many items each has, the most first: `acme/api 2, acme/auth 1`. */
function repositoriesOf(items: readonly InboxItem[]): string {
  const counts = new Map<string, number>()
  for (const i of items) {
    const name = i.repo === null ? 'PRowlet' : safe(i.repo)
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([name, n]) => `${name} ${n}`)
    .join(', ')
}

const ARROW_OPEN = '▾'
const ARROW_FOLDED = '▸'

function inboxBody(state: UiState, width: number, height: number): Line[] {
  const { inbox, dashboard } = state.snapshot
  const entries = entriesOf(state.snapshot, state.open)
  const reviewing = dashboard.reviewing
  if (entries.length === 0) {
    return [
      blank(),
      [span(`${MARGIN}nothing needs you, and nothing finished in the last day`, 'bright')],
      ...(reviewing.length === 0 && dashboard.ownWaiting === undefined
        ? []
        : [blank(), ...reviewingLines(state)]),
    ]
  }
  const rows = entries.flatMap((e): Row[] => (e.kind === 'row' ? [e.row] : []))
  const nameWidth =
    rows.length === 0 ? 0 : Math.min(30, Math.max(...rows.map((r) => widthOf(safe(who(r.item))))))
  const lines: Line[] = []
  let selectedAt = 0
  let selectedLength = 1
  const section = (title: string): void => {
    if (lines.length > 0) lines.push(blank())
    lines.push([span(`${MARGIN}${title}`, 'normal')])
  }
  const addRow = (row: Row, selected: boolean): void => {
    const { item } = row
    // the items of a group sit under its header; the recent results stand on their own
    const lead = row.section === 'needs' ? '   ' : ' '
    const name = safe(who(item)).padEnd(nameWidth)
    const counts = describeCounts(item.counts)
    const tone = (t: Tone): Tone => (selected ? 'select' : t)
    const main: Line = [
      span(selected ? `${lead}${MARKER} ` : `${lead}  `, tone('bright')),
      span(`${name}  `, tone('text')),
      span(`${rowHeadline(item)}  `, tone(row.section === 'needs' ? 'bright' : 'normal')),
      span(`${formatAge(item.ageMs)} ago`, tone('normal')),
      span(counts === '' ? '' : `  ${counts}`, tone('normal')),
      span(item.review === null ? '' : `  ${reviewNowWords(item.review)}`, tone('bright')),
      span(item.title === '' ? '' : `  ${quoteTitle(safe(item.title))}`, tone('text')),
    ]
    if (selected) {
      selectedAt = lines.length
      selectedLength = 1
    }
    lines.push(main)
    if (selected && item.why !== null) {
      const why = `${lead}    ${safe(item.why)}`
      // what stopped it, and where, follows the reason when the row has room for both
      const stop =
        item.repo === null || item.number === null
          ? undefined
          : state.snapshot.pulls[pullKey(item.repo, item.number)]?.findings?.stop
      const both = stop === undefined ? why : `${why} ${safe(stop)}`
      lines.push([span(widthOf(both) < width ? both : why, 'normal')])
      selectedLength = 2
    }
  }
  const addGroup = (entry: Extract<Entry, { kind: 'group' }>, selected: boolean): void => {
    const tone = (t: Tone): Tone => (selected ? 'select' : t)
    const oldest = Math.max(...entry.group.items.map((i) => i.ageMs))
    if (selected) {
      selectedAt = lines.length
      selectedLength = 1
    }
    const lead = selected ? ` ${MARKER} ` : '   '
    const title = `${entry.open ? ARROW_OPEN : ARROW_FOLDED} ${entry.group.title}  `
    const count = `${entry.group.items.length}`
    const age = `oldest ${formatAge(oldest)}`
    // the repositories give way to the window's width, so the age at the end stays
    const room = width - 1 - widthOf(`${lead}${title}${count}`) - widthOf(`  ${age}`) - 2
    const repos = room < 4 ? '' : clip(repositoriesOf(entry.group.items), room)
    lines.push([
      span(lead, tone('bright')),
      span(title, tone('text')),
      span(count, tone('bright')),
      span(repos === '' ? '' : `  ${repos}`, tone('normal')),
      span(`  ${age}`, tone('normal')),
    ])
  }
  let needsStarted = false
  let recentStarted = false
  let ownStarted = false
  let afterNeeds = false
  const closeNeeds = (): void => {
    if (!needsStarted || afterNeeds) return
    afterNeeds = true
    if (inbox.truncated) {
      lines.push([
        span(
          `${MARGIN}older items are not shown: only the newest ${INBOX_CANDIDATE_LIMIT} are looked at`,
          'dim',
        ),
      ])
    }
    section(reviewingHeading(state))
    lines.push(...reviewingLines(state).slice(1))
  }
  entries.forEach((entry, at) => {
    const selected = at === state.cursor
    if (entry.kind === 'group') {
      if (!needsStarted) section('needs you')
      needsStarted = true
      addGroup(entry, selected)
      return
    }
    if (entry.row.section === 'needs') {
      addRow(entry.row, selected)
      return
    }
    closeNeeds()
    if (entry.row.section === 'own') {
      if (!ownStarted) {
        if (!needsStarted && !recentStarted) {
          section(reviewingHeading(state))
          lines.push(...reviewingLines(state).slice(1))
        }
        section('your own, reviewed and not posted')
      }
      ownStarted = true
      addRow(entry.row, selected)
      return
    }
    if (!recentStarted) {
      if (!needsStarted) {
        section(reviewingHeading(state))
        lines.push(...reviewingLines(state).slice(1))
      }
      section('recent (last 24 h)')
    }
    recentStarted = true
    addRow(entry.row, selected)
  })
  if (needsStarted && !recentStarted && !ownStarted) closeNeeds()
  if (recentStarted && inbox.recentTruncated)
    lines.push([span(`${MARGIN}older entries are not shown`, 'dim')])
  let start = 0
  if (selectedAt + selectedLength > height) start = selectedAt + selectedLength - height
  if (selectedAt < start) start = selectedAt
  return lines.slice(start, start + height)
}

/** The reviews under way, one line each, under a title line: one, or a big one beside the one it stands aside for. */
function reviewingHeading(state: UiState): string {
  const { places, reviewing } = state.snapshot.dashboard
  return places === undefined || reviewing.length > places
    ? 'reviewing now'
    : `reviewing now (${reviewing.length} of ${places})`
}

function reviewingLines(state: UiState): Line[] {
  const { reviewing, ownWaiting = 0, ownHeld = 0 } = state.snapshot.dashboard
  const now = state.snapshot.inbox.generatedAt
  return [
    [span(`${MARGIN}${reviewingHeading(state)}`, 'normal')],
    ...(reviewing.length === 0
      ? [[span(`${MARGIN}  nothing is being reviewed`, 'normal')] as Line]
      : reviewing.map((job): Line => [
          span(`${MARGIN}  ${safe(pullKey(job.repo, job.number))}`, 'text'),
          span(`  for ${formatAge(Math.max(0, now - job.since))}`, 'normal'),
        ])),
    ...(ownWaiting === 0
      ? []
      : [[span(`${MARGIN}  ${ownWaiting} queued: ${OWN_WAITS_WORDS}`, 'normal')] as Line]),
    ...(ownHeld === 0
      ? []
      : [[span(`${MARGIN}  ${ownHeld} queued: ${WAITS_WORDS.own_place}`, 'normal')] as Line]),
  ]
}

// ---------------------------------------------------------------------------------------------
// dashboard

const BOX_MIN_COLUMNS = 40
const WIDE_COLUMNS = 80
const SPARK = '▁▂▃▄▅▆▇█'
const BAR = '█'

/** A box of lines with a title in its top border; `width` cells across, as tall as `height` (at least its content). */
function box(title: string, content: Line[], width: number, height: number): Line[] {
  const inner = Math.max(0, width - 2)
  const top = clip(`─ ${title} `, inner)
  const body = Array.from({ length: Math.max(height - 2, content.length) }, (_, i): Line => {
    const line = clipLine([span(' ', 'normal'), ...(content[i] ?? [])], inner)
    const pad = Math.max(0, inner - widthOf(lineText(line)))
    return [span('│', 'dim'), ...line, span(`${' '.repeat(pad)}`, 'normal'), span('│', 'dim')]
  })
  return [
    [span(`┌${top}${'─'.repeat(Math.max(0, inner - widthOf(top)))}┐`, 'dim')],
    ...body,
    [span(`└${'─'.repeat(inner)}┘`, 'dim')],
  ]
}

const OUTCOMES_LEGEND =
  'counts reviews that ended approved, as a comment, as a request for changes, with no findings or failed; drafts and items that need you are counted in needs you'

const metric = (label: string, value: string, tone: Tone = 'text'): Line => [
  span(label.padEnd(11), 'normal'),
  span(value, tone),
]

function sparkline(counts: readonly number[], high: number): string {
  return counts
    .map((n) =>
      n <= 0
        ? '·'
        : (SPARK[Math.min(SPARK.length - 1, Math.ceil((n / high) * SPARK.length) - 1)] ?? '·'),
    )
    .join('')
}

function dashboardLines(state: UiState, width: number): Line[] {
  if (width < BOX_MIN_COLUMNS) {
    return [
      blank(),
      ...paragraph(
        `the dashboard needs a bigger window (at least ${BOX_MIN_COLUMNS} columns); t goes back to the inbox`,
        'bright',
        width,
      ),
    ]
  }
  const { health } = state.snapshot.inbox
  const { dashboard } = state.snapshot
  const { queue, today } = health
  const wide = width >= WIDE_COLUMNS
  const half = wide ? Math.floor(width / 2) : width
  const other = wide ? width - half : width

  const queueBox = (w: number, h: number): Line[] =>
    box(
      'queue',
      [
        metric(
          'reviewing',
          dashboard.places === undefined || queue.reviewing > dashboard.places
            ? String(queue.reviewing)
            : `${queue.reviewing} of ${dashboard.places}`,
        ),
        metric('queued', String(queue.queued)),
        metric('backlog', String(queue.backlog)),
        ...(health.failedLastDay === 0
          ? []
          : [metric('failed 24h', String(health.failedLastDay), 'bright')]),
      ],
      w,
      h,
    )
  const cap = dashboard.dailyCap
  const todayBox = (w: number, h: number): Line[] =>
    box(
      'today',
      [
        metric(
          'reviews',
          cap === null ? `${today.reviews} (no daily cap)` : `${today.reviews} of ${cap}`,
        ),
        metric('attempts', String(today.attempts)),
        metric(
          'output',
          today.outputTokens === null ? '-' : `${formatCount(today.outputTokens)} tokens`,
        ),
        metric(
          'cost',
          today.costUsd === null ? '-' : `${formatUsd(today.costUsd)}${today.partial ? '*' : ''}`,
        ),
        ...(today.partial ? [[span('* some figures are partial', 'hint')] as Line] : []),
      ],
      w,
      h,
    )
  const outcomesBox = (w: number, h: number): Line[] => {
    const o = dashboard.outcomes
    const rows: [string, number][] = [
      ['approved', o.approved],
      ['comment', o.comment],
      ...(o.requested > 0 ? ([['requested', o.requested]] as [string, number][]) : []),
      ['no findings', o.noFindings],
      ['failed', o.failed],
    ]
    const top = Math.max(1, ...rows.map(([, n]) => n))
    const room = Math.max(0, w - 2 - 11 - 5 - 1)
    return box(
      'outcomes today',
      [
        ...rows.map(([label, n]): Line => [
          span(label.padEnd(12), 'normal'),
          span(String(n).padStart(4), label === 'failed' && n > 0 ? 'bright' : 'text'),
          span(
            n === 0 || room === 0
              ? ''
              : ` ${BAR.repeat(Math.max(1, Math.round((n / top) * Math.min(room, 12))))}`,
            'normal',
          ),
        ]),
        ...(dashboard.outcomesPartial
          ? [[span('at least: older rows not read', 'hint')] as Line]
          : []),
        ...wrap(OUTCOMES_LEGEND, Math.max(1, w - 4)).map((t): Line => [span(t, 'hint')]),
      ],
      w,
      h,
    )
  }
  const reasonsBox = (w: number, h: number): Line[] => {
    const groups = groupsOf(state.snapshot.inbox.needsYou)
    const label = Math.max(0, ...groups.map((g) => widthOf(g.title)))
    return box(
      'needs you by reason',
      groups.length === 0
        ? [[span('nothing needs you', 'normal')]]
        : groups.map((g): Line => [
            span(g.title.padEnd(label), 'normal'),
            span(String(g.items.length).padStart(4), 'bright'),
          ]),
      w,
      h,
    )
  }
  const flowBox = (w: number, h: number): Line[] => {
    const hours = dashboard.hours
    const high = Math.max(1, ...hours.flatMap((h) => [h.arrived, h.reviewed]))
    const sum = (pick: (h: (typeof hours)[number]) => number): number =>
      hours.reduce((total, h) => total + pick(h), 0)
    return box(
      `arrived and reviewed, last ${CHART_HOURS} h`,
      [
        [
          span('arrived   '.padEnd(11), 'normal'),
          span(
            sparkline(
              hours.map((h) => h.arrived),
              high,
            ),
            'text',
          ),
          span(`  ${sum((h) => h.arrived)}`, 'text'),
        ],
        [
          span('reviewed  '.padEnd(11), 'normal'),
          span(
            sparkline(
              hours.map((h) => h.reviewed),
              high,
            ),
            'text',
          ),
          span(`  ${sum((h) => h.reviewed)}`, 'text'),
        ],
        [
          span(
            `${' '.repeat(11)}${CHART_HOURS} h ago${' '.repeat(Math.max(1, CHART_HOURS - 11))}now`,
            'hint',
          ),
        ],
      ],
      w,
      h,
    )
  }

  type Maker = (w: number, h: number) => Line[]
  if (!wide) {
    return [queueBox, todayBox, outcomesBox, reasonsBox, flowBox].flatMap((make) => make(width, 0))
  }
  // the two boxes of a row are as tall as the taller one
  const rowOf = (left: Maker, right: Maker): Line[] => {
    const tall = Math.max(left(half, 0).length, right(other, 0).length)
    const l = left(half, tall)
    const r = right(other, tall)
    return l.map((line, i) => [...line, ...(r[i] ?? [])])
  }
  return [...rowOf(queueBox, todayBox), ...rowOf(outcomesBox, reasonsBox), ...flowBox(width, 0)]
}

const OUTCOMES: Record<string, string> = {
  approved: 'approved',
  needs_you: 'needs you, no draft written',
  draft: 'a private draft left for you',
  posted: 'a Comment review posted',
}

/** An outcome in words; a posted one is a request for changes when that commit's review notice says so. */
function outcomeWords(
  outcome: { kind: string; headSha: string },
  pull: PullView | undefined,
): string {
  if (
    outcome.kind === 'posted' &&
    (pull?.notifications ?? []).some(
      (n) =>
        n.kind === 'posted' && !n.dry && n.commit === outcome.headSha && isRequestSummary(n.why),
    )
  ) {
    return 'requested changes'
  }
  // nobody is left to review the owner's own pull request
  if (outcome.kind === 'needs_you' && pull?.own !== undefined) return 'reviewed, not posted'
  return OUTCOMES[outcome.kind] ?? outcome.kind
}

const JOB_STATES: Record<string, string> = {
  queued: 'queued',
  backlog: 'in the backlog',
  reviewing: 'being reviewed',
  done: 'reviewed',
  failed: 'failed',
  superseded: 'replaced by a newer head',
  dropped: 'dropped',
}

/** What a pull request's review is doing right now, in words; the place in line is its turn in the queue. */
export const reviewNowWords = (review: ReviewNow): string => {
  if (review.state === 'reviewing') return 'Reviewing now'
  const held =
    review.held === 'paused'
      ? ' (reviews are paused)'
      : review.held === 'usage_limit'
        ? ' (waiting for the usage limit to reset)'
        : ''
  const still = review.waitMinutes === undefined ? '' : ` · ${stillHeadWords(review.waitMinutes)}`
  const own = review.own === true ? ` · ${OWN_WAITS_WORDS}` : ''
  const waits = review.waits === undefined ? '' : ` · ${WAITS_WORDS[review.waits]}`
  return `Queued for review · place ${review.place}${own}${waits}${held}${still}`
}

const labeled = (label: string, value: string, width: number): Line[] => {
  const pad = 14
  return wrap(safe(value), Math.max(1, width - MARGIN.length - pad)).map((text, i) => [
    span(`${MARGIN}${i === 0 ? label.padEnd(pad) : ' '.repeat(pad)}`, 'dim'),
    span(text, 'text'),
  ])
}

/** The findings that hold the approval, each with its id; the selected one is marked, a dismissed one shows its reason and one a note set aside says which note. */
function findingLines(
  state: UiState,
  findings: NonNullable<PullView['findings']>,
  now: number,
  width: number,
): Line[] {
  const all = (is: (f: HoldingFinding) => boolean): boolean =>
    findings.holding.length > 0 && findings.holding.every(is)
  const mine = findings.own === true
  const heading = all((f) => f.canFollow === true)
    ? 'what can follow later'
    : mine
      ? 'findings'
      : all((f) => f.canFollow === true || f.holdsNothing === true)
        ? 'what does not hold the approval'
        : 'what holds the approval'
  const lines: Line[] = [blank(), [span(`${MARGIN}${heading}`, 'normal')]]
  if (findings.holding.length === 0 && findings.gone.length === 0) {
    const none = mine
      ? 'no finding above a nit in the newest review'
      : 'no finding holds it in the newest review'
    return [...lines, [span(`${MARGIN}  ${none}`, 'dim')]]
  }
  const entries = [
    ...findings.holding.map((f) => ({
      id: f.id,
      what: `${f.severity}  ${placeWords(f.path, f.outside)}  ${plainTitle(f.title)}`,
      fix: f.fix,
      countsAsMinor: f.countsAsMinor,
      fixFirst: f.fixFirst,
      canFollow: f.canFollow === true,
      holdsNothing: f.holdsNothing === true,
      outside: f.outside !== undefined,
      dismissed: f.dismissed,
      setAsideByNote: f.setAsideByNote,
    })),
    ...findings.gone.map((f) => ({
      id: f.id,
      what: `${plainTitle(f.title)}  (not in the newest review)`,
      fix: undefined,
      dismissed: { reason: f.reason, at: f.at },
      setAsideByNote: null,
      countsAsMinor: false,
      fixFirst: null,
      canFollow: false,
      holdsNothing: false,
      outside: false,
    })),
  ]
  entries.forEach((entry, index) => {
    const mark = index === state.findingCursor ? '>' : ' '
    lines.push([
      span(`${MARGIN}${mark} `, index === state.findingCursor ? 'bright' : 'normal'),
      span(safe(`${entry.id}  ${entry.what}`), 'text'),
    ])
    if (entry.fix !== undefined) {
      lines.push(
        ...paragraph(`What would fix it: ${safe(entry.fix)}`, 'normal', width, `${MARGIN}      `),
      )
    }
    if (entry.fixFirst !== null) {
      const why = entry.fixFirst.why === '' ? '' : `: ${safe(entry.fixFirst.why)}`
      lines.push(...paragraph(`fix before merging${why}`, 'normal', width, `${MARGIN}      `))
    }
    if (entry.canFollow) {
      lines.push(
        ...paragraph(
          mine ? 'can follow later' : 'can follow later: it does not hold the approval',
          'normal',
          width,
          `${MARGIN}      `,
        ),
      )
    }
    if (entry.outside) {
      lines.push(...paragraph(OUTSIDE_CLEARS, 'normal', width, `${MARGIN}      `))
    }
    if (entry.holdsNothing && !mine) {
      lines.push(...paragraph(HOLDS_NOTHING, 'normal', width, `${MARGIN}      `))
    }
    if (entry.countsAsMinor && !entry.holdsNothing && !mine) {
      lines.push(
        ...paragraph(
          'a question rated minor: it holds the approval only when it must be fixed before merging (under strict, any minor holds it)',
          'normal',
          width,
          `${MARGIN}      `,
        ),
      )
    }
    if (entry.setAsideByNote !== null) {
      lines.push(
        ...paragraph(
          `set aside by your note ${entry.setAsideByNote}; it ${mine ? 'counts' : 'holds'} again once the note is removed`,
          'normal',
          width,
          `${MARGIN}      `,
        ),
      )
    }
    if (entry.dismissed !== null) {
      lines.push(
        ...paragraph(
          `dismissed by you ${formatAge(now - entry.dismissed.at)} ago: ${entry.dismissed.reason}`,
          'normal',
          width,
          `${MARGIN}      `,
        ),
      )
    }
  })
  return lines
}

/** The headline in a row or a heading: a reason is cut so the age and the counts stay in view; it is told whole under `why`. */
function rowHeadline(item: Parameters<typeof inlineHeadline>[0]): string {
  const { words, isReason } = inlineHeadline(item)
  return isReason ? cleanLine(words, LIMITS.title) : words
}

function detailLines(state: UiState, width: number): Line[] {
  const row = selectedRow(state)
  if (row === undefined) return [[span(`${MARGIN}nothing is selected`, 'normal')]]
  const { item } = row
  const now = state.snapshot.inbox.generatedAt
  const pull: PullView | undefined =
    item.repo === null || item.number === null
      ? undefined
      : state.snapshot.pulls[pullKey(item.repo, item.number)]
  const title = safe(pull?.title ?? item.title)
  const lines: Line[] = [
    [
      span(`${MARGIN}${safe(who(item) === '' ? 'PRowlet' : who(item))}`, 'bright'),
      span(`  ${rowHeadline(item)}  ${formatAge(item.ageMs)} ago`, 'normal'),
    ],
    ...(title === '' ? [] : paragraph(quoteTitle(title), 'text', width)),
    ...(item.url === null ? [] : paragraph(item.url, 'normal', width)),
    blank(),
  ]
  const own = row.section === 'own'
  if (item.why !== null && !own) lines.push(...labeled('why', item.why, width))
  const counts = own ? (item.why ?? '').toLowerCase() : describeCounts(item.counts)
  lines.push(...labeled('findings', counts === '' ? 'none recorded' : counts, width))
  lines.push(...labeled('waiting', row.section === 'needs' ? 'yes, on you' : 'no', width))
  const draft = draftOf(state.snapshot, item)
  if (draft !== undefined) {
    lines.push(
      ...labeled(
        'draft',
        `private, on commit ${shortSha(draft.head)}; P posts it as a Comment, with any comment you added to it on GitHub`,
        width,
      ),
    )
  }
  if (item.review !== null) lines.push(...labeled('review', reviewNowWords(item.review), width))
  if (pull?.findings != null) lines.push(...findingLines(state, pull.findings, now, width))
  lines.push(blank(), [span(`${MARGIN}what PRowlet read`, 'normal')])
  const read: Line[] = []
  for (const job of pull?.jobs ?? []) {
    const stateText = JOB_STATES[job.state] ?? job.state
    read.push([
      span(`${MARGIN}  head ${shortSha(safe(job.headSha))}  `, 'text'),
      span(`${stateText}  ${formatAge(now - job.at)} ago`, 'normal'),
    ])
  }
  for (const outcome of pull?.outcomes ?? []) {
    read.push([
      span(`${MARGIN}  head ${shortSha(safe(outcome.headSha))}  `, 'text'),
      span(`${outcomeWords(outcome, pull)}  ${formatAge(now - outcome.at)} ago`, 'normal'),
    ])
  }
  lines.push(
    ...(read.length > 0 ? read : [[span(`${MARGIN}  nothing recorded for it yet`, 'dim')]]),
  )
  if (pull !== undefined && pull.activity.length > 0) {
    lines.push(blank(), [span(`${MARGIN}history`, 'normal')])
    for (const a of pull.activity) {
      lines.push(
        ...paragraph(`${formatAge(now - a.at)} ago  ${a.detail}`, 'text', width, `${MARGIN}  `),
      )
    }
  }
  if (
    pull !== undefined &&
    state.snapshot.pullsTruncated[pullKey(pull.repo, pull.number)] === true
  ) {
    lines.push(blank(), [span(`${MARGIN}older records are not shown`, 'dim')])
  }
  return lines.map((l) => clipLine(l, width))
}

function activityLines(state: UiState, width: number): Line[] {
  const { activity, inbox } = state.snapshot
  if (activity.length === 0) return [blank(), [span(`${MARGIN}nothing has happened yet`, 'normal')]]
  const rows = activity.map((a) => {
    const pull = a.repo === null || a.number === null ? '' : pullKey(a.repo, a.number)
    return clipLine(
      [
        span(`${MARGIN}${formatAge(inbox.generatedAt - a.at).padStart(6)} ago  `, 'normal'),
        span(pull === '' ? '' : `${safe(pull)}  `, 'bright'),
        span(safe(a.detail), 'text'),
      ],
      width,
    )
  })
  return state.snapshot.activityTruncated
    ? [...rows, [span(`${MARGIN}older entries are not shown`, 'dim')]]
    : rows
}

const HELP: readonly (readonly [string, string])[] = [
  ['up down j k', 'move; scroll on the detail and activity screens'],
  ['enter', 'open the selected pull request; on a group header, fold or open the group'],
  ['esc backspace', 'go back'],
  ['space', 'fold or open the group the selection is in; enter on a group header does the same'],
  [
    't',
    'the dashboard: the queue, today, the outcomes and the arrivals per hour; t again goes back',
  ],
  ['a', 'the activity screen: the recent history'],
  ['r', 'refresh now (it also refreshes by itself every few seconds, from the local records only)'],
  ['d', 'dismiss the selected item from your inbox on this Mac only; asks y/n'],
  [
    'R',
    'review the pull request again, at the same head if nothing is new (asks y/n); a head with a standing approval stays as it is',
  ],
  [
    'P',
    "post PRowlet's private draft on the pull request, with any comment you added to it, as a Comment review from your GitHub account; asks y/n",
  ],
  [
    '[ ] x u',
    'on a pull request: choose a finding that holds the approval, dismiss it (x) or undo (u)',
  ],
  ['p', 'pause reviewing, or resume when it is paused'],
  ['c', 'copy the pull request link (macOS pbcopy); shows it when it cannot copy'],
  [
    'o',
    'open the pull request link where `open_links_with` in config.toml says (your default browser unless set)',
  ],
  ['?', 'this help'],
  ['q ctrl-c', 'quit'],
]

function helpLines(width: number): Line[] {
  return [
    blank(),
    ...HELP.flatMap(([keys, what]): Line[] => {
      const pad = 16
      return wrap(what, Math.max(1, width - MARGIN.length - pad)).map((text, i) => [
        span(`${MARGIN}${i === 0 ? keys.padEnd(pad) : ' '.repeat(pad)}`, 'bright'),
        span(text, 'text'),
      ])
    }),
  ]
}

type KeyHints = { hints: string[]; dropFirst: string[]; tail: string[] }

const HELP_TAIL = ['? help', 'q quit']

/** The hints of each screen, and the order they give way in when the window is narrow (lowest value first). */
const KEYS: Record<UiState['screen'], KeyHints> = {
  inbox: {
    hints: [
      'j/k move',
      'enter open',
      'space fold',
      'd dismiss',
      'R review again',
      'P post draft',
      'p pause',
      'c copy link',
      'o link',
      'a activity',
      't dashboard',
      'r refresh',
    ],
    dropFirst: [
      'r refresh',
      'space fold',
      'P post draft',
      'o link',
      'c copy link',
      'a activity',
      't dashboard',
      'p pause',
      'R review again',
      'd dismiss',
      'enter open',
      'j/k move',
    ],
    tail: HELP_TAIL,
  },
  dashboard: {
    hints: ['esc back', 't inbox', 'j/k scroll', 'r refresh', 'p pause'],
    dropFirst: ['r refresh', 'p pause', 'j/k scroll', 't inbox', 'esc back'],
    tail: HELP_TAIL,
  },
  detail: {
    hints: [
      'esc back',
      'j/k scroll',
      '[ ] finding',
      'x dismiss finding',
      'u undo',
      'd dismiss',
      'R review again',
      'P post draft',
      'p pause',
      'c copy link',
      'o link',
    ],
    dropFirst: [
      'o link',
      'c copy link',
      'p pause',
      'P post draft',
      'R review again',
      'd dismiss',
      'u undo',
      'x dismiss finding',
      '[ ] finding',
      'j/k scroll',
      'esc back',
    ],
    tail: HELP_TAIL,
  },
  activity: {
    hints: ['esc back', 'j/k scroll', 'r refresh', 'p pause'],
    dropFirst: ['r refresh', 'p pause', 'j/k scroll', 'esc back'],
    tail: HELP_TAIL,
  },
  help: { hints: ['esc back'], dropFirst: ['esc back'], tail: ['q quit'] },
}

/** The key line for a screen: it always ends with its tail (help and quit); hints are dropped from the middle until it fits. */
function keyLine(screen: UiState['screen'], width: number): string {
  const { hints, dropFirst, tail } = KEYS[screen]
  const join = (parts: string[]): string => parts.join('  ')
  // One cell for the leading space and one left empty, so the last column is never written.
  const room = Math.max(0, width - 2)
  let kept = [...hints]
  for (const drop of dropFirst) {
    if (widthOf(join([...kept, ...tail])) <= room) break
    kept = kept.filter((hint) => hint !== drop)
  }
  return join([...kept, ...tail])
}

/** The text's last `width` cells, with an ellipsis in front when something was cut. */
function clipStart(text: string, width: number): string {
  if (width <= 0) return ''
  if (widthOf(text) <= width) return text
  let out = ''
  let used = 0
  for (const ch of [...text].reverse()) {
    const w = widthOf(ch)
    if (used + w > width - 1) break
    out = ch + out
    used += w
  }
  return `${ELLIPSIS}${out}`
}

/**
 * The question for the open confirmation. It always ends with "(y/n)": when space is short the optional
 * explanation goes first, then the name is cut from its start (so the pull request number stays), and only then
 * the beginning of the line.
 */
/** Whether the item's pull request is the owner's own, as far as the screens read it. */
const ownModeShown = (state: UiState, item: InboxItem): OwnMode | undefined =>
  item.own ??
  (item.repo === null || item.number === null
    ? undefined
    : state.snapshot.pulls[pullKey(item.repo, item.number)]?.own)

/** "Review again" of the owner's own pull request, longest first. */
const OWN_REVIEW_AGAIN: Readonly<Record<OwnMode, readonly [string, string, string]>> = {
  private: [
    '? It costs one review of the latest commit. Nothing goes to GitHub. (y/n)',
    '? It costs one review of the latest commit. (y/n)',
    '? (y/n)',
  ],
  post: [
    '? It costs one review of the latest commit and posts it as a Comment. (y/n)',
    '? One review, posted as a Comment. (y/n)',
    '? (y/n)',
  ],
}

function confirmText(state: UiState, width: number): string | null {
  const { confirm } = state
  if (confirm === null) return null
  if (confirm.action === 'dismiss-finding' || confirm.action === 'undismiss-finding') {
    const pull = state.snapshot.pulls[pullKey(confirm.repo, confirm.number)]
    return findingConfirmText(confirm, width, pull?.findings?.own === true)
  }
  const name = safe(who(confirm.item) === '' ? `item ${confirm.item.id}` : who(confirm.item))
  const own = confirm.action === 'review' ? ownModeShown(state, confirm.item) : undefined
  const [lead, full, mid, short] =
    confirm.action === 'post-draft'
      ? [
          'Post the draft on ',
          ` as a Comment review, from your GitHub account, with any comment you added to it (commit ${shortSha(confirm.draft.head)})? (y/n)`,
          ` as a Comment, with any comment you added to it (commit ${shortSha(confirm.draft.head)})? (y/n)`,
          ` as a Comment (${shortSha(confirm.draft.head)})? (y/n)`,
        ]
      : confirm.action === 'dismiss'
        ? [
            'Dismiss ',
            ' from your inbox on this Mac only? (y/n)',
            ' from your inbox on this Mac only? (y/n)',
            '? (y/n)',
          ]
        : own !== undefined
          ? ['Review again ', ...OWN_REVIEW_AGAIN[own]]
          : [
              'Review again ',
              '? It costs one review and posts a new review of the latest commit. A head with a standing approval from PRowlet stays as it is. (y/n)',
              '? It costs one review of the latest commit. (y/n)',
              '? (y/n)',
            ]
  // One cell for the leading space and one left empty, so the last column is never written.
  const room = Math.max(0, width - 2)
  for (const rest of [full, mid, short]) {
    if (widthOf(`${lead}${name}${rest}`) <= room) return `${lead}${name}${rest}`
  }
  const line = `${lead}${clipStart(name, room - widthOf(`${lead}${short}`))}${short}`
  return widthOf(line) <= room ? line : clipStart(line, room)
}

/** The question for a finding to dismiss or to undo; it always ends with "(y/n)", and a long reason is cut from its end. */
function findingConfirmText(
  confirm: Extract<NonNullable<UiState['confirm']>, { id: string }>,
  width: number,
  mine = false,
): string {
  const also =
    confirm.action === 'dismiss-finding' && confirm.siblings.length > 0
      ? ` and ${confirm.siblings.join(', ')} (the same title)`
      : ''
  const name = safe(
    `${confirm.id} (${clip(safe(confirm.title), 40)})${also} of ${confirm.repo}#${confirm.number}`,
  )
  const room = Math.max(0, width - 2)
  const ending =
    confirm.action === 'dismiss-finding'
      ? mine
        ? ' on this Mac only? (y/n)'
        : ' on this Mac only? A review of it is queued. (y/n)'
      : mine
        ? '? The next review can list it again. (y/n)'
        : '? The next review holds the approval on it again. (y/n)'
  const lead = confirm.action === 'dismiss-finding' ? 'Dismiss ' : 'Undo the dismissal of '
  const reason = confirm.action === 'dismiss-finding' ? ` because "${safe(confirm.reason)}"` : ''
  for (const tail of [ending, '? (y/n)']) {
    const spare = room - widthOf(`${lead}${name}${tail}`)
    if (reason === '' && spare >= 0) return `${lead}${name}${tail}`
    if (reason !== '' && spare >= widthOf(reason)) return `${lead}${name}${reason}${tail}`
    if (reason !== '' && spare >= 8) return `${lead}${name}${clip(reason, spare - 1)}"${tail}`
  }
  return clipStart(`${lead}${name}? (y/n)`, room)
}

/** The line shown while a reason is typed: what it is for, the text, and how to finish. */
function reasonText(state: UiState, width: number): string | null {
  const { reasonInput: input } = state
  if (input === null) return null
  const room = Math.max(0, width - 2)
  const lead = `Why is ${input.id} of ${input.repo}#${input.number} not a problem? `
  const tail = ' (enter, esc)'
  const typed = safe(input.text)
  const text = `${lead}${typed}\u2581${tail}`
  if (widthOf(text) <= room) return text
  return clipStart(`${typed}\u2581${tail}`, room)
}

/** The bottom of the screen in the order it is dropped from when the window is short: notice, then health. */
function footerParts(
  state: UiState,
  width: number,
): { rule: Line; health: Line[]; notice: Line[]; keys: Line } {
  const health = wrap(
    healthLine(state.snapshot.inbox.health, state.snapshot.inbox.generatedAt),
    width - 2,
  )
    .slice(0, 2)
    .map((t): Line => [span(`${MARGIN}${t}`, 'normal')])
  const asked = reasonText(state, width) ?? confirmText(state, width)
  const notice = state.notice === null ? [] : paragraph(state.notice, 'bright', width).slice(0, 3)
  const keys: Line =
    asked === null
      ? [span(` ${keyLine(state.screen, width)}`, 'hint')]
      : [span(` ${asked}`, 'bright')]
  return { rule: [span(RULE.repeat(width), 'dim')], health, notice, keys: clipLine(keys, width) }
}

/** Header, footer and the lines left for the body. In a short window the notice and then the health lines give way; the last footer line stays. */
function layout(state: UiState, view: View): { head: Line[]; foot: Line[]; room: number } {
  const { columns: width, rows } = view
  const head = headerLines(state, width)
  const parts = footerParts(state, width)
  const fits = (foot: Line[]): boolean => head.length + foot.length <= rows
  let foot = [parts.rule, ...parts.health, ...parts.notice, parts.keys]
  if (!fits(foot)) foot = [parts.rule, ...parts.health, parts.keys]
  if (!fits(foot)) foot = [parts.rule, parts.keys]
  return { head, foot, room: Math.max(0, rows - head.length - foot.length) }
}

function body(state: UiState, width: number, height: number): Line[] {
  switch (state.screen) {
    case 'inbox':
      return inboxBody(state, width, height)
    case 'dashboard':
      return scrollWindow(dashboardLines(state, width), state.scroll, height)
    case 'detail':
      return scrollWindow(detailLines(state, width), state.scroll, height)
    case 'activity':
      return scrollWindow(activityLines(state, width), state.scroll, height)
    case 'help':
      return scrollWindow(helpLines(width), state.scroll, height)
  }
}

/** `height` lines from `lines`, starting `scroll` lines down; a scroll past the end stops at the last screenful. */
function scrollWindow(lines: Line[], scroll: number, height: number): Line[] {
  const start = Math.min(scroll, Math.max(0, lines.length - height))
  return lines.slice(start, start + height)
}

// ---------------------------------------------------------------------------------------------
// paint

const PALETTE: Record<Tone | 'background', { truecolor: string; ansi256: number }> = {
  background: { truecolor: '11;14;20', ansi256: 233 },
  bright: { truecolor: '92;242;92', ansi256: 83 },
  normal: { truecolor: '47;184;74', ansi256: 71 },
  dim: { truecolor: '23;112;47', ansi256: 22 },
  hint: { truecolor: '62;154;85', ansi256: 65 },
  text: { truecolor: '216;255;216', ansi256: 194 },
  select: { truecolor: '23;112;47', ansi256: 22 },
}

const ESC = '\u001b'
const RESET = `${ESC}[0m`

function sgr(tone: Tone, mode: Exclude<ColorMode, 'none'>): string {
  const bg = tone === 'select' ? 'select' : 'background'
  const fg = tone === 'select' ? 'text' : tone
  return mode === 'truecolor'
    ? `${ESC}[0;48;2;${PALETTE[bg].truecolor};38;2;${PALETTE[fg].truecolor}m`
    : `${ESC}[0;48;5;${PALETTE[bg].ansi256};38;5;${PALETTE[fg].ansi256}m`
}

function paint(line: Line, width: number, color: ColorMode): string {
  const text = lineText(line)
  if (color === 'none') return text
  const padding = Math.max(0, width - widthOf(text))
  const spans = line.filter((s) => s.text !== '')
  // the selection bar runs to the edge of the screen
  const last = spans[spans.length - 1]
  if (padding > 0)
    spans.push(span(' '.repeat(padding), last?.tone === 'select' ? 'select' : 'text'))
  return `${spans.map((s) => `${sgr(s.tone, color)}${s.text}`).join('')}${RESET}`
}

/** Whether the window is too small to draw anything but the sentence that says so. */
export const tooSmall = (view: Pick<View, 'columns' | 'rows'>): boolean =>
  view.columns < MIN_COLUMNS || view.rows < MIN_ROWS

function bodyLines(state: UiState, width: number): Line[] | null {
  switch (state.screen) {
    case 'dashboard':
      return dashboardLines(state, width)
    case 'detail':
      return detailLines(state, width)
    case 'activity':
      return activityLines(state, width)
    case 'help':
      return helpLines(width)
    case 'inbox':
      return null
  }
}

/** How far the current screen can scroll: the lines past what fits. `render` stops showing more at this point. */
export function maxScroll(state: UiState, view: View): number {
  if (tooSmall(view)) return 0
  const lines = bodyLines(state, view.columns)
  if (lines === null) return 0
  return Math.max(0, lines.length - layout(state, view).room)
}

/** The whole screen as `view.rows` strings. */
export function render(state: UiState, view: View): string[] {
  const { columns: width, rows } = view
  let lines: Line[]
  if (tooSmall(view)) {
    lines = [[span(clip('the window is too small for PRowlet', width), 'normal')]]
  } else {
    const { head, foot, room } = layout(state, view)
    const middle = body(state, width, room).slice(0, room)
    const filler = Array.from({ length: room - middle.length }, blank)
    lines = [...head, ...middle, ...filler, ...foot]
  }
  const painted = lines.slice(0, rows).map((l) => paint(clipLine(l, width), width, view.color))
  while (painted.length < rows) painted.push(paint(blank(), width, view.color))
  return painted
}
