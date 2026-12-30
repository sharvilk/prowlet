// The PRowlet window's shell: connects the page to the local API (read-only apart from its actions) and to the pure
// functions in render.js (which screen an address names, what to announce, the banner, the stale-reply counter). It
// shows one screen at a time. While the window is visible it asks the service every 2 seconds whether anything changed
// (a cheap poll that also carries the status bar's figures) and reads the screen's documents again only when something
// did, or after 10 seconds at the latest. Around the screen it keeps
// the frame drawn from the same inbox reply: the owl and tab bar, the sidebar's lists and the status bar. It changes
// nothing by itself: the only writes are the buttons (pause, resume, review again, dismiss, post the draft, dismiss a
// finding with or without keeping its reason as a note, undo a dismissal, remove a note, and the Memory page's one
// field that keeps a note), each behind a confirmation dialog that names what will happen (the field that keeps a note
// is its own confirmation), each one request to the service's own endpoint, built from the button's checked data. Copy link and the pull request's tabs write nothing: they only use the
// clipboard and redraw the screen. The Ask tab (its own block below) also asks and cancels a question, without a
// dialog: a question only writes a row in PRowlet's own database.
//
// Signing in: `prowlet open` starts the browser on a launcher file that posts the one-time code to /open, and the
// service answers with the session cookie and a redirect to this page, so a window opened that way never sees the
// code. A pasted address (`prowlet open --print`) carries it as `#c=<code>`: the page removes it from the address and
// posts it to /open itself, as a form, which the service accepts only as a top-level navigation. The same happens when
// such an address is pasted into a tab that is already open (only the fragment changes).
import {
  actionOutcome,
  actionRequest,
  answerElsewhere,
  bannerView,
  setConnectionLost,
  outcomeKind,
  bannerText,
  confirmView,
  countWords,
  NeedsOpen,
  answeredBadly,
  copyFindings,
  copyLink,
  copyTarget,
  canSelectTab,
  cannotReadView,
  charCount,
  checkAnswers,
  claimReload,
  closeTab,
  FULL_READ_MS,
  FETCH_TIMEOUT_MS,
  fetchJson,
  copiedText,
  findingsToCopy,
  fitTabs,
  frameErrorView,
  hashAction,
  holdWords,
  holdsReload,
  loadedScreen,
  isPaletteKey,
  isPaletteShortcut,
  newActionGate,
  newNavigationFocus,
  newPoll,
  newRefreshState,
  newRequestCounter,
  newScrollMemory,
  newSignInRetry,
  nextTab,
  nothingShown,
  COMMANDS,
  SEEN_ENTRY,
  setServiceRunning,
  signedOutView,
  openTab,
  owlMenuView,
  owlWords,
  noticeLifetime,
  parseAction,
  parseClose,
  parseRoute,
  parseTab,
  reasonKey,
  PULSE_MS,
  PULSE_TIMEOUT_MS,
  pulseApp,
  pulseFailed,
  pulseSucceeded,
  readFailed,
  readPulse,
  readSucceeded,
  refreshFailed,
  refreshSucceeded,
  sideCounts,
  sidebarView,
  setShownZone,
  signatureOf,
  statusBarView,
  tabAfterLoad,
  takeLeft,
  tabBarView,
  tabRef,
  toDom,
  topActionsView,
  scrollKey,
} from './render.js'
import { icon } from './icons.js'
import { owl as owlDrawing, owlState } from './owl.js'
import { pullView } from './pull.js'
import {
  activityView,
  chooseActivityChip,
  movePalette,
  newActivityUi,
  PALETTE_HINTS,
  paletteResults,
  paletteView,
  paletteWords,
  runItem,
  settingsView,
  usageView,
} from './screens.js'
import { memoryIndexView, memoryRepoView, noteCount, noteOver } from './memory.js'
import { chooseList, homeView, newHomeUi, setMenu, toggleGroup } from './home.js'
import {
  chooseChip,
  clickedRowId,
  finishedView,
  backlogView,
  groupPageView,
  keyAction,
  needsYouView,
  newListsUi,
  selectedRow,
  selectionWords,
  selectRow,
  settleUi,
  toggleFold,
  visibleRows,
} from './lists.js'
import {
  ASK_POLL_MS,
  MAY_BE_TAKEN,
  POLL_FAILED,
  STARTERS,
  announcements,
  askAgainDraft,
  askApiPath,
  askPanel,
  askSide,
  askRefusal,
  askRefused,
  askRequest,
  askSent,
  canSend,
  cancelRefusal,
  cancelRequest,
  findingCardIndex,
  mergeTurns,
  leaveAsk,
  newAskState,
  overWords,
  pendingTurn,
  readAskReply,
  settleSend,
  takeAsk,
} from './ask.js'

// the menu bar exists on macOS only
const NEEDS_OPEN = `This window needs a new link. ${
  /^mac/i.test(window.navigator.platform)
    ? 'Choose "Open PRowlet" in the owl\'s menu, or run'
    : 'Run'
} "prowlet open" in a terminal.`
const COPIED_LIFETIME_MS = 5000
const ANOTHER_RUNNING = 'Another action is still running.'
const VIEWS = {
  home: (doc, now) => homeView(doc, now, homeUi),
  activity: (doc, now) => activityView(doc, now, activityUi, lastInbox),
  usage: (doc, now) => usageView(doc, now, lastInbox),
  settings: (doc) => settingsView(doc),
  memory: (doc, now, route) =>
    route.repo === undefined ? memoryIndexView(doc) : memoryRepoView(doc, now, { noteDraft }),
  pull: (doc, now) =>
    pullView(doc, now, tab, askStates.get(askKey(doc.repo, doc.number)), lastInbox),
  needs: (doc, now) => needsYouView(doc, now, listsUi),
  group: (doc, now) => groupPageView(doc, now, listsUi),
  finished: (doc, now, route) => finishedView(doc, now, listsUi, route),
  backlog: (doc, now) => backlogView(doc, now, listsUi, lastInbox?.health ?? null),
}
const LIST_SCREENS = ['needs', 'group', 'finished', 'backlog']

const screen = document.getElementById('screen')
const live = document.getElementById('live')
const banner = document.getElementById('banner')
const notice = document.getElementById('notice')
const dialog = document.getElementById('confirm')
const tabbar = document.getElementById('tabbar')
const sideLists = document.getElementById('side-lists')
const side = document.getElementById('side')
const listsToggle = document.getElementById('lists-toggle')
const statusbar = document.getElementById('statusbar')
const copyField = document.getElementById('copy-field')
const topActions = document.getElementById('top-actions')
const owl = document.getElementById('owl')
const owlStage = owl.querySelector('.owl-slot')
const owlButton = owl.querySelector('summary')
const owlPanel = owl.querySelector('.owl-panel')
const owlCount = document.getElementById('owl-count')
const pageSlot = document.getElementById('page-slot')
const refreshButton = document.getElementById('refresh')
// the drawings in the frame that never change
refreshButton.append(toDom(document, icon('refresh', 16)))
document.getElementById('search').prepend(toDom(document, icon('search', 15)))
for (const link of document.querySelectorAll('#side nav[aria-label="Screens"] a'))
  link.prepend(toDom(document, icon(link.dataset.screen)))
const owlWord = document.getElementById('owl-word')
const searchButton = document.getElementById('search')
const gate = newActionGate()
const requests = newRequestCounter()
const navigation = newNavigationFocus()
let timer = null
let signedIn = true
let shown = null
let frameShown = null
let lastInbox = null
// What the page before a reload for a new version handed over; empty on every other load.
const handed = takeLeft(() => window.sessionStorage)
// The pull requests opened as tabs; kept for the life of the page and handed over when it reloads for a new version.
let tabs = handed.tabs
let tab = 'detail'
// The inner tab the page before a reload had on show, for the first load of that same address.
let arriving = { hash: location.hash, tab: handed.tab }
// Home's list on show and the groups opened; kept for the life of the page only.
let homeUi = newHomeUi()
// The list screens' chips, selected row and open menu; reset whenever the address changes, kept for the life of the page only.
let listsUi = newListsUi(null)
// Activity's chips; reset whenever the address changes, kept for the life of the page only.
let activityUi = newActivityUi()
let last = null
// What the owner has typed into the Memory page's field for a new note; it survives a redraw and a refusal, and is
// cleared when the note is kept or the owner goes to another screen.
let noteDraft = ''
let state = newRefreshState()
// Where each address was scrolled to, the address the screen on the page is for, and the scroll to restore at the first draw of the next one.
const scrolls = newScrollMemory()
let drawnHash = null
let restore = null
// the page puts the scroll back itself: the browser's own restoring would move the screen being left before it is noted
history.scrollRestoration = 'manual'
// What the cheap poll and the full reads have told the page: the store's change mark, when each last worked, and the health block the status bar shows.
let poll = newPoll()
let health = null
let statusShown = null

// The version of PRowlet this page was read from (the first one a pulse names) and the latest one a pulse named.
let pageVersion = null
let serviceVersion = null

function noteVersion(body) {
  const version = pulseApp(body)
  if (version === null) return
  pageVersion ??= version
  serviceVersion = version
}

/**
 * Reloads the page at its address when the service runs another version, with the open tabs and what was typed and not
 * sent. Not while that would interrupt something: then a later tick does it.
 */
function takeNewPage() {
  if (serviceVersion === pageVersion) return false
  const field = document.activeElement
  const held = holdsReload({
    note: noteDraft,
    typing:
      field instanceof window.HTMLTextAreaElement || field instanceof window.HTMLInputElement
        ? field.value
        : '',
    asks: [...askStates.values()],
    dialog: document.querySelector('dialog[open]') !== null,
    menu: listsOpen() || screen.querySelector('details.row-menu[open]') !== null,
    message: !notice.hidden || !copyField.hidden,
    busy: gate.busy(),
  })
  if (held) return false
  const left = {
    tabs,
    tab,
    reasons: [...keptReasons],
    asks: [...askStates]
      .map(([key, ask]) => [key, leaveAsk(ask)])
      .filter(([, ask]) => ask !== null),
  }
  if (!claimReload(() => window.sessionStorage, serviceVersion, Date.now(), left)) return false
  location.reload()
  return true
}

/** What decides whether the screen must be drawn again: its data, the minute, the tab and what the page remembers. */
const screenSignature = (data, now) =>
  `${signatureOf(data, now)}|${lastInbox === null ? '' : holdWords(lastInbox.health)}|${tab}|${JSON.stringify(homeUi)}|${JSON.stringify(listsUi)}|${JSON.stringify(activityUi)}|${JSON.stringify(lastInbox?.health?.usageLimit ?? null)}|${JSON.stringify(lastInbox?.home.kpis.today ?? null)}|${JSON.stringify(lastInbox?.home.chart ?? null)}`

/** One action's request: a fixed JSON body, the session cookie, nothing else from the page. */
async function post(path, body, { timeoutMs } = {}) {
  const reply = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body,
    ...(timeoutMs === undefined ? {} : { signal: window.AbortSignal.timeout(timeoutMs) }),
  })
  const parsed = await reply.json().catch(() => null)
  return { status: reply.status, body: parsed }
}

/** The screen's data and the inbox the frame is drawn from (one request on Home, where they are the same). */
async function load(route) {
  if (route.name === 'home') {
    const inbox = await api(route.api)
    return [inbox, inbox]
  }
  const [own, inbox] = await Promise.allSettled([api(route.api), api('/api/inbox')])
  const refused = [own, inbox].find((r) => r.status === 'rejected' && r.reason instanceof NeedsOpen)
  if (refused !== undefined) throw refused.reason
  if (own.status === 'rejected') throw own.reason
  return [own.value, inbox.status === 'fulfilled' ? inbox.value : null]
}

const api = (path, options) => fetchJson(fetch, path, options)

/** Removes the code from the address, then posts it to the service as a form; the page is replaced by the answer. */
function signIn(code) {
  history.replaceState(null, '', location.pathname + location.search)
  const form = document.createElement('form')
  form.method = 'post'
  form.action = '/open'
  const field = document.createElement('input')
  field.type = 'hidden'
  field.name = 'code'
  field.value = code
  form.append(field)
  document.body.append(form)
  form.submit()
}

/** Scrolls the side menu, never the page, until the current screen's row is in it. */
function showCurrentRow() {
  const row = side.querySelector('[aria-current="page"]')
  if (row === null) return
  const menu = side.getBoundingClientRect()
  const at = row.getBoundingClientRect()
  if (at.top < menu.top) side.scrollTop -= menu.top - at.top
  else if (at.bottom > menu.bottom) side.scrollTop += at.bottom - menu.bottom
}

function markNav(name) {
  for (const link of document.querySelectorAll('#side nav[aria-label="Screens"] a')) {
    if (link.dataset.screen === name) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
}

/** Whether this is the add-a-note button and the field has nothing to keep: over its limit, empty or only spaces. */
const noteButtonOff = (button) =>
  button.dataset.action === 'add-note' && (noteOver(noteDraft) || noteDraft.trim() === '')

/** Buttons that change something are off while a request is in flight. */
function markBusy() {
  const busy = gate.busy()
  screen.toggleAttribute('aria-busy', busy)
  for (const button of document.querySelectorAll('main button[data-action], #top-actions button'))
    button.disabled = busy || noteButtonOff(button)
}

/** Puts focus back on the element with this key, or on the screen's title when a redraw removed it. */
function focusKey(key) {
  const target =
    key === undefined ? null : document.querySelector(`[data-key="${CSS.escape(key)}"]`)
  giveBack(target ?? document.getElementById('title'))
}

/**
 * Gives focus back after the page drew something again. The reader did not ask for this focus, and the thing that holds
 * it may be far up the page by now, so it never scrolls.
 */
const giveBack = (element) => element?.focus({ preventScroll: true })

/** Where the owner is in a text field: the caret or selection with its direction, and how far the field is scrolled. */
function fieldPlace(element) {
  if (!(
    element instanceof window.HTMLTextAreaElement || element instanceof window.HTMLInputElement
  ))
    return null
  return {
    start: element.selectionStart,
    end: element.selectionEnd,
    direction: element.selectionDirection ?? 'none',
    top: element.scrollTop,
    left: element.scrollLeft,
  }
}

/** Puts a field's caret, selection and scroll back after a redraw made it anew; a field that cannot hold a selection is left. */
function placeField(element, place) {
  if (place === null || place === undefined) return
  if (!(
    element instanceof window.HTMLTextAreaElement || element instanceof window.HTMLInputElement
  ))
    return
  try {
    element.setSelectionRange(place.start, place.end, place.direction)
  } catch {
    // an input type that holds no selection
  }
  element.scrollTop = place.top
  element.scrollLeft = place.left
}

/**
 * Lets the side column stay in view while the page scrolls, where it stands beside the main column and, with its folds
 * closed, is no higher than what is left of the page under a pull request's tabs; a higher one goes with the page. It
 * never scrolls by itself, and a list the reader opens in it does not send it away: what is below the foot of the
 * window comes into view as the page reaches its end.
 *
 *   held: where a click on a fold found the column, from the top of the two columns. Near the end of the page a column
 *   that grows would be pushed up; the row is made long enough instead, so the page grows below it.
 */
let held = null
function fitSide() {
  const columns = screen.querySelector('.columns')
  const side = screen.querySelector('.column-side')
  const main = screen.querySelector('.column-main')
  if (side === null || main === null) return
  const stuck = screen.querySelector('.pr-tabrow')?.offsetHeight ?? 0
  const opened = [...side.querySelectorAll('details[open]')].reduce(
    (sum, fold) => sum + fold.offsetHeight - fold.querySelector('summary').offsetHeight,
    0,
  )
  const stays =
    side.offsetLeft > main.offsetLeft &&
    side.offsetHeight - opened + stuck <= screen.clientHeight - 8
  side.classList.toggle('stays', stays)
  side.style.top = stays ? `${stuck}px` : ''
  columns.style.gridTemplateRows =
    stays && held !== null ? `minmax(${held + side.offsetHeight}px, auto)` : ''
}
// before the fold opens or closes, so that the column is measured where the reader sees it
screen.addEventListener(
  'click',
  (event) => {
    const summary = event.target instanceof window.Element && event.target.closest('summary')
    const side = summary ? summary.closest('.column-side') : null
    if (side === null) return
    held = side.getBoundingClientRect().top - side.parentElement.getBoundingClientRect().top
  },
  true,
)
window.addEventListener('resize', () => {
  held = null
})
/**
 * Tells the style sheet how much of the page's top and foot is covered by what sticks there (table headings, a pull
 * request's tabs, the Ask tab's writing field), so that what the keyboard reaches is scrolled clear of it.
 */
function fitStuck() {
  const height = (selector) =>
    Math.max(
      0,
      ...[...screen.querySelectorAll(selector)]
        .filter((element) => window.getComputedStyle(element).position === 'sticky')
        .map((element) => element.offsetHeight),
    )
  screen.style.setProperty('--stuck-top', `${height('.pr-tabrow, thead, thead th')}px`)
  screen.style.setProperty('--stuck-foot', `${height('.ask-foot')}px`)
}

// what a screen holds changes its height without a redraw (a fold opened, a window resized, a longer question typed)
const sideWatch = new window.ResizeObserver(() => {
  fitSide()
  fitStuck()
})
function watchSide() {
  sideWatch.disconnect()
  sideWatch.observe(screen)
  for (const part of screen.querySelectorAll('.column-side, .ask-foot')) sideWatch.observe(part)
  fitSide()
  fitStuck()
}

/** Marks a preview that does not fit under the top of the page, so that it says where the rest is. */
function fitPreview() {
  const preview = screen.querySelector('.preview')
  if (preview === null) return
  preview.classList.remove('is-cut')
  const body = preview.querySelector('.pv-body')
  if (body !== null && body.scrollHeight > body.clientHeight + 1) preview.classList.add('is-cut')
}

/** The room the scrollbars of `main` and of the side menu keep, for what stands beside them to stay where it is. */
function fitGutter() {
  for (const [name, part] of [
    ['--gutter', screen],
    ['--side-gutter', side],
  ])
    document.documentElement.style.setProperty(name, `${part.offsetWidth - part.clientWidth}px`)
}

/** Which sections of the screen (`data-section`) are open: a redraw makes them anew, closed as they are first drawn. */
const foldStates = () =>
  [...screen.querySelectorAll('[data-section]')].map((e) => [e.dataset.section, e.open])

function placeFolds(states) {
  for (const [name, open] of states) {
    const found = screen.querySelector(`[data-section="${CSS.escape(name)}"]`)
    if (found !== null) found.open = open
  }
}

/** Parts that stand still while the page scrolls, or stand beside what is read: none of them tells where the reader is. */
const NOT_READ = '.column-side, thead, .pr-tabrow, .ask-foot'

/**
 * What the reader has at the top of the view: the first rows and cards there that a redraw draws again under the same
 * key, and where they stand; other keyed things only where there is no such row. Empty at the very top of a page, where
 * news is meant to push in, and on the Ask tab, which keeps its own place.
 */
function readingPlace() {
  if (screen.scrollTop === 0 || screen.querySelector('#ask-input') !== null) return []
  const view = screen.getBoundingClientRect()
  const from = view.top + (parseFloat(window.getComputedStyle(screen).scrollPaddingTop) || 0)
  const rows = new Map()
  const others = []
  for (const one of screen.querySelectorAll('[data-key]')) {
    const { top, height } = one.getBoundingClientRect()
    if (height === 0 || top < from || top > view.bottom || one.closest(NOT_READ) !== null) continue
    const row = one.closest('tr, article')
    if (row === null) others.push({ key: one.dataset.key, top })
    else if (!rows.has(row)) rows.set(row, { key: one.dataset.key, top })
    if (rows.size === 8) break
  }
  return rows.size > 0 ? [...rows.values()] : others.slice(0, 8)
}

/**
 * Puts what was read back where it stood, so that a row added or taken away above it moves nothing. The first that is
 * still there decides, unless it alone has moved: then that row went to another place, and the page does not follow it.
 */
function holdReading(seen) {
  const moves = seen.flatMap(({ key, top }) => {
    const box = screen.querySelector(`[data-key="${CSS.escape(key)}"]`)?.getBoundingClientRect()
    return box === undefined || box.height === 0 ? [] : [box.top - top]
  })
  const shared = moves.find((move, i) => moves.some((m, at) => at !== i && Math.abs(m - move) < 1))
  const by = shared ?? moves[0] ?? 0
  // less than half a pixel is rounding, which would add up over many redraws
  if (Math.abs(by) > 0.5) screen.scrollTop += by
}

function show(nodes, { moveFocus }) {
  const focused = document.activeElement
  const inside =
    focused instanceof HTMLElement && (screen.contains(focused) || pageSlot.contains(focused))
  const key = inside ? focused.dataset.key : undefined
  const place = inside ? fieldPlace(focused) : null
  const scrolled = askScroll()
  // a live update never moves the page, nor what is read on it when a row comes in above
  const top = screen.scrollTop
  const reading = moveFocus ? [] : readingPlace()
  const folds = moveFocus ? [] : foldStates()
  const elements = nodes.map((node) => toDom(document, node))
  // a screen's title is its first node: the top bar shows it, beside the search and Pause
  const head = elements[0]?.classList?.contains('page-head') ? elements.shift() : null
  pageSlot.replaceChildren(...(head === null ? [] : [head]))
  if (!moveFocus && sameAskTab(elements)) {
    const wanted = document.createElement('div')
    wanted.append(...elements)
    morphChildren(screen, wanted)
    const input = screen.querySelector('#ask-input')
    if (input.value !== askState().draft) input.value = askState().draft
  } else screen.replaceChildren(...elements)
  // an open section and a held side column make the page longer, so they come before the place
  placeFolds(folds)
  watchSide()
  if (!moveFocus) screen.scrollTop = top
  holdReading(reading)
  placeAskScroll(scrolled)
  const placed = screen.scrollTop
  fitPreview()
  markBusy()
  if (moveFocus) {
    document.getElementById('title')?.focus()
  } else if (key !== undefined && !(focused.isConnected && document.activeElement === focused)) {
    const selector = `[data-key="${CSS.escape(key)}"]`
    const again = screen.querySelector(selector) ?? pageSlot.querySelector(selector)
    // a button that redraws itself away (Show all) hands focus to the heading, not to the page's body
    giveBack(again ?? document.getElementById('title'))
    placeField(again, place)
    // whatever the focus or the field did, the page is where it was put
    screen.scrollTop = placed
  }
}

/** Draws a part of the frame again; focus that was inside it goes back to the same key, else to `fallback`. */
function redraw(container, nodes, fallback) {
  const focused = document.activeElement
  const inside = focused instanceof HTMLElement && container.contains(focused)
  const key = inside ? focused.dataset.key : undefined
  const place = inside ? fieldPlace(focused) : null
  container.replaceChildren(...nodes.map((node) => toDom(document, node)))
  if (key === undefined) return
  const target = container.querySelector(`[data-key="${CSS.escape(key)}"]`)
  giveBack(target ?? fallback())
  placeField(target, place)
}

/** Room the "more" button takes: across the narrow window's row, and down the side menu. */
const MORE_WIDE = 92
const MORE_TALL = 24
/** The height the open pull requests may take in the side menu: more in a tall window, a few rows in a low one. */
const tabRoom = () => Math.max(100, Math.min(260, Math.round(window.innerHeight * 0.26)))

/**
 * Shows only whole tabs: when the open ones do not fit (down the side menu, or across it in a narrow window), the ones
 * that do (the selected one, then the rest in order) stay and a "more" button says how many are not shown; it opens the
 * palette, which lists them.
 */
function fitTabBar() {
  tabbar.querySelector('.tab-more')?.remove()
  const items = [...tabbar.querySelectorAll('.tab')]
  for (const item of items) {
    item.hidden = false
    item.classList.remove('shrink')
  }
  if (items.length < 2) return
  const across = narrow.matches
  const sizes = items.map((item) => item.getBoundingClientRect()[across ? 'width' : 'height'])
  const active = items.findIndex((item) => item.classList.contains('on'))
  // the empty first entry stands for what `fitTabs` always keeps
  const fits = fitTabs(
    [0, ...sizes],
    across ? tabbar.clientWidth : tabRoom(),
    active + 1,
    across ? MORE_WIDE : MORE_TALL,
  ).slice(1)
  const hidden = fits.filter((f) => !f).length
  if (hidden === 0) return
  items.forEach((item, i) => {
    item.hidden = !fits[i]
  })
  const more = document.createElement('button')
  more.type = 'button'
  more.className = 'tab-more'
  more.dataset.key = 'tab-more'
  more.title = 'More open pages: the command palette lists them'
  more.textContent = `${hidden} more`
  tabbar.append(more)
  // the open tab and the button may still be wider than the row: the open tab gives way, keeping its number
  items[active]?.classList.add('shrink')
}

/** On a narrow window the sidebar's lists are behind a button and open over the page. */
const narrow = window.matchMedia('(max-width: 899px)')
const listsOpen = () => side.classList.contains('lists-open')

function setLists(open) {
  side.classList.toggle('lists-open', open)
  listsToggle.setAttribute('aria-expanded', String(open))
}

/** Closes the lists and gives focus back to their button. */
function dismissLists() {
  setLists(false)
  listsToggle.focus()
}

/** How many pull requests need the owner, on the button, so it is seen with the lists closed. */
function drawListsCount(inbox) {
  const count = inbox === null ? 0 : sideCounts(inbox).needsYou
  const words = count === 0 ? '' : `${count}${inbox.truncated ? '+' : ''}`
  document.getElementById('lists-count').textContent = words
  const verb = words === '1' ? 'needs' : 'need'
  document.getElementById('lists-count-words').textContent =
    words === '' ? '' : `, ${words} ${verb} you`
  owlCount.textContent = words
  owlCount.hidden = words === ''
}

listsToggle.addEventListener('click', () => {
  if (listsOpen()) return setLists(false)
  setLists(true)
  fitRepoNames()
  ;(sideLists.querySelector('a') ?? sideLists).focus()
})
// a choice closes them; one that names the screen already shown moves nothing, so focus goes back to the button
sideLists.addEventListener('click', (event) => {
  const link = event.target instanceof window.Element ? event.target.closest('a') : null
  if (link === null || !listsOpen()) return
  if (link.hash === location.hash) dismissLists()
  else setLists(false)
})
// A name selected by hand is copied on one line, whatever parts it is drawn in.
document.addEventListener('copy', (event) => {
  const selection = window.getSelection()
  if (selection === null || selection.isCollapsed || event.clipboardData === null) return
  const names = [
    ...new Set([...document.querySelectorAll('.rname')].map((part) => part.parentElement)),
  ].filter((name) => selection.containsNode(name, true))
  const within = selection.getRangeAt(0).commonAncestorContainer
  const plain = selection.toString()
  const text = copiedText(
    plain,
    names.map((name) => name.innerText),
    names.some((name) => name.contains(within)),
  )
  if (text === plain) return
  event.clipboardData.setData('text/plain', text)
  event.preventDefault()
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !listsOpen()) return
  if (document.querySelector('dialog[open]') !== null) return
  event.preventDefault()
  dismissLists()
})
document.addEventListener('click', (event) => {
  if (!listsOpen() || !(event.target instanceof window.Node)) return
  if (sideLists.contains(event.target) || listsToggle.contains(event.target)) return
  const held =
    sideLists.contains(document.activeElement) || document.activeElement === document.body
  if (held) dismissLists()
  else setLists(false)
})
// Tab out of them closes them too
side.addEventListener('focusout', (event) => {
  const to = event.relatedTarget
  if (!(to instanceof window.Node) || sideLists.contains(to) || to === listsToggle) return
  setLists(false)
})
window.addEventListener('hashchange', () => setLists(false))
// the browser may drop focus from a list link a narrow window hides before the change is told, so it is remembered
let lastFocused = null
document.addEventListener('focusin', (event) => {
  lastFocused = event.target
})
narrow.addEventListener('change', () => {
  setLists(false)
  const lost =
    document.activeElement === document.body || sideLists.contains(document.activeElement)
  if (narrow.matches && lost && sideLists.contains(lastFocused)) giveBack(listsToggle)
})

let owlDrawn = ''

/** How much of the ring is lit while a review runs: its minutes so far, out of an hour. */
function ringValue(state, inbox) {
  const since = inbox?.health.reviewingSince
  if ((state !== 'reviewing' && state !== 'needs-reviewing') || !since) return null
  return (Date.now() - Date.parse(since)) / 3_600_000
}

/** The owl in the corner, the word beside it, its menu and the line on top; the face is drawn again only when it changed. */
function drawOwl(inbox, unreachable = false) {
  owl.dataset.state = owlState(inbox)
  owlWord.textContent = owlWords(inbox, unreachable)
  const state = owl.dataset.state
  document.body.dataset.owl = state
  owlButton.setAttribute('aria-label', `PRowlet: ${owlWord.textContent}. What the owl means`)
  const value = ringValue(state, inbox)
  const key = `${state} ${value === null ? '' : Math.floor(value * 60)}`
  if (key === owlDrawn) return
  owlDrawn = key
  owlStage.replaceChildren(toDom(document, owlDrawing(state, { value })))
  owlPanel.replaceChildren(...owlMenuView(state).map((node) => toDom(document, node)))
}

/** Closes the owl's menu; focus that was in it goes back to the owl. */
function closeOwlMenu() {
  if (!owl.open) return
  const held = owl.contains(document.activeElement)
  owl.open = false
  if (held) owlButton.focus()
}
owl.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !owl.open) return
  event.preventDefault()
  closeOwlMenu()
})
document.addEventListener('click', (event) => {
  if (owl.open && !owl.contains(event.target)) owl.open = false
})
window.addEventListener('hashchange', closeOwlMenu)

/** The status bar, drawn from the latest health (the poll's or the last full read's) and how fresh it is; again only when its words changed. */
function drawStatus(now) {
  if (health === null) return
  const view = statusBarView(health, {
    now,
    readAt: poll.readAt,
    fullReadAt: poll.fullReadAt,
    stale: poll.pulseFailedSince !== null,
    readFailed: poll.pulseFailedSince === null && state.failedSince !== null,
    needs: owlState(lastInbox).startsWith('needs') ? owlWords(lastInbox) : null,
  })
  const key = JSON.stringify(view)
  if (key === statusShown) return
  statusShown = key
  redraw(statusbar, view, () => document.getElementById('title'))
  fitStatusBar()
}

/** Drops the zone, then the last GitHub check, only as far as the status bar needs room; the freshness and the rest stay. */
function fitStatusBar() {
  statusbar.classList.remove('wrap')
  const drop = [
    ...statusbar.querySelectorAll('.sb-zone'),
    ...statusbar.querySelectorAll('.sb-checked'),
  ]
  for (const seg of drop) seg.hidden = false
  for (const seg of drop) {
    if (statusbar.scrollWidth <= statusbar.clientWidth) return
    seg.hidden = true
  }
  // beside the side menu the bar can still be short of room: it takes a second row, and nothing is cut
  if (statusbar.scrollWidth > statusbar.clientWidth) statusbar.classList.add('wrap')
}

/** The top bar, the sidebar's lists and the status bar, drawn from the inbox; again only when they would look different. */
function drawFrame(inbox, now) {
  lastInbox = inbox
  const open = JSON.stringify(tabs)
  if (inbox === null) {
    const failed = `error${location.hash}${open}`
    if (frameShown === failed) return
    frameShown = failed
    drawOwl(null, true)
    redraw(tabbar, tabBarView(location.hash, tabs), () => tabbar.querySelector('a'))
    fitTabBar()
    redraw(topActions, topActionsView(null), () => document.getElementById('refresh'))
    redraw(sideLists, frameErrorView(), () =>
      document.querySelector('#side nav[aria-label="Screens"] a'),
    )
    drawListsCount(null)
    if (health === null) redraw(statusbar, frameErrorView(), () => document.getElementById('title'))
    else drawStatus(now)
    return
  }
  health = inbox.health
  drawStatus(now)
  const signature = signatureOf(inbox, now) + location.hash + open
  if (signature === frameShown) return
  frameShown = signature
  drawOwl(inbox)
  redraw(tabbar, tabBarView(location.hash, tabs), () => tabbar.querySelector('a'))
  fitTabBar()
  redraw(topActions, topActionsView(inbox.health), () => document.getElementById('refresh'))
  redraw(sideLists, sidebarView(inbox, location.hash), () =>
    document.querySelector('#side nav[aria-label="Screens"] a'),
  )
  drawListsCount(inbox)
}

/** The fewest letters of an owner worth drawing before the repository's name. */
const OWNER_LETTERS = 3
/** The least room, in pixels, in which a cut author still says who. */
const AUTHOR_ROOM = 40

/**
 * Every drawn repository name, after each change of the page. An ellipsis cuts between letters, which leaves up to a
 * letter's width blank before the slash, so a shortened owner gets exactly the width of the letters that fit; with room
 * for fewer than three it goes, and its slash with it. The names are measured together, then drawn, then the authors
 * are, so a page is laid out twice however many rows it has.
 */
function fitRepoNames() {
  const names = [...document.querySelectorAll('.rname')]
  const authors = [...document.querySelectorAll('.row-sub .who, .hm-who')]
  for (const author of authors) author.classList.remove('bare')
  for (const name of names) {
    name.classList.remove('bare')
    const head = name.querySelector('.rhead')
    if (head !== null) head.style.flex = ''
  }
  const pen = document.createElement('canvas').getContext('2d')
  const cuts = []
  for (const name of names) {
    const head = name.querySelector('.rhead')
    if (head === null || head.offsetParent === null || head.scrollWidth <= head.clientWidth)
      continue
    pen.font = window.getComputedStyle(head).font
    const room = head.getBoundingClientRect().width
    const width = (letters) => pen.measureText(`${head.textContent.slice(0, letters)}\u2026`).width
    let letters = head.textContent.length - 1
    while (letters >= OWNER_LETTERS && width(letters) > room) letters -= 1
    cuts.push({
      name,
      head,
      width: letters < OWNER_LETTERS ? null : Math.min(room, Math.ceil(width(letters))),
    })
  }
  for (const cut of cuts) {
    if (cut.width === null) cut.name.classList.add('bare')
    else cut.head.style.flex = `0 0 ${cut.width}px`
  }
  // an author left with a letter or two goes too
  const crushed = authors.filter(
    (a) => a.offsetParent !== null && a.scrollWidth > a.clientWidth && a.clientWidth < AUTHOR_ROOM,
  )
  for (const author of crushed) author.classList.add('bare')
}

let namesDue = false
/** One fit a frame, however much changed. */
function fitNamesSoon() {
  if (namesDue) return
  namesDue = true
  window.requestAnimationFrame(() => {
    namesDue = false
    fitRepoNames()
  })
}
// the fit changes only classes and styles, which this does not watch, so it never calls itself
new window.MutationObserver(fitNamesSoon).observe(document.body, { childList: true, subtree: true })
document.addEventListener('toggle', fitNamesSoon, true)

function say(sentences) {
  if (sentences.length > 0) live.textContent = sentences.join(' ')
}

let noticeTimer

/** Shows an action's answer where everyone can read it and says it once; clearing first makes a repeated sentence be heard again. */
function showNotice(text, lifetimeMs = null, warning = false) {
  clearTimeout(noticeTimer)
  notice.classList.toggle('warn', warning)
  if (text !== null && lifetimeMs !== null)
    noticeTimer = setTimeout(() => showNotice(null), lifetimeMs)
  notice.hidden = text === null
  notice.textContent = text ?? ''
  if (text === null) return
  live.textContent = ''
  setTimeout(() => {
    live.textContent = text
  }, 50)
}

let bannerShown = null

function showBanner() {
  const text = bannerText(state)
  banner.hidden = text === null
  if (text === bannerShown) return
  bannerShown = text
  redraw(banner, text === null ? [] : bannerView(text), () => document.getElementById('title'))
}

/**
 * Keeps what is drawn honest about contact: once the service stops answering (or answers with errors), the screen on
 * the page and the owl are drawn again in the past form, from what was last read; and again when contact is back.
 */
function noteContact() {
  if (!setConnectionLost(poll.pulseFailedSince !== null || state.failedSince !== null)) return
  const lost = poll.pulseFailedSince !== null || state.failedSince !== null
  frameShown = null
  drawOwl(lost ? null : lastInbox, lost)
  if (last === null || last.hash !== location.hash || drawnHash !== location.hash) return
  const now = Date.now()
  show(VIEWS[last.route.name](last.data, now, last.route), { moveFocus: false })
  shown = screenSignature(last.data, now)
}

/** Closes the confirmation and the palette: neither belongs to a screen that is gone. Nothing is done or focused. */
function closeOverlays() {
  if (dialog.open) {
    keepReason()
    asked = null
    dialog.close()
  }
  if (palette.open) {
    paletteRun = null
    paletteFrom = null
    palette.close()
  }
}

/** Signed out: only the message stays; the navigation and Refresh have nothing to do any more. */
function stop(message) {
  signedIn = false
  signInRetry.rearm()
  last = null
  clearTimeout(timer)
  clearTimeout(askTimer)
  closeOverlays()
  document.body.dataset.signedOut = 'true'
  banner.hidden = true
  copyField.hidden = true
  showNotice(null)
  // the state of the service can no longer be read, so the top bar says nothing about it
  drawOwl(null)
  owlWord.textContent = ''
  owlCount.hidden = true
  document.title = 'Open PRowlet again - PRowlet'
  show(signedOutView(), { moveFocus: true })
  live.textContent = message
}

const signInRetry = newSignInRetry()

/**
 * A signed-out window that is shown again asks once whether the browser holds a session now (another window opened in it
 * shares the cookie), and carries on at its address when it does. It never polls while signed out.
 */
async function retrySignIn() {
  if (signedIn || document.visibilityState !== 'visible' || !signInRetry.take()) return
  let reply
  try {
    reply = await api('/api/pulse', { timeoutMs: PULSE_TIMEOUT_MS })
  } catch {
    return
  }
  if (signedIn || readPulse(reply) === null) return
  await carryOn()
}

/** Undoes `stop`: what was typed is still there; what the refused requests left marked as under way is not. */
async function carryOn() {
  signedIn = true
  delete document.body.dataset.signedOut
  shown = null
  frameShown = null
  statusShown = null
  drawnHash = null
  state = newRefreshState()
  poll = newPoll()
  for (const [key, ask] of askStates)
    askStates.set(key, {
      ...ask,
      sending: false,
      earlierBusy: false,
      cancelling: null,
      pollError: null,
    })
  live.textContent = ''
  await render({ moveFocus: true, manual: false })
  schedule()
}

/** Puts the address's own screen up, saying it could not be read, when the page is still showing another address's. */
function showCannotRead(route, hash, error, moveFocus) {
  markNav(route.name)
  document.title = `${route.title} - PRowlet`
  const known = health
  drawFrame(lastInbox, Date.now())
  health = known ?? health
  const signature = `cannot|${hash}|${answeredBadly(error)}`
  if (!moveFocus && signature === shown) return
  show(cannotReadView(route.title, answeredBadly(error)), { moveFocus })
  shown = signature
  drawnHash = null
}

/** The store's change mark from one cheap poll; null when it cannot be had (the read goes on without it). */
async function markBefore() {
  try {
    const reply = await api('/api/pulse', { timeoutMs: PULSE_TIMEOUT_MS })
    noteVersion(reply)
    const body = readPulse(reply)
    return body === null ? null : body.mark
  } catch (error) {
    if (error instanceof NeedsOpen) throw error
    return null
  }
}

/** Loads the screen the address names and draws it; `manual` is the Refresh button. */
async function render({ moveFocus, manual, quiet = false, mark }) {
  if (!signedIn) return
  const hash = location.hash
  const route = parseRoute(hash)
  const id = requests.next()
  try {
    // the change mark just before the read: the first read after load and a manual Refresh take one themselves, a
    // read the poll asked for passes the mark it just saw
    const before = mark === undefined ? await markBefore() : mark
    const [data, inbox] = await load(route)
    if (!requests.isCurrent(id)) return
    const now = Date.now()
    tab = tabAfterLoad(last, hash, tab)
    if (arriving?.hash === hash) tab = arriving.tab
    arriving = null
    if (LIST_SCREENS.includes(route.name)) listsUi = settleUi(listsUi, data)
    if (inbox !== null) lastInbox = inbox
    // a change of zone moves every time on the page and the status bar; a service that stopped or started, its words
    const stoppedOrStarted = setServiceRunning(inbox?.health?.service.running)
    const back = setConnectionLost(false)
    if (setShownZone(inbox?.health?.zone ?? data?.zone) || stoppedOrStarted || back) {
      shown = null
      frameShown = null
    }
    const signature = screenSignature(data, now)
    markNav(route.name)
    document.title = `${route.title} - PRowlet`
    if (moveFocus || signature !== shown) {
      show(VIEWS[route.name](data, now, route), { moveFocus })
      shown = signature
      drawnHash = hash
      // after the focus, which would scroll the screen to its title
      if (restore !== null) screen.scrollTop = restore
      restore = null
    }
    last = loadedScreen(route, data, hash)
    const ref = tabRef(route)
    if (ref !== null) tabs = openTab(tabs, ref)
    drawFrame(inbox, now)
    // only when a screen opens: a redraw leaves the menu where the reader scrolled it
    if (moveFocus) showCurrentRow()
    const result = refreshSucceeded(state, route, data, now, { manual })
    state = result.state
    poll = readSucceeded(poll, now, before)
    drawStatus(now)
    if (!quiet) say(result.say)
    showBanner()
    // after a failed read too: the tab recovers by itself, as every screen does
    if (onAskTab()) loadAsk()
  } catch (error) {
    if (!requests.isCurrent(id)) return
    if (error instanceof NeedsOpen) return stop(NEEDS_OPEN)
    const result = refreshFailed(state, Date.now(), {
      manual,
      answered: answeredBadly(error),
    })
    state = result.state
    say(result.say)
    showBanner()
    if (nothingShown(last, hash)) showCannotRead(route, hash, error, moveFocus)
    // the owl says so too, and the frame is drawn again once a read works
    drawOwl(null, true)
    frameShown = null
    poll = readFailed(poll, Date.now())
    drawStatus(Date.now())
    noteContact()
  }
}

/**
 * One tick of the poll: asks whether the store changed and reads the screen again only when it did (or when 10 seconds
 * went by without a read). A poll that fails is shown as stale in the status bar; the read that follows after 10
 * seconds is what raises the banner.
 */
async function tick() {
  let reread
  try {
    const reply = await api('/api/pulse', { timeoutMs: PULSE_TIMEOUT_MS })
    noteVersion(reply)
    if (takeNewPage()) return
    const body = readPulse(reply)
    if (body === null) throw new Error('not a pulse')
    const step = pulseSucceeded(poll, body.mark, Date.now())
    poll = step.poll
    reread = step.reread
    health = body.health
    const stoppedOrStarted = setServiceRunning(body.health.service?.running)
    if (setShownZone(body.health.zone) || stoppedOrStarted) {
      shown = null
      frameShown = null
    }
    // the status bar follows this very pulse, so the owl and the screen are read with it and say the same
    if (stoppedOrStarted) reread = true
  } catch (error) {
    if (error instanceof NeedsOpen) return stop(NEEDS_OPEN)
    poll = pulseFailed(poll, Date.now())
    reread = poll.fullAt === null || Date.now() - poll.fullAt >= FULL_READ_MS
  }
  drawStatus(Date.now())
  noteContact()
  if (reread) await render({ moveFocus: false, manual: false, mark: poll.mark })
}

/** Polls every 2 seconds while the window is visible (it starts again when it is shown); a tick that throws never ends the chain. */
function schedule() {
  clearTimeout(timer)
  if (document.visibilityState !== 'visible' || !signedIn) return
  timer = setTimeout(async () => {
    try {
      await tick()
    } finally {
      schedule()
    }
  }, PULSE_MS)
}

async function navigate() {
  closeOverlays()
  const leftOnAsk = tab === 'ask' && last?.route.name === 'pull' && last.hash === drawnHash
  // Back to a pull request opens its Review tab, so a place on its Ask tab is not one to return to
  if (drawnHash !== null) scrolls.leave(drawnHash, leftOnAsk ? 0 : screen.scrollTop)
  drawnHash = null
  held = null
  // only Back and Forward bring a screen back where it was left; a click opens it at the top
  restore = scrolls.arrive(location.hash, history.state)
  history.replaceState(SEEN_ENTRY, '')
  shown = null
  last = null
  noteDraft = ''
  noteWasOver = false
  listsUi = newListsUi(parseRoute(location.hash))
  activityUi = newActivityUi()
  copyField.hidden = true
  showNotice(null)
  await render({ moveFocus: navigation.next(), manual: false })
  schedule()
}

/**
 * Asks the service to do a confirmed action, shows what it answered, and reads the screen again. `at` is the screen its
 * button was on; the owner can leave it while the dialog is open or while the action runs.
 */
async function perform(action, key, at = location.hash) {
  // a typed reason is kept until it has been sent and accepted, for the next time a dialog for this finding opens
  if (action.reason !== undefined) keptReasons.set(reasonKey(action), action.reason)
  if (!gate.start()) return
  // the message of the action before is not about this one, so it goes now and not when this one is answered
  showNotice(null)
  markBusy()
  // a removed note's row is gone after the redraw: focus goes to the next note's button, or to the heading
  const next = action.kind === 'remove-note' ? nextRemoveKey(key) : undefined
  const sent = action.kind === 'add-note' ? action.text : null
  let outcome
  try {
    const request = actionRequest(action)
    const reply = await post(request.path, request.body)
    outcome = actionOutcome(reply.status, reply.body, outcomeKind(action), action.reason)
  } catch {
    outcome = actionOutcome(0, null, outcomeKind(action), action.reason)
  }
  gate.release()
  if (outcome.signedOut) return stop(NEEDS_OPEN)
  // only what was sent is cleared: text typed while the request was in flight stays in the field
  if (sent !== null && outcome.ok && noteDraft === sent) {
    noteDraft = ''
    noteWasOver = false
  }
  if (action.reason !== undefined && outcome.ok) keptReasons.delete(reasonKey(action))
  const moved = () => location.hash !== at
  showNotice(
    moved() ? answerElsewhere(action, outcome.say) : outcome.say,
    noticeLifetime(outcome),
    outcome.warning === true,
  )
  await render({ moveFocus: false, manual: false, quiet: true })
  markBusy()
  // on another screen, or when an owner is already typing the next note in the field, focus stays where it is
  if (!moved() && (action.kind !== 'add-note' || document.activeElement?.id !== 'note-text'))
    focusKey(action.kind === 'remove-note' && outcome.ok ? next : key)
  schedule()
}

/** The key of the Remove note button after this one on the screen, if any. */
function nextRemoveKey(key) {
  const keys = [...screen.querySelectorAll('button[data-action="remove-note"]')].map(
    (button) => button.dataset.key,
  )
  return keys[keys.indexOf(key) + 1]
}

/** The dialog's facts as label and value rows; one pair per row, text only. */
function showFacts(facts) {
  const list = document.getElementById('confirm-facts')
  list.replaceChildren(
    ...facts.map(([label, value]) => {
      const row = document.createElement('div')
      const term = document.createElement('dt')
      const detail = document.createElement('dd')
      term.textContent = label
      detail.textContent = value
      row.append(term, detail)
      return row
    }),
  )
  list.hidden = facts.length === 0
}

/** Opens the confirmation for the button that was pressed; the action runs only if its confirm button is pressed. */
let asked = null
const reasonBox = document.getElementById('confirm-reason-box')
const reasonField = document.getElementById('confirm-reason')
const includeBox = document.getElementById('confirm-include-box')
const includeField = document.getElementById('confirm-include')
const reasonCount = document.getElementById('confirm-reason-count')
const confirmError = document.getElementById('confirm-error')
// Reasons typed and not yet accepted, by finding: a refusal or a change of address does not lose them.
const keptReasons = new Map(handed.reasons)

/** Keeps what is typed in the open reason dialog before it is closed from outside; an emptied field forgets the reason. */
function keepReason() {
  if (asked === null || asked.view.reason === undefined) return
  const key = reasonKey(asked.action)
  if (reasonField.value.trim() === '') keptReasons.delete(key)
  else keptReasons.set(key, reasonField.value)
}

// Whether each counted field is over its limit, so the page announces the crossing once and not on every key.
let reasonWasOver = false
let noteWasOver = false

/** Says how much of the reason's limit the text uses, under the field; over it, the count says so, the button is off and a screen reader is told once. */
function countReason() {
  if (asked === null || asked.view.reason === undefined) return
  const length = charCount(reasonField.value.trim())
  const over = length > asked.view.reason.max
  reasonCount.textContent = countWords(length, asked.view.reason.max)
  reasonCount.classList.toggle('over', over)
  document.getElementById('confirm-yes').disabled = over
  if (over && !reasonWasOver) say([reasonCount.textContent])
  reasonWasOver = over
}
reasonField.addEventListener('input', countReason)

/** Shows the fields a finding action asks for (a reason, the box for findings with the same title) and clears them. */
function showFields(view) {
  reasonBox.hidden = view.reason === undefined
  reasonField.value = ''
  reasonWasOver = false
  const siblings = view.siblings ?? []
  includeBox.hidden = siblings.length === 0
  includeField.checked = false
  document.getElementById('confirm-include-text').textContent =
    siblings.length === 0
      ? ''
      : `Also dismiss ${siblings.map((f) => `${f.id} (${f.title})`).join(', ')}: the same title in the same file.`
  reasonCount.hidden = view.reason === undefined
  reasonCount.textContent = ''
  reasonCount.classList.remove('over')
  document.getElementById('confirm-yes').disabled = false
  confirmError.hidden = true
  confirmError.textContent = ''
}

function ask(action, key) {
  const view = confirmView(
    action,
    last?.route.name === 'pull' || last?.route.name === 'memory' ? last.data : null,
    Date.now(),
    lastInbox?.home?.kpis?.today ?? null,
  )
  asked = { action, key, view, answers: null, at: location.hash }
  document.getElementById('confirm-title').textContent = view.title
  document.getElementById('confirm-text').textContent = view.text
  showFacts(view.facts)
  showFields(view)
  if (view.reason !== undefined) reasonField.value = keptReasons.get(reasonKey(action)) ?? ''
  countReason()
  document.getElementById('confirm-yes').textContent = view.confirm
  dialog.returnValue = ''
  dialog.showModal()
  if (view.reason !== undefined) reasonField.focus()
}
document.getElementById('confirm-yes').addEventListener('click', () => {
  if (
    asked !== null &&
    (asked.view.reason !== undefined || (asked.view.siblings ?? []).length > 0)
  ) {
    const checked = checkAnswers(asked.view, {
      reason: reasonField.value,
      include: includeField.checked,
    })
    if (!checked.ok) {
      confirmError.textContent = checked.say
      confirmError.hidden = false
      return
    }
    asked.answers = checked
  }
  dialog.close('confirm')
})
document.getElementById('confirm-no').addEventListener('click', () => dialog.close('cancel'))
// Esc fires `cancel` and closes the dialog; focus goes back to the button that opened it, by its key, because a
// refresh may have drawn the screen again meanwhile.
dialog.addEventListener('close', () => {
  const { action, key, answers, at } = asked ?? {}
  // a restored reason that was emptied before Cancel is not put back next time
  if (asked !== null && reasonField.value.trim() === '') keepReason()
  asked = null
  if (action === undefined) return
  if (dialog.returnValue === 'confirm') perform(withAnswers(action, answers), key, at)
  else focusKey(key)
})

/** The action with what the owner typed into the dialog: a finding's reason, and whether findings with the same title are included. */
function withAnswers(action, answers) {
  if (answers === null || answers === undefined) return action
  return {
    ...action,
    ...(answers.reason === undefined ? {} : { reason: answers.reason }),
    includeSameTitle: answers.include,
  }
}
/** A tab switched to with the page scrolled under the tabs begins at its start, not where the other tab was left. */
function showTabFromItsStart() {
  const row = screen.querySelector('.pr-tabrow')
  const panel = screen.querySelector('#tabpanel')
  if (row === null || panel === null) return
  screen.scrollTop = Math.min(screen.scrollTop, panel.offsetTop - row.offsetHeight)
}

/** Shows the other tab of the pull request screen from the data already read; nothing is requested. Says whether it switched. */
function selectTab(name) {
  if (!canSelectTab(last, location.hash, tab, name)) return false
  tab = name
  held = null
  showNotice(null)
  copyField.hidden = true
  const now = Date.now()
  show(VIEWS.pull(last.data, now), { moveFocus: false })
  if (tab !== 'ask') showTabFromItsStart()
  shown = screenSignature(last.data, now)
  if (tab === 'ask') {
    setAsk(currentAskKey(), (s) => ({ ...s, pollError: null }))
    loadAsk()
  }
  return true
}

/** Shows another list or opens or closes a group on Home from the data already read; nothing is requested. */
function changeHome(change) {
  if (last === null || last.route.name !== 'home' || last.hash !== location.hash) return false
  const next = change(homeUi, last.data)
  if (next === homeUi) return false
  homeUi = next
  const now = Date.now()
  show(VIEWS.home(last.data, now), { moveFocus: false })
  shown = screenSignature(last.data, now)
  return true
}

/** Chooses a chip or a row on a list screen from the data already read; nothing is requested. */
function changeLists(change) {
  if (last === null || !LIST_SCREENS.includes(last.route.name) || last.hash !== location.hash)
    return false
  const next = change(listsUi, last.data)
  if (next === listsUi) return false
  listsUi = next
  const now = Date.now()
  show(VIEWS[last.route.name](last.data, now, last.route), { moveFocus: false })
  shown = screenSignature(last.data, now)
  screen.querySelector('[data-row][aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  return true
}

/** Chooses a chip on Activity from the data already read; nothing is requested. */
function changeActivity(change) {
  if (last === null || last.route.name !== 'activity' || last.hash !== location.hash) return false
  const next = change(activityUi, last.data)
  if (next === activityUi) return false
  activityUi = next
  const now = Date.now()
  show(VIEWS.activity(last.data, now), { moveFocus: false })
  shown = screenSignature(last.data, now)
  return true
}

/** Copies the pull request's GitHub address; when the clipboard refuses, shows it in a small read-only box to copy by hand. */
async function copy(button) {
  const command = COMMANDS[button.dataset.copy]
  if (command !== undefined) {
    const clipboard = window.navigator.clipboard
    const result = await copyLink(
      command,
      clipboard === undefined ? undefined : (text) => clipboard.writeText(text),
    )
    showNotice(
      result.copied ? result.say : `Could not copy. Type ${command} in a terminal.`,
      result.copied ? COPIED_LIFETIME_MS : null,
    )
    return
  }
  if (button.dataset.copy === 'findings') {
    const at = location.hash
    const clipboard = window.navigator.clipboard
    const result = await copyFindings(
      findingsToCopy(last?.data),
      clipboard === undefined ? undefined : (text) => clipboard.writeText(text),
    )
    if (location.hash !== at || !signedIn) return
    showNotice(result.say, result.copied ? COPIED_LIFETIME_MS : null)
    return
  }
  const focusWas = document.activeElement
  const url = copyTarget(button.dataset)
  const at = location.hash
  const clipboard = window.navigator.clipboard
  const result = await copyLink(
    url,
    clipboard === undefined ? undefined : (text) => clipboard.writeText(text),
  )
  if (location.hash !== at || !signedIn) return
  copyField.hidden = result.copied || url === null
  if (!copyField.hidden && url !== null) {
    copyField.value = url
    if (document.activeElement === focusWas) copyField.focus()
    copyField.select()
  }
  showNotice(result.say, result.copied ? COPIED_LIFETIME_MS : null)
}

/** Closes a pull request's tab; when it was the one on screen, goes to the tab next to it, or Home. */
function closeTabFor(button) {
  const ref = parseClose(button.dataset)
  if (ref === null) return
  const result = closeTab(tabs, ref, tabRef(parseRoute(location.hash)))
  tabs = result.tabs
  frameShown = null
  if (result.go !== null) location.hash = result.go
  else drawFrame(lastInbox, Date.now())
}
tabbar.addEventListener('click', (event) => {
  const close = event.target instanceof window.Element ? event.target.closest('button.tab-x') : null
  if (close instanceof HTMLElement) closeTabFor(close)
  else if (event.target instanceof window.Element && event.target.closest('button.tab-more')) {
    paletteTabsFirst = true
    openPalette()
    if (!palette.open) paletteTabsFirst = false
  }
})
window.addEventListener('resize', fitTabBar)
window.addEventListener('resize', fitStatusBar)
window.addEventListener('resize', fitNamesSoon)
window.addEventListener('resize', fitGutter)
window.addEventListener('resize', fitPreview)
fitGutter()
// Where a key keeps its own meaning: a field, a dialog, a menu that is open, and the page part, which the browser
// scrolls itself.
const KEEPS_KEYS =
  '#screen, input, textarea, select, dialog, .menu-pop, .owl-panel, .side.lists-open #side-lists'
// The page's keys move `main` from the moment a screen opens, when focus is on its title or nowhere, and from the
// controls around it (Refresh, the owl, the side menu).
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
  const at = event.target
  if (!(at instanceof window.Element) || at.closest(KEEPS_KEYS) !== null) return
  // space presses a button
  if (event.key === ' ' && at.closest('button, summary') !== null) return
  const by = scrollKey(event.key, event.shiftKey, screen.clientHeight)
  if (by === null) return
  event.preventDefault()
  screen.scrollBy({ top: by })
})
// the strips are measured with the fonts they are drawn in: fit them again once the fonts have loaded
document.fonts?.ready.then(() => {
  fitTabBar()
  fitStatusBar()
  fitNamesSoon()
  fitPreview()
})

const palette = document.getElementById('palette')
const paletteInput = document.getElementById('palette-input')
const paletteList = document.getElementById('palette-list')
document.getElementById('palette-keys').textContent = PALETTE_HINTS
let paletteFrom = null
let paletteShown = { items: [], sections: [] }
let paletteIndex = 0
let paletteRun = null
// Set when the tab strip's "more" button opened the palette: the open tabs lead its list.
let paletteTabsFirst = false

/** The finding card the element holds focus in (or is), as the data its buttons carry; null when it is not in one. */
function focusedFinding(element) {
  const card = element instanceof window.Element ? element.closest('[data-finding-card]') : null
  if (!(card instanceof HTMLElement)) return null
  const { repo, number, finding, head, ref, dismissed } = card.dataset
  return { repo, number, id: finding, head, ref, dismissed: dismissed === 'yes' }
}

/** What the palette searches: the frame's inbox, the open tabs, the screen on show and the selected row on a group's page. */
function paletteContext() {
  const route = parseRoute(location.hash)
  const onScreen = last !== null && last.hash === location.hash ? last : null
  const rows =
    onScreen !== null && onScreen.route.name === 'group' ? visibleRows(onScreen.data, listsUi) : []
  const selected = selectedRow(rows, listsUi.selected)
  return {
    inbox: lastInbox,
    tabs,
    tabsFirst: paletteTabsFirst,
    route,
    pull: onScreen !== null && onScreen.route.name === 'pull' ? onScreen.data : null,
    finding:
      onScreen !== null && onScreen.route.name === 'pull' ? focusedFinding(paletteFrom) : null,
    selected: selected === null ? null : { repo: selected.repo, number: selected.number },
  }
}

/** Draws the results for what is typed; the first one is selected. */
function drawPalette(keepIndex = false) {
  paletteShown = paletteResults(paletteContext(), paletteInput.value)
  if (!keepIndex) paletteIndex = 0
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteShown.items.length - 1))
  paletteList.replaceChildren(
    ...paletteView(paletteShown, paletteIndex).map((n) => toDom(document, n)),
  )
  paletteInput.setAttribute(
    'aria-activedescendant',
    paletteShown.items.length === 0 ? '' : `palette-opt-${paletteIndex}`,
  )
  paletteList.querySelector('.palette-item.on')?.scrollIntoView({ block: 'nearest' })
}

/** Opens the palette over the screen; focus goes to its search box and comes back to where it was when it closes. */
function openPalette() {
  if (palette.open || dialog.open || !signedIn) return
  paletteFrom = document.activeElement
  paletteInput.value = ''
  paletteRun = null
  palette.showModal()
  drawPalette()
  live.textContent = paletteWords(paletteShown.items.length)
}

/** Closes the palette with the chosen item to carry out once it is gone. */
function choose(item) {
  if (item === undefined) return
  paletteRun = runItem(item)
  palette.close('run')
}
palette.addEventListener('close', () => {
  paletteTabsFirst = false
  const from = paletteFrom
  const run = paletteRun
  paletteFrom = null
  paletteRun = null
  const key = from instanceof HTMLElement ? from.dataset.key : undefined
  if (run === null) {
    if (from instanceof HTMLElement && from.isConnected) from.focus()
    else focusKey(key)
    return
  }
  if (run.kind === 'go') location.hash = run.hash
  else if (run.kind === 'open') window.open(run.url, '_blank', 'noopener,noreferrer')
  else if (gate.busy()) showNotice(ANOTHER_RUNNING)
  else ask(run.action, key)
})
paletteInput.addEventListener('input', () => {
  drawPalette()
  live.textContent = paletteWords(paletteShown.items.length)
})
paletteInput.addEventListener('keydown', (event) => {
  // The shortcut typed in the open box does nothing here, and the browser must not act on it either.
  if (isPaletteShortcut(event)) {
    event.preventDefault()
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    choose(paletteShown.items[paletteIndex])
    return
  }
  const next = movePalette(paletteIndex, event.key, paletteShown.items.length)
  if (next === null) return
  event.preventDefault()
  paletteIndex = next
  drawPalette(true)
})
paletteList.addEventListener('click', (event) => {
  const target =
    event.target instanceof window.Element ? event.target.closest('[data-palette]') : null
  if (target instanceof HTMLElement)
    choose(paletteShown.items.find((item) => item.id === target.dataset.palette))
})
searchButton.addEventListener('click', openPalette)
document.addEventListener('keydown', (event) => {
  if (!isPaletteKey(event, { dialogOpen: dialog.open || palette.open })) return
  event.preventDefault()
  openPalette()
})

/** The open row menu on Home that holds `node`, or null. */
const openMenuOf = (node) =>
  node instanceof window.Element ? node.closest('details.row-menu[open]') : null

// A row menu's open state is kept in `homeUi` by its key, so the redraw every minute leaves an open menu open.
screen.addEventListener(
  'toggle',
  (event) => {
    const menu = event.target
    if (!(menu instanceof HTMLElement) || !menu.matches('details.row-menu')) return
    homeUi = setMenu(homeUi, menu.querySelector('summary')?.dataset.key, menu.open)
    listsUi = setMenu(listsUi, menu.querySelector('summary')?.dataset.key, menu.open)
  },
  true,
)
// Escape closes the open menu and puts focus back on the button that opened it.
screen.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return
  const menu = openMenuOf(event.target)
  if (menu === null) return
  event.preventDefault()
  menu.open = false
  menu.querySelector('summary')?.focus()
})
// A click anywhere outside an open menu closes it.
document.addEventListener('click', (event) => {
  for (const menu of screen.querySelectorAll('details.row-menu[open]')) {
    if (!menu.contains(event.target)) menu.open = false
  }
})

// A group's page: j and k (or the arrows) move the selection, Enter opens the selected pull request.
document.addEventListener('keydown', (event) => {
  if (last === null || last.route.name !== 'group' || last.hash !== location.hash) return
  const result = keyAction(event, listsUi, visibleRows(last.data, listsUi), {
    dialogOpen: dialog.open,
  })
  if (!result.handled) return
  event.preventDefault()
  if (result.open !== null) {
    location.hash = result.open
  } else if (result.ui !== listsUi && changeLists(() => result.ui)) {
    say(
      [selectionWords(visibleRows(last.data, listsUi), listsUi.selected)].filter((s) => s !== null),
    )
  }
})
screen.addEventListener('keydown', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'tab') return
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  const next = nextTab(parseTab(target.dataset.tab), event.key)
  if (next === null) return
  event.preventDefault()
  if (selectTab(next)) focusKey(`tab-${next}`)
})
banner.addEventListener('click', (event) => {
  const button =
    event.target instanceof window.Element ? event.target.closest('button[data-copy]') : null
  if (button instanceof HTMLElement) copy(button)
})
screen.addEventListener('click', (event) => {
  const target = event.target instanceof HTMLElement ? event.target : null
  const askControl = target?.closest('button[data-ask]')
  if (askControl instanceof HTMLElement)
    return askPressed(askControl.dataset.ask, event.detail === 0)
  if (target?.closest('button[data-retry]')) return render({ moveFocus: true, manual: true })
  const tabButton = target?.closest('button[data-tab]')
  if (tabButton instanceof HTMLElement) return selectTab(parseTab(tabButton.dataset.tab))
  const listButton = target?.closest('button[data-list]')
  if (listButton instanceof HTMLElement) {
    changeHome((ui) => chooseList(ui, listButton.dataset.list))
    return
  }
  const groupButton = target?.closest('button[data-group]')
  if (groupButton instanceof HTMLElement) {
    changeHome((ui, inbox) => toggleGroup(ui, groupButton.dataset.group, inbox))
    return
  }
  const foldButton = target?.closest('button[data-fold]')
  if (foldButton instanceof HTMLElement) {
    changeLists((ui) => toggleFold(ui, foldButton.dataset.fold))
    return
  }
  const chipButton = target?.closest('button[data-chip]')
  if (chipButton instanceof HTMLElement && last?.route.name === 'activity') {
    changeActivity((ui, doc) => chooseActivityChip(ui, chipButton.dataset.chip, doc))
    return
  }
  if (chipButton instanceof HTMLElement) {
    changeLists((ui, doc) => chooseChip(ui, chipButton.dataset.chip, doc))
    return
  }
  const rowId = clickedRowId(target)
  if (rowId !== null) {
    changeLists((ui, doc) => selectRow(ui, visibleRows(doc, ui), rowId))
    return
  }
  const copyButton = target?.closest('button[data-copy]')
  if (copyButton instanceof HTMLElement) {
    copy(copyButton)
    return
  }
  askFor(target?.closest('button[data-action]') ?? null)
})
topActions.addEventListener('click', (event) => {
  const target = event.target instanceof HTMLElement ? event.target : null
  askFor(target?.closest('button[data-action]') ?? null)
})

/** Opens the confirmation for an action button, unless another action is still running; the Memory page's add button has its field beside it instead and sends what is in it. */
function askFor(button) {
  if (!(button instanceof HTMLElement) || gate.busy()) return
  const action = parseAction(button.dataset)
  if (action === null) return
  if (action.kind === 'add-note') {
    const field = document.getElementById('note-text')
    perform(
      { ...action, text: field instanceof window.HTMLTextAreaElement ? field.value : noteDraft },
      button.dataset.key,
    )
  } else ask(action, button.dataset.key)
}
// ---------------------------------------------------------------------------------------------
// The Ask tab: the requests, the 500 ms poll while a question is pending and the DOM. Decisions and words are in ask.js.
// A poll patches the tab's own parts and a redraw of the screen patches it whole, so the input and a finished question
// are never rebuilt while the tab stays on the same pull request.

// One conversation for each pull request opened, with the question typed and not sent; kept for the life of the page.
const askStates = new Map(handed.asks.map(([key, ask]) => [key, takeAsk(ask)]))
// Where the owner was in each transcript.
const askPlaces = new Map()
const askLoads = newRequestCounter()
let askTimer

function askKey(repo, number) {
  return `${repo.toLowerCase()}#${number}`
}

function currentAskKey() {
  const route = parseRoute(location.hash)
  return route.name === 'pull' ? askKey(route.repo, route.number) : null
}

const askState = (key = currentAskKey()) => askStates.get(key) ?? newAskState()
const setAsk = (key, change) => askStates.set(key, change(askState(key)))
const onAskTab = () =>
  signedIn && tab === 'ask' && last?.route.name === 'pull' && last.hash === location.hash

/** The transcript on screen and where its reader is; null when there is none. */
function askScroll() {
  const log = screen.querySelector('.ask-log')
  if (log === null) return null
  return { key: log.dataset.pull, atBottom: atEnd(), top: screen.scrollTop }
}

/** Whether the reader is at the end of the page. */
const atEnd = () => screen.scrollHeight - screen.scrollTop - screen.clientHeight < 24

/** After the transcript was drawn: the reader stays where they were, or at the newest when they were there. */
function placeAskScroll(before) {
  if (before !== null) askPlaces.set(before.key, before)
  const log = screen.querySelector('.ask-log')
  const key = currentAskKey()
  if (log === null || key === null) return
  log.dataset.pull = key
  const place = askPlaces.get(key)
  screen.scrollTop = place === undefined || place.atBottom ? screen.scrollHeight : place.top
}

/** Whether these elements redraw the Ask tab already on screen, for the same pull request. */
function sameAskTab(elements) {
  const log = screen.querySelector('.ask-log')
  const key = currentAskKey()
  return (
    key !== null &&
    log?.dataset.pull === key &&
    screen.querySelector('#ask-input') !== null &&
    elements.some((element) => element.querySelector?.('#ask-input'))
  )
}

/** What says two nodes are the same thing across a redraw: a key, an id, or else the kind and first class. */
const identity = (node) =>
  node instanceof window.Element
    ? (node.dataset.key ?? (node.id || `${node.nodeName}.${node.classList[0] ?? ''}`))
    : node.nodeName

/**
 * Makes `have` like `want`, keeping the elements that are still right, so focus, a selection, the undo history, an input
 * method's composition and a press survive. A text field's content is its value, which the caller keeps.
 */
function morph(have, want) {
  if (have.nodeType === window.Node.TEXT_NODE) {
    if (have.data !== want.data) have.data = want.data
    return
  }
  for (const { name } of [...have.attributes])
    if (!want.hasAttribute(name) && name !== 'data-pull') have.removeAttribute(name)
  for (const { name, value } of [...want.attributes])
    if (have.getAttribute(name) !== value) have.setAttribute(name, value)
  if (!(have instanceof window.HTMLTextAreaElement)) morphChildren(have, want)
}

function morphChildren(have, want) {
  const wanted = [...want.childNodes]
  const kept = new Set(wanted.map(identity))
  // what is gone goes first, so nothing that stays ever has to move
  for (const old of [...have.childNodes]) if (!kept.has(identity(old))) old.remove()
  wanted.forEach((next, i) => {
    const old = have.childNodes[i]
    if (old !== undefined && old.nodeName === next.nodeName && identity(old) === identity(next))
      morph(old, next)
    else have.insertBefore(next, old ?? null)
  })
  while (have.childNodes.length > wanted.length) have.lastChild.remove()
}

/** Draws what changed of the Ask tab. `fromBottom` keeps the reader's place when older questions went in above. */
function paintAsk({ fromBottom = null } = {}) {
  if (!onAskTab()) return
  const now = Date.now()
  const state = askState()
  const panelNow = screen.querySelector('section.ask')
  if (panelNow === null) return
  const next = toDom(document, askPanel(last.data, now, state))
  const input = panelNow.querySelector('#ask-input')
  if ((input === null) !== (next.querySelector('#ask-input') === null)) {
    show(VIEWS.pull(last.data, now), { moveFocus: false })
    return
  }
  const focusedKey = panelNow.contains(document.activeElement)
    ? document.activeElement.dataset.key
    : undefined
  const before = askScroll()
  for (const part of ['.ask-notes', '.ask-log', '.ask-starters', '.ask-status']) {
    const have = panelNow.querySelector(part)
    const want = next.querySelector(part)
    if (have !== null && want !== null) morph(have, want)
  }
  const side = screen.querySelector('.ask-side')
  const nextSide = askSide(last.data, state)
  if (side !== null && nextSide !== null) morph(side, toDom(document, nextSide))
  if (input !== null) {
    if (input.value !== state.draft) input.value = state.draft
    panelNow
      .querySelector('[data-ask="send"]')
      .setAttribute('aria-disabled', canSend(state) ? 'false' : 'true')
  }
  const log = panelNow.querySelector('.ask-log')
  if (log !== null && before !== null) {
    if (fromBottom !== null) screen.scrollTop = screen.scrollHeight - fromBottom
    else if (before.atBottom) screen.scrollTop = screen.scrollHeight
  }
  // a control that went away (Cancel, when the answer came) gives its focus to the input
  if (focusedKey !== undefined && !panelNow.contains(document.activeElement)) giveBack(input ?? log)
}

/** Reads the conversation; an error stops the poll until Retry. */
async function loadAsk() {
  clearTimeout(askTimer)
  if (!onAskTab()) return
  const key = currentAskKey()
  const { repo, number } = last.route
  const id = askLoads.next()
  let reply
  try {
    reply = readAskReply(await api(askApiPath(repo, number)))
    if (reply === null) throw new Error('not a conversation')
  } catch (error) {
    if (error instanceof NeedsOpen) return stop(NEEDS_OPEN)
    if (!askLoads.isCurrent(id)) return
    setAsk(key, (s) => ({ ...s, pollError: POLL_FAILED }))
    paintAsk()
    return
  }
  if (!askLoads.isCurrent(id)) return
  takeReply(key, reply)
  paintAsk()
  scheduleAsk()
}

/** Puts a read of the newest questions into what the page remembers, and announces what ended. */
function takeReply(key, reply) {
  const state = settleSend(askState(key), reply)
  const merged = mergeTurns(state, reply)
  askStates.set(key, merged)
  say(announcements(state, merged.turns).say)
}

/**
 * A send got no answer: the conversation is read before anything is said, with Send still off. When it cannot be read
 * either, the question may have been taken; the next read that works settles it.
 */
async function readUnanswered(key, repo, number) {
  // the reads of another pull request, opened meanwhile, go on
  if (currentAskKey() === key) {
    askLoads.next()
    clearTimeout(askTimer)
  }
  let reply = null
  try {
    reply = readAskReply(await api(askApiPath(repo, number)))
  } catch (error) {
    if (error instanceof NeedsOpen) return stop(NEEDS_OPEN)
  }
  if (reply !== null) takeReply(key, reply)
  else setAsk(key, (s) => (s.unsure === null ? s : askRefused(s, MAY_BE_TAKEN)))
}

/** The next read, only while a question is pending, the tab is on screen and the window is visible. */
function scheduleAsk() {
  clearTimeout(askTimer)
  const state = askState()
  if (!onAskTab() || document.visibilityState !== 'visible' || state.pollError !== null) return
  if (state.running || pendingTurn(state) !== null) askTimer = setTimeout(loadAsk, ASK_POLL_MS)
}

async function loadEarlier(byKeyboard) {
  const key = currentAskKey()
  const state = askState(key)
  if (state.earlierBusy || state.before === null) return
  const { repo, number } = last.route
  setAsk(key, (s) => ({ ...s, earlierBusy: true, refusal: null }))
  let reply = null
  try {
    reply = readAskReply(await api(askApiPath(repo, number, state.before)))
  } catch (error) {
    if (error instanceof NeedsOpen) return stop(NEEDS_OPEN)
  }
  if (reply === null) {
    setAsk(key, (s) => ({ ...s, earlierBusy: false, refusal: POLL_FAILED }))
    return paintAsk()
  }
  setAsk(key, (s) => mergeTurns(s, reply, { earlier: true }))
  if (currentAskKey() !== key) return
  const log = screen.querySelector('.ask-log')
  const held = byKeyboard && document.activeElement?.dataset.key === 'ask-earlier'
  paintAsk({ fromBottom: log === null ? null : screen.scrollHeight - screen.scrollTop })
  // by keyboard the reader goes to the first of the questions just loaded, which are above the view
  const first = reply.turns[0]
  if (held && first !== undefined)
    screen.querySelector(`[data-key="ask-turn-${first.id}"]`)?.focus()
}

async function sendAsk() {
  if (!onAskTab()) return
  const key = currentAskKey()
  const state = askState(key)
  // marked before the first wait, so two fast presses of Enter send once
  if (!canSend(state)) return
  const sent = state.draft
  setAsk(key, (s) => ({ ...s, sending: true, refusal: null, unsure: null }))
  paintAsk()
  const { repo, number } = last.route
  const request = askRequest(repo, number, sent)
  const unsure = {
    question: sent,
    after: state.loaded ? (state.turns.at(-1)?.id ?? 0) : null,
    at: Date.now(),
  }
  let reply
  try {
    reply = await post(request.path, request.body, { timeoutMs: FETCH_TIMEOUT_MS })
  } catch {
    reply = { status: 0, body: null }
  }
  if (reply.status === 0) {
    setAsk(key, (s) => ({ ...s, unsure }))
    await readUnanswered(key, repo, number)
  } else if (reply.status === 202) {
    setAsk(key, (s) => askSent(s, sent, reply.body?.turn))
    askPlaces.delete(key)
  } else {
    const refused = askRefusal(reply.status, reply.body)
    if (refused.signedOut) return stop(NEEDS_OPEN)
    // about this pull request's own question it ends with that question; about another's, only typing ends it
    setAsk(key, (s) => askRefused(s, refused.say, reply.status === 409 ? 'pending' : null))
  }
  if (currentAskKey() !== key) return
  paintAsk()
  // their own question was taken: show it, and where its answer will come
  if (reply.status === 202) screen.scrollTop = screen.scrollHeight
  // after a refusal too: a question asked from somewhere else then shows, with who asked it
  await loadAsk()
}

async function cancelAsk(turn) {
  const key = currentAskKey()
  if (askState(key).cancelling === turn) return
  const request = cancelRequest(last.route.repo, last.route.number, turn)
  setAsk(key, (s) => ({ ...s, cancelling: turn, refusal: null }))
  paintAsk()
  let status = 0
  try {
    status = (await post(request.path, request.body, { timeoutMs: FETCH_TIMEOUT_MS })).status
  } catch {
    // no answer at all
  }
  const outcome = cancelRefusal(status)
  if (outcome.signedOut) return stop(NEEDS_OPEN)
  if (outcome.say !== null)
    setAsk(key, (s) => ({
      ...askRefused(s, outcome.say, status === 404 ? 'next-read' : 'idle'),
      sending: s.sending,
      cancelling: null,
    }))
  if (currentAskKey() !== key) return
  paintAsk()
  await loadAsk()
}

/** Takes what is now in the box: a refusal is about what was there before, and too long is said once. */
function typeAsk(draft) {
  const over = overWords(draft)
  const crossed = over !== null && overWords(askState().draft) === null
  setAsk(currentAskKey(), (s) => ({ ...s, draft, refusal: null }))
  paintAsk()
  if (crossed) say([over])
}

/** Puts words in the input, with the caret at their end; nothing is sent. */
function fillAsk(change) {
  typeAsk(change(askState().draft))
  const input = screen.querySelector('#ask-input')
  input?.focus()
  input?.setSelectionRange(input.value.length, input.value.length)
}

/** Goes to what a source cites on the Review tab: the finding's card, else the review. */
function showSource(source) {
  if (!selectTab('detail')) return
  const cards = [...screen.querySelectorAll('article.finding')]
  const at =
    source.kind === 'finding'
      ? findingCardIndex(
          cards.map((card) => ({
            id: card.dataset.findingCard ?? null,
            title: card.querySelector('.finding-title')?.textContent,
            where: card.querySelector('code.where')?.textContent,
          })),
          source,
        )
      : -1
  const target =
    cards[at] ?? screen.querySelector('.review-block') ?? screen.querySelector('#title')
  if (target === null) return
  for (
    let fold = target.closest('details');
    fold !== null;
    fold = fold.parentElement.closest('details')
  )
    fold.open = true
  target.setAttribute('tabindex', '-1')
  target.scrollIntoView({ block: 'center' })
  target.focus({ preventScroll: true })
  if (source.kind === 'finding' && at < 0)
    showNotice('That finding is not among the findings shown now.')
}

/** A control of the tab: `send`, `retry`, `earlier`, `starter:<n>`, `again:<turn>`, `cancel:<turn>` or `source:<turn>:<n>`. */
function askPressed(pressed, byKeyboard) {
  if (!onAskTab()) return
  const [verb, first, second] = pressed.split(':')
  const turn = askState().turns.find((t) => t.id === Number(first))
  if (verb === 'send') {
    screen.querySelector('#ask-input')?.focus()
    sendAsk()
  } else if (verb === 'retry') {
    setAsk(currentAskKey(), (s) => ({ ...s, pollError: null }))
    paintAsk()
    loadAsk()
  } else if (verb === 'earlier') loadEarlier(byKeyboard)
  else if (verb === 'starter') fillAsk((draft) => askAgainDraft(draft, STARTERS[Number(first)]))
  else if (verb === 'again' && turn !== undefined)
    fillAsk((draft) => askAgainDraft(draft, turn.question))
  else if (verb === 'cancel') cancelAsk(Number(first))
  else if (verb === 'source') {
    const source = turn?.sources?.[Number(second)]
    if (source !== undefined) showSource(source)
  }
}

screen.addEventListener('input', (event) => {
  const field = event.target
  if (!(field instanceof window.HTMLTextAreaElement) || field.id !== 'ask-input') return
  typeAsk(field.value)
})
// Enter sends; Shift+Enter makes a line; a key that only ends an input method's composition does neither.
screen.addEventListener('keydown', (event) => {
  if (event.target?.id !== 'ask-input' || event.key !== 'Enter' || event.isComposing) return
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
  event.preventDefault()
  if (!event.repeat) sendAsk()
})

// What is typed in the Memory page's field is kept in `noteDraft`, so a redraw puts it back; the count under it follows.
screen.addEventListener('input', (event) => {
  const field = event.target
  if (!(field instanceof window.HTMLTextAreaElement) || field.id !== 'note-text') return
  noteDraft = field.value
  const count = document.getElementById('note-count')
  const over = noteOver(noteDraft)
  if (count !== null) {
    count.textContent = noteCount(noteDraft)
    count.classList.toggle('over', over)
  }
  if (over && !noteWasOver) say([noteCount(noteDraft)])
  noteWasOver = over
  markBusy()
})

document.getElementById('refresh').addEventListener('click', async () => {
  await render({ moveFocus: false, manual: true })
  schedule()
})
window.addEventListener('hashchange', () => {
  const action = hashAction(location.hash)
  if (action.kind === 'signIn') signIn(action.code)
  else navigate()
})
// The skip link names the main region by its id, which the router would read as an unknown screen and show Home.
document.querySelector('.skip')?.addEventListener('click', (event) => {
  event.preventDefault()
  screen.focus()
})
window.addEventListener('focus', retrySignIn)
window.addEventListener('blur', () => signInRetry.rearm())
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    if (!signedIn) return retrySignIn()
    await render({ moveFocus: false, manual: false })
    // an upgrade while the window was out of sight: before the owner starts reading, and only when the service answers
    if (signedIn && state.failedSince === null && takeNewPage()) return
    schedule()
  } else {
    signInRetry.rearm()
    clearTimeout(timer)
    clearTimeout(askTimer)
  }
})

const first = hashAction(location.hash)
if (first.kind === 'signIn') {
  signIn(first.code)
} else {
  await navigate()
}
