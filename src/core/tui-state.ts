// The state of the terminal UI and the one function that changes it for a key press. Pure: a key goes in, the
// next state comes out with, when the key asks for something that touches the machine, an action for the runner
// to carry out. Nothing here reads a clock, a file or the terminal.
//
//   key ──► reduce(state, key) ──► { state, action? }      runner: draws the state, runs the action
//   data ─► withData(state, snapshot)                      runner: after every refresh
//
// Screens: inbox (the list), detail (one pull request), activity (the history), help.

import { REASON_MAX } from './findingDismissals.js'
import type { Key } from './tui-keys.js'
import type { ActivityRow, InboxItem, InboxView, PullView } from './views.js'

/** What one refresh reads from the store. */
export type Snapshot = {
  inbox: InboxView
  activity: ActivityRow[]
  /** More history rows exist than `activity` holds: the older ones are not shown. */
  activityTruncated: boolean
  /** The record of each pull request on the inbox, by `owner/name#number`. */
  pulls: Record<string, PullView>
  /** Which of those pull requests have more records than were read: their older ones are not shown. */
  pullsTruncated: Record<string, boolean>
}

export type ScreenName = 'inbox' | 'detail' | 'activity' | 'help'

export type Row = { section: 'needs' | 'recent'; item: InboxItem }

/**
 * The pull request a finding action is about, and the finding's id and title as shown, with what the owner was looking
 * at: the head of the review record and the finding's `ref`, which the action sends so it can be refused when they changed.
 */
export type FindingTarget = {
  repo: string
  number: number
  id: string
  title: string
  head: string
  ref: string
  /** The ids of the other findings the dismissal would also reach (the same title in the same file); the question names them. */
  siblings: string[]
}

export type Confirm =
  | { action: 'dismiss' | 'review'; item: InboxItem }
  | ({ action: 'dismiss-finding'; reason: string } & FindingTarget)
  | ({ action: 'undismiss-finding' } & FindingTarget)

/** The reason being typed for a finding to dismiss, one line. */
export type ReasonInput = FindingTarget & { text: string }

/** One finding a detail screen can select: a holding one (`F1`) or a dismissal the newest record no longer shows (`D1`). */
export type FindingEntry = {
  id: string
  title: string
  ref: string
  dismissed: boolean
  siblings: string[]
}

export type UiState = {
  screen: ScreenName
  /** Where Esc leaves help to. */
  back: ScreenName
  snapshot: Snapshot
  /** The selected row of the inbox, over the needs-you rows then the recent ones. */
  cursor: number
  /** The selected row's id, so a refresh keeps the selection on the same item. */
  selectedId: number | null
  /** How far detail or activity is scrolled, in lines. */
  scroll: number
  confirm: Confirm | null
  /** Which finding of the open pull request is selected, over its holding findings then the dismissals that are gone. */
  findingCursor: number
  /** The reason typed so far for a finding to dismiss; while it is open every key goes to it. */
  reasonInput: ReasonInput | null
  /** One line of feedback for the last key, shown above the key list. */
  notice: string | null
}

/** What a key asks the runner to do besides redraw. `quit` carries the exit code. */
export type Action =
  | { kind: 'quit'; code: number }
  | { kind: 'refresh' }
  | { kind: 'dismiss'; item: InboxItem }
  | { kind: 'review'; item: InboxItem }
  | { kind: 'dismiss-finding'; target: FindingTarget; reason: string }
  | { kind: 'undismiss-finding'; target: FindingTarget }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'copy'; url: string }
  | { kind: 'open'; url: string }

export type Step = { state: UiState; action?: Action }

const EXIT_QUIT = 0
const EXIT_INTERRUPT = 130
const PAGE = 10
const MAX_SCROLL = 500

export const pullKey = (repo: string, number: number): string => `${repo}#${number}`

export function rowsOf(snapshot: Snapshot): Row[] {
  return [
    ...snapshot.inbox.needsYou.map((item): Row => ({ section: 'needs', item })),
    ...snapshot.inbox.recent.map((item): Row => ({ section: 'recent', item })),
  ]
}

export function selectedRow(state: UiState): Row | undefined {
  return rowsOf(state.snapshot)[state.cursor]
}

/** The pull request of the selected row, when it has a review record with findings to show. */
function selectedPull(
  state: UiState,
): { repo: string; number: number; view: PullView } | undefined {
  const item = selectedRow(state)?.item
  if (item === undefined || item.repo === null || item.number === null) return undefined
  const view = state.snapshot.pulls[pullKey(item.repo, item.number)]
  return view === undefined ? undefined : { repo: item.repo, number: item.number, view }
}

/** The findings the detail screen lets the owner select, in the order they are listed. */
export function findingEntries(state: UiState): FindingEntry[] {
  const findings = selectedPull(state)?.view.findings ?? null
  if (findings === null) return []
  return [
    ...findings.holding.map((f) => ({
      id: f.id,
      title: f.title,
      ref: f.ref,
      dismissed: f.dismissed !== null,
      siblings: f.siblings,
    })),
    ...findings.gone.map((f) => ({
      id: f.id,
      title: f.title,
      ref: f.ref,
      dismissed: true,
      siblings: [],
    })),
  ]
}

export function initialState(snapshot: Snapshot): UiState {
  return withData(
    {
      screen: 'inbox',
      back: 'inbox',
      snapshot,
      cursor: 0,
      selectedId: null,
      scroll: 0,
      confirm: null,
      findingCursor: 0,
      reasonInput: null,
      notice: null,
    },
    snapshot,
  )
}

/**
 * Fresh data in: the selection stays on the same item when it is still there; detail (or help over it) leaves it when
 * its item is gone, with a notice, unless `keepNotice` (the notice already shown is a command's answer, which stays).
 */
export function withData(state: UiState, snapshot: Snapshot, keepNotice = false): UiState {
  const rows = rowsOf(snapshot)
  const found =
    state.selectedId === null ? -1 : rows.findIndex((r) => r.item.id === state.selectedId)
  const cursor = found >= 0 ? found : Math.min(state.cursor, Math.max(0, rows.length - 1))
  const gone = found < 0 && state.selectedId !== null
  const next: UiState = {
    ...state,
    snapshot,
    cursor,
    selectedId: rows[cursor]?.item.id ?? null,
  }
  const entries = findingEntries(next)
  next.findingCursor = clamp(next.findingCursor, 0, Math.max(0, entries.length - 1))
  // A question or a typed reason is about the findings the owner saw: when the record's head moved, they are not those any more.
  const asking =
    next.reasonInput ?? (next.confirm !== null && 'id' in next.confirm ? next.confirm : null)
  if (asking !== null && !gone) {
    const head = next.snapshot.pulls[pullKey(asking.repo, asking.number)]?.findings?.head
    if (head !== asking.head) {
      return {
        ...next,
        confirm: null,
        reasonInput: null,
        notice: keepNotice ? next.notice : 'the findings changed; choose the finding again',
      }
    }
  }
  if (!gone) return next
  // detail, or help opened over a detail, is about the item that is gone: both go back to the inbox
  const onItem = next.screen === 'detail' || (next.screen === 'help' && next.back === 'detail')
  const closed = next.confirm !== null || next.reasonInput !== null || onItem
  return {
    ...next,
    confirm: null,
    reasonInput: null,
    findingCursor: 0,
    screen: next.screen === 'detail' ? 'inbox' : next.screen,
    back: next.screen === 'help' && next.back === 'detail' ? 'inbox' : next.back,
    scroll: next.screen === 'detail' ? 0 : next.scroll,
    notice: closed && !keepNotice ? 'that item is no longer on the list' : next.notice,
  }
}

export function withNotice(state: UiState, notice: string | null): UiState {
  return { ...state, notice }
}

const clamp = (n: number, low: number, high: number): number => Math.max(low, Math.min(high, n))

function moveCursor(state: UiState, by: number): UiState {
  const rows = rowsOf(state.snapshot)
  const cursor = clamp(state.cursor + by, 0, Math.max(0, rows.length - 1))
  return { ...state, cursor, selectedId: rows[cursor]?.item.id ?? null }
}

function scrolled(state: UiState, by: number): UiState {
  const limit =
    state.screen === 'activity' ? Math.max(0, state.snapshot.activity.length - 1) : MAX_SCROLL
  return { ...state, scroll: clamp(state.scroll + by, 0, limit) }
}

const goTo = (state: UiState, screen: ScreenName): UiState => ({ ...state, screen, scroll: 0 })

/** What a key does on the list or on the detail screen, where an item is selected. */
function onItem(state: UiState, key: Key): Step | undefined {
  const row = selectedRow(state)
  if (row === undefined) return undefined
  const { item } = row
  switch (key) {
    case 'd':
      if (row.section !== 'needs') {
        return { state: withNotice(state, 'only an item that needs you can be dismissed') }
      }
      if (item.url === null) {
        return {
          state: withNotice(
            state,
            'this is a notice about PRowlet itself: it clears when the condition clears',
          ),
        }
      }
      return { state: { ...state, confirm: { action: 'dismiss', item } } }
    case 'R':
      if (item.url === null)
        return { state: withNotice(state, 'this item has no pull request to review') }
      return { state: { ...state, confirm: { action: 'review', item } } }
    case 'c':
      if (item.url === null) return { state: withNotice(state, 'this item has no link') }
      return { state, action: { kind: 'copy', url: item.url } }
    case 'o':
      if (item.url === null) return { state: withNotice(state, 'this item has no link') }
      return { state, action: { kind: 'open', url: item.url } }
    default:
      return undefined
  }
}

/** The pull request and finding a question or a typed reason is about. */
const targetOf = ({
  repo,
  number,
  id,
  title,
  head,
  ref,
  siblings,
}: FindingTarget): FindingTarget => ({
  repo,
  number,
  id,
  title,
  head,
  ref,
  siblings,
})

function answer(state: UiState, key: Key, confirm: Confirm): Step {
  const cleared = { ...state, confirm: null }
  if (key === 'y') {
    switch (confirm.action) {
      case 'dismiss':
      case 'review':
        return { state: cleared, action: { kind: confirm.action, item: confirm.item } }
      case 'dismiss-finding':
        return {
          state: cleared,
          action: { kind: 'dismiss-finding', target: targetOf(confirm), reason: confirm.reason },
        }
      case 'undismiss-finding':
        return { state: cleared, action: { kind: 'undismiss-finding', target: targetOf(confirm) } }
    }
  }
  if (key === 'n' || key === 'escape') return { state: withNotice(cleared, 'cancelled') }
  return { state }
}

/** A key while a reason is being typed: text goes in, Enter asks to confirm, Esc cancels. */
function typing(before: UiState, key: Key, input: ReasonInput): Step {
  const state = withNotice(before, null)
  if (key === 'escape') return { state: withNotice({ ...state, reasonInput: null }, 'cancelled') }
  if (key === 'backspace') {
    const text = [...input.text].slice(0, -1).join('')
    return { state: { ...state, reasonInput: { ...input, text } } }
  }
  if (key === 'enter') {
    const reason = input.text.trim()
    if (reason === '')
      return { state: withNotice(state, 'a reason is needed: say why it is not a problem') }
    return {
      state: {
        ...state,
        reasonInput: null,
        confirm: { action: 'dismiss-finding', reason, ...targetOf(input) },
      },
    }
  }
  if ([...key].length !== 1 || [...input.text].length >= REASON_MAX) return { state }
  return { state: { ...state, reasonInput: { ...input, text: `${input.text}${key}` } } }
}

/** The finding keys of the detail screen: choose with [ and ], dismiss with x, undo with u. */
function onFinding(state: UiState, key: Key): Step {
  const entries = findingEntries(state)
  const pull = selectedPull(state)
  const entry = entries[state.findingCursor]
  if (key === '[' || key === ']') {
    const to = clamp(
      state.findingCursor + (key === ']' ? 1 : -1),
      0,
      Math.max(0, entries.length - 1),
    )
    return { state: { ...state, findingCursor: to } }
  }
  if (pull === undefined || entry === undefined) {
    return { state: withNotice(state, 'this pull request has no finding to choose') }
  }
  const target = {
    repo: pull.repo,
    number: pull.number,
    id: entry.id,
    title: entry.title,
    head: pull.view.findings?.head ?? '',
    ref: entry.ref,
    siblings: entry.siblings,
  }
  if (key === 'x') {
    if (entry.dismissed) {
      return { state: withNotice(state, `${entry.id} is already dismissed; u undoes it`) }
    }
    if (!entry.id.startsWith('F')) return { state }
    return { state: { ...state, reasonInput: { ...target, text: '' } } }
  }
  if (!entry.dismissed) return { state: withNotice(state, `${entry.id} is not dismissed`) }
  return { state: { ...state, confirm: { action: 'undismiss-finding', ...target } } }
}

export function reduce(before: UiState, key: Key): Step {
  if (key === 'ctrl-c') return { state: before, action: { kind: 'quit', code: EXIT_INTERRUPT } }
  if (before.confirm !== null) return answer(before, key, before.confirm)
  if (before.reasonInput !== null) return typing(before, key, before.reasonInput)
  const state = withNotice(before, null)

  if (key === 'q') return { state, action: { kind: 'quit', code: EXIT_QUIT } }
  if (key === '?') {
    return state.screen === 'help'
      ? { state: goTo(state, state.back) }
      : { state: { ...goTo(state, 'help'), back: state.screen } }
  }
  if (state.screen === 'help') {
    if (key === 'escape' || key === 'backspace') return { state: goTo(state, state.back) }
    if (key === 'up' || key === 'k') return { state: scrolled(state, -1) }
    if (key === 'down' || key === 'j') return { state: scrolled(state, 1) }
    if (key === 'pageup') return { state: scrolled(state, -PAGE) }
    if (key === 'pagedown') return { state: scrolled(state, PAGE) }
    return { state }
  }

  switch (key) {
    case 'r':
      return { state, action: { kind: 'refresh' } }
    case 'p':
      return {
        state,
        action: { kind: state.snapshot.inbox.health.paused === null ? 'pause' : 'resume' },
      }
    case 'a':
      return { state: { ...goTo(state, 'activity'), back: 'inbox' } }
    case 'escape':
    case 'backspace':
      return { state: state.screen === 'inbox' ? state : goTo(state, 'inbox') }
    case 'up':
    case 'k':
      return { state: state.screen === 'inbox' ? moveCursor(state, -1) : scrolled(state, -1) }
    case 'down':
    case 'j':
      return { state: state.screen === 'inbox' ? moveCursor(state, 1) : scrolled(state, 1) }
    case 'pageup':
      return { state: state.screen === 'inbox' ? moveCursor(state, -PAGE) : scrolled(state, -PAGE) }
    case 'pagedown':
      return { state: state.screen === 'inbox' ? moveCursor(state, PAGE) : scrolled(state, PAGE) }
    case 'enter':
      return state.screen === 'inbox' && selectedRow(state) !== undefined
        ? { state: goTo(state, 'detail') }
        : { state }
    case '[':
    case ']':
    case 'x':
    case 'u':
      return state.screen === 'detail' ? onFinding(state, key) : { state }
    default:
      if (state.screen === 'activity') return { state }
      return onItem(state, key) ?? { state }
  }
}
