// The PRowlet window's shell: connects the page to the local API (read-only apart from four actions) and to the pure functions in render.js
// (which screen an address names, what to announce, the banner, the stale-reply counter). It shows one screen at a
// time and reads again every 10 seconds while the window is visible. It changes nothing by itself: the only writes
// are the four buttons (pause or resume, ask for a fresh review, dismiss), each behind a confirmation dialog that names
// what will happen, each one request to the service's own endpoint, built from the button's checked data.
//
// Signing in: `prowlet open` starts the browser on a launcher file that posts the one-time code to /open, and the
// service answers with the session cookie and a redirect to this page, so a window opened that way never sees the
// code. A pasted address (`prowlet open --print`) carries it as `#c=<code>`: the page removes it from the address and
// posts it to /open itself, as a form, which the service accepts only as a top-level navigation. The same happens when
// such an address is pasted into a tab that is already open (only the fragment changes).
import {
  actionOutcome,
  actionRequest,
  activityView,
  bannerText,
  confirmView,
  hashAction,
  homeView,
  messageView,
  newActionGate,
  newRefreshState,
  newRequestCounter,
  noticeLifetime,
  parseAction,
  parseRoute,
  pullView,
  refreshFailed,
  refreshSucceeded,
  settingsView,
  signatureOf,
  toDom,
  usageView,
} from './render.js'

const REFRESH_MS = 10000
const NEEDS_OPEN =
  'This window needs a new link. Run "prowlet open" in a terminal to open it again.'
const VIEWS = {
  home: homeView,
  activity: activityView,
  usage: usageView,
  settings: (doc) => settingsView(doc),
  pull: pullView,
}

const screen = document.getElementById('screen')
const live = document.getElementById('live')
const banner = document.getElementById('banner')
const notice = document.getElementById('notice')
const dialog = document.getElementById('confirm')
const gate = newActionGate()
const requests = newRequestCounter()
let timer = null
let signedIn = true
let shown = null
let state = newRefreshState()

class NeedsOpen extends Error {}

/** One action's request: a fixed JSON body, the session cookie, nothing else from the page. */
async function post(path, body) {
  const reply = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body,
  })
  const parsed = await reply.json().catch(() => null)
  return { status: reply.status, body: parsed }
}

async function api(path) {
  const reply = await fetch(path, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  })
  if (reply.status === 403) throw new NeedsOpen()
  if (!reply.ok) throw new Error(`status ${reply.status}`)
  return reply.json()
}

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

function markNav(name) {
  for (const link of document.querySelectorAll('nav a')) {
    if (link.dataset.screen === name) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
}

/** Buttons that change something are off while a request is in flight. */
function markBusy() {
  const busy = gate.busy()
  screen.toggleAttribute('aria-busy', busy)
  for (const button of screen.querySelectorAll('button[data-action]')) button.disabled = busy
}

/** Puts focus back on the element with this key, or on the screen's title when a redraw removed it. */
function focusKey(key) {
  const target = key === undefined ? null : screen.querySelector(`[data-key="${CSS.escape(key)}"]`)
  ;(target ?? document.getElementById('title'))?.focus()
}

function show(nodes, { moveFocus }) {
  const focused = document.activeElement
  const key = focused instanceof HTMLElement ? focused.dataset.key : undefined
  screen.replaceChildren(...nodes.map((node) => toDom(document, node)))
  markBusy()
  if (moveFocus) {
    document.getElementById('title')?.focus()
  } else if (key !== undefined) {
    screen.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus()
  }
}

function say(sentences) {
  if (sentences.length > 0) live.textContent = sentences.join(' ')
}

let noticeTimer

/** Shows an action's answer where everyone can read it and says it once; clearing first makes a repeated sentence be heard again. */
function showNotice(text, lifetimeMs = null) {
  clearTimeout(noticeTimer)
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

function showBanner() {
  const text = bannerText(state)
  banner.hidden = text === null
  banner.textContent = text ?? ''
}

/** Signed out: only the message stays; the navigation and Refresh have nothing to do any more. */
function stop(message) {
  signedIn = false
  clearTimeout(timer)
  document.body.dataset.signedOut = 'true'
  banner.hidden = true
  show(messageView('Open PRowlet again', message), { moveFocus: true })
  live.textContent = message
}

/** Loads the screen the address names and draws it; `manual` is the Refresh button. */
async function render({ moveFocus, manual, quiet = false }) {
  if (!signedIn) return
  const route = parseRoute(location.hash)
  const id = requests.next()
  try {
    const data = await api(route.api)
    if (!requests.isCurrent(id)) return
    const now = Date.now()
    const signature = signatureOf(data, now)
    markNav(route.name)
    document.title = `${route.title} - PRowlet`
    if (moveFocus || signature !== shown) {
      show(VIEWS[route.name](data, now), { moveFocus })
      shown = signature
    }
    const result = refreshSucceeded(state, route, data, now, { manual })
    state = result.state
    if (!quiet) say(result.say)
    showBanner()
  } catch (error) {
    if (!requests.isCurrent(id)) return
    if (error instanceof NeedsOpen) return stop(NEEDS_OPEN)
    const result = refreshFailed(state, Date.now(), { manual })
    state = result.state
    say(result.say)
    showBanner()
  }
}

/** Reads again after 10 seconds, unless the window is hidden (it starts again when it is shown). */
function schedule() {
  clearTimeout(timer)
  if (document.visibilityState !== 'visible' || !signedIn) return
  timer = setTimeout(async () => {
    await render({ moveFocus: false, manual: false })
    schedule()
  }, REFRESH_MS)
}

async function navigate() {
  shown = null
  showNotice(null)
  await render({ moveFocus: true, manual: false })
  schedule()
}

/** Asks the service to do a confirmed action, shows what it answered, and reads the screen again. */
async function perform(action, key) {
  if (!gate.start()) return
  markBusy()
  let outcome
  try {
    const request = actionRequest(action)
    const reply = await post(request.path, request.body)
    outcome = actionOutcome(reply.status, reply.body, action.kind)
  } catch {
    outcome = actionOutcome(0, null, action.kind)
  }
  gate.release()
  if (outcome.signedOut) return stop(NEEDS_OPEN)
  showNotice(outcome.say, noticeLifetime(outcome))
  await render({ moveFocus: false, manual: false, quiet: true })
  markBusy()
  focusKey(key)
  schedule()
}

/** Opens the confirmation for the button that was pressed; the action runs only if its confirm button is pressed. */
let asked = null
function ask(action, key) {
  const view = confirmView(action)
  asked = { action, key }
  document.getElementById('confirm-text').textContent = view.text
  document.getElementById('confirm-yes').textContent = view.confirm
  dialog.returnValue = ''
  dialog.showModal()
}
document.getElementById('confirm-yes').addEventListener('click', () => dialog.close('confirm'))
document.getElementById('confirm-no').addEventListener('click', () => dialog.close('cancel'))
// Esc fires `cancel` and closes the dialog; focus goes back to the button that opened it, by its key, because a
// refresh may have drawn the screen again meanwhile.
dialog.addEventListener('close', () => {
  const { action, key } = asked ?? {}
  asked = null
  if (action === undefined) return
  if (dialog.returnValue === 'confirm') perform(action, key)
  else focusKey(key)
})
screen.addEventListener('click', (event) => {
  const button =
    event.target instanceof HTMLElement ? event.target.closest('button[data-action]') : null
  if (!(button instanceof HTMLElement) || gate.busy()) return
  const action = parseAction(button.dataset)
  if (action !== null) ask(action, button.dataset.key)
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
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    await render({ moveFocus: false, manual: false })
    schedule()
  } else {
    clearTimeout(timer)
  }
})

const first = hashAction(location.hash)
if (first.kind === 'signIn') {
  signIn(first.code)
} else {
  await navigate()
}
