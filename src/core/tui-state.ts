// The state of the terminal UI and the one function that changes it for a key press. Pure: a key goes in, the
// next state comes out with, when the key asks for something that touches the machine, an action for the runner
// to carry out. Nothing here reads a clock, a file or the terminal.
//
//   key ──► reduce(state, key) ──► { state, action? }      runner: draws the state, runs the action
//   data ─► withData(state, snapshot)                      runner: after every refresh
//
// Screens: inbox (needs you grouped by reason, reviews running, recent results), dashboard (boxes of figures),
// detail (one pull request), activity (the history), help.

import type { Key } from './tui-keys.js'
import { groupsOf } from './tui-data.js'
import type { DashboardData, Group } from './tui-data.js'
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
  /** What the dashboard and the "reviewing now" lines are made from. */
  dashboard: DashboardData
}

export type ScreenName = 'inbox' | 'dashboard' | 'detail' | 'activity' | 'help'

export type Row = { section: 'needs' | 'recent'; item: InboxItem }

/** A line the inbox cursor can stand on: a group's header, or one item. */
export type Entry = { kind: 'group'; group: Group; open: boolean } | { kind: 'row'; row: Row }

export type Confirm = { action: 'dismiss' | 'review'; item: InboxItem }

export type UiState = {
  screen: ScreenName
  /** Where Esc leaves help to. */
  back: ScreenName
  snapshot: Snapshot
  /** The selected line of the inbox, over `entriesOf`. */
  cursor: number
  /** The selected item's id, so a refresh keeps the selection on the same item; null on a group header. */
  selectedId: number | null
  /** The selected group's id when the cursor is on a header. */
  selectedGroup: string | null
  /** The groups that are open (their items listed). */
  open: readonly string[]
  /** How far detail or activity is scrolled, in lines. */
  scroll: number
  confirm: Confirm | null
  /** One line of feedback for the last key, shown above the key list. */
  notice: string | null
}

/** What a key asks the runner to do besides redraw. `quit` carries the exit code. */
export type Action =
  | { kind: 'quit'; code: number }
  | { kind: 'refresh' }
  | { kind: 'dismiss'; item: InboxItem }
  | { kind: 'review'; item: InboxItem }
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

/** Every item row, in the order the inbox lists them: the groups' items, then the recent results. */
export function rowsOf(snapshot: Snapshot): Row[] {
  return [
    ...groupsOf(snapshot.inbox.needsYou).flatMap((g) =>
      g.items.map((item): Row => ({ section: 'needs', item })),
    ),
    ...snapshot.inbox.recent.map((item): Row => ({ section: 'recent', item })),
  ]
}

/** The lines the cursor can stand on: each group's header, the items of the open groups, then the recent results. */
export function entriesOf(snapshot: Snapshot, open: readonly string[]): Entry[] {
  return [
    ...groupsOf(snapshot.inbox.needsYou).flatMap((group): Entry[] => {
      const isOpen = open.includes(group.id)
      return [
        { kind: 'group', group, open: isOpen },
        ...(isOpen
          ? group.items.map((item): Entry => ({ kind: 'row', row: { section: 'needs', item } }))
          : []),
      ]
    }),
    ...snapshot.inbox.recent.map((item): Entry => ({
      kind: 'row',
      row: { section: 'recent', item },
    })),
  ]
}

export function selectedEntry(state: UiState): Entry | undefined {
  return entriesOf(state.snapshot, state.open)[state.cursor]
}

/** The selected item's row; undefined when nothing is selected or the cursor is on a group header. */
export function selectedRow(state: UiState): Row | undefined {
  const entry = selectedEntry(state)
  return entry?.kind === 'row' ? entry.row : undefined
}

const selection = (entry: Entry | undefined): Pick<UiState, 'selectedId' | 'selectedGroup'> => ({
  selectedId: entry?.kind === 'row' ? entry.row.item.id : null,
  selectedGroup: entry?.kind === 'group' ? entry.group.id : null,
})

/**
 * Every group starts open, so what needs you is all in view at once. The board this screen follows starts its groups
 * folded; that difference is deliberate.
 */
export function initialState(snapshot: Snapshot): UiState {
  const open = groupsOf(snapshot.inbox.needsYou).map((g) => g.id)
  const entries = entriesOf(snapshot, open)
  // the cursor starts on the first item, the way the list always opened
  const cursor = Math.max(
    0,
    entries.findIndex((e) => e.kind === 'row'),
  )
  return {
    screen: 'inbox',
    back: 'inbox',
    snapshot,
    cursor,
    ...selection(entries[cursor]),
    open,
    scroll: 0,
    confirm: null,
    notice: null,
  }
}

/**
 * The open groups after a refresh: a group that was not in the previous snapshot opens like a new one, and a group
 * that vanished leaves the list, so one that empties and comes back is open again. The rest keep their state.
 */
function openAfter(state: UiState, snapshot: Snapshot): string[] {
  const before = new Set(groupsOf(state.snapshot.inbox.needsYou).map((g) => g.id))
  const now = groupsOf(snapshot.inbox.needsYou).map((g) => g.id)
  return now.filter((id) => (before.has(id) ? state.open.includes(id) : true))
}

/**
 * Fresh data in: the selection stays on the same item when it is still there; detail (or help over it) leaves it when
 * its item is gone, with a notice, unless `keepNotice` (the notice already shown is a command's answer, which stays).
 */
export function withData(prior: UiState, snapshot: Snapshot, keepNotice = false): UiState {
  const open = openAfter(prior, snapshot)
  const state: UiState = { ...prior, open }
  const entries = entriesOf(snapshot, state.open)
  const found = entries.findIndex((e) =>
    state.selectedId !== null
      ? e.kind === 'row' && e.row.item.id === state.selectedId
      : state.selectedGroup !== null && e.kind === 'group' && e.group.id === state.selectedGroup,
  )
  const cursor = found >= 0 ? found : Math.min(state.cursor, Math.max(0, entries.length - 1))
  const gone = found < 0 && state.selectedId !== null
  const next: UiState = { ...state, snapshot, cursor, ...selection(entries[cursor]) }
  if (!gone) return next
  // detail, or help opened over a detail, is about the item that is gone: both go back to the inbox
  const onItem = next.screen === 'detail' || (next.screen === 'help' && next.back === 'detail')
  const closed = next.confirm !== null || onItem
  return {
    ...next,
    confirm: null,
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
  const entries = entriesOf(state.snapshot, state.open)
  const cursor = clamp(state.cursor + by, 0, Math.max(0, entries.length - 1))
  return { ...state, cursor, ...selection(entries[cursor]) }
}

/** Opens or folds a group; the cursor goes to its header, so it never stands on a line that disappeared. */
function toggleGroup(state: UiState, id: string): UiState {
  const open = state.open.includes(id) ? state.open.filter((o) => o !== id) : [...state.open, id]
  const entries = entriesOf(state.snapshot, open)
  const cursor = Math.max(
    0,
    entries.findIndex((e) => e.kind === 'group' && e.group.id === id),
  )
  return { ...state, open, cursor, ...selection(entries[cursor]) }
}

function scrolled(state: UiState, by: number): UiState {
  const limit =
    state.screen === 'activity' ? Math.max(0, state.snapshot.activity.length - 1) : MAX_SCROLL
  return { ...state, scroll: clamp(state.scroll + by, 0, limit) }
}

/** The id of the group that holds an item of the needs-you list. */
function groupOfRow(state: UiState, itemId: number): string | undefined {
  return groupsOf(state.snapshot.inbox.needsYou).find((g) => g.items.some((i) => i.id === itemId))
    ?.id
}

const goTo = (state: UiState, screen: ScreenName): UiState => ({ ...state, screen, scroll: 0 })

const ITEM_KEYS: readonly Key[] = ['d', 'R', 'c', 'o']

/** What a key does on the list or on the detail screen, where an item is selected. */
function onItem(state: UiState, key: Key): Step | undefined {
  const row = selectedRow(state)
  if (row === undefined) {
    // a group header is not a pull request: these keys have nothing to act on
    return ITEM_KEYS.includes(key) && selectedEntry(state)?.kind === 'group'
      ? { state: withNotice(state, 'choose a pull request first') }
      : undefined
  }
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

function answer(state: UiState, key: Key, confirm: Confirm): Step {
  const cleared = { ...state, confirm: null }
  if (key === 'y') return { state: cleared, action: { kind: confirm.action, item: confirm.item } }
  if (key === 'n' || key === 'escape') return { state: withNotice(cleared, 'cancelled') }
  return { state }
}

export function reduce(before: UiState, key: Key): Step {
  if (key === 'ctrl-c') return { state: before, action: { kind: 'quit', code: EXIT_INTERRUPT } }
  if (before.confirm !== null) return answer(before, key, before.confirm)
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
    case 't':
      return { state: goTo(state, state.screen === 'dashboard' ? 'inbox' : 'dashboard') }
    case ' ': {
      if (state.screen !== 'inbox') return { state }
      const entry = selectedEntry(state)
      if (entry === undefined) return { state }
      const id =
        entry.kind === 'group'
          ? entry.group.id
          : entry.row.section === 'needs'
            ? groupOfRow(state, entry.row.item.id)
            : undefined
      return id === undefined ? { state } : { state: toggleGroup(state, id) }
    }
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
    case 'enter': {
      if (state.screen !== 'inbox') return { state }
      const entry = selectedEntry(state)
      if (entry?.kind === 'group') return { state: toggleGroup(state, entry.group.id) }
      return entry === undefined ? { state } : { state: goTo(state, 'detail') }
    }
    default:
      if (state.screen === 'activity' || state.screen === 'dashboard') return { state }
      return onItem(state, key) ?? { state }
  }
}
