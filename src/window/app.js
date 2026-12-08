// The PRowlet window's shell: connects the page to the read-only local API and to the pure functions in render.js
// (which screen an address names, what to announce, the banner, the stale-reply counter). It shows one screen at a
// time and reads again every 10 seconds while the window is visible. It only reads: there is no button here that
// changes anything.
//
// Signing in: `prowlet open` starts the browser on a launcher file that posts the one-time code to /open, and the
// service answers with the session cookie and a redirect to this page, so a window opened that way never sees the
// code. A pasted address (`prowlet open --print`) carries it as `#c=<code>`: the page removes it from the address and
// posts it to /open itself, as a form, which the service accepts only as a top-level navigation. The same happens when
// such an address is pasted into a tab that is already open (only the fragment changes).
import {
  activityView,
  bannerText,
  hashAction,
  homeView,
  messageView,
  newRefreshState,
  newRequestCounter,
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
const requests = newRequestCounter()
let timer = null
let signedIn = true
let shown = null
let state = newRefreshState()

class NeedsOpen extends Error {}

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

function show(nodes, { moveFocus }) {
  const focused = document.activeElement
  const key = focused instanceof HTMLElement ? focused.dataset.key : undefined
  screen.replaceChildren(...nodes.map((node) => toDom(document, node)))
  if (moveFocus) {
    document.getElementById('title')?.focus()
  } else if (key !== undefined) {
    screen.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus()
  }
}

function say(sentences) {
  if (sentences.length > 0) live.textContent = sentences.join(' ')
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
async function render({ moveFocus, manual }) {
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
    say(result.say)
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
  await render({ moveFocus: true, manual: false })
  schedule()
}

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
