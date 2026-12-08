// The PRowlet window: signs in with the one-time code in the address, shows one screen at a time from the read-only
// local API, and reads the inbox again every 10 seconds while the window is visible. It only reads: there is no button
// here that changes anything.
import {
  activityView,
  homeView,
  liveSummary,
  messageView,
  pullView,
  settingsView,
  toDom,
  usageView,
} from './render.js'

const REFRESH_MS = 10000
const CODE_IN_ADDRESS = /^#c=([A-Za-z0-9_-]{16,128})$/
const PULL_ROUTE = /^#\/pull\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})\/([1-9][0-9]{0,8})$/
const NEEDS_OPEN =
  'This window needs a new link. Run "prowlet open" in a terminal to open it again.'

const screen = document.getElementById('screen')
const live = document.getElementById('live')
let timer = null
let signedIn = true
let shown = null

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

/** Trades the code from the address for the session cookie, once. The address is cleaned before anything else. */
async function signIn() {
  const found = CODE_IN_ADDRESS.exec(location.hash)
  if (found === null) return
  history.replaceState(null, '', location.pathname + location.search)
  const reply = await fetch('/api/session', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: found[1] }),
  })
  if (!reply.ok) throw new NeedsOpen()
}

/** Which screen the address names, and the requests it needs. */
function routeOf() {
  const hash = location.hash
  const pull = PULL_ROUTE.exec(hash)
  if (pull !== null) {
    const [, owner, name, num] = pull
    return {
      name: 'pull',
      title: `${owner}/${name} #${num}`,
      load: () => api(`/api/pull/${owner}/${name}/${num}`),
      view: pullView,
    }
  }
  if (hash === '#/activity')
    return {
      name: 'activity',
      title: 'Activity',
      load: () => api('/api/activity'),
      view: activityView,
    }
  if (hash === '#/usage')
    return { name: 'usage', title: 'Usage', load: () => api('/api/usage'), view: usageView }
  if (hash === '#/settings')
    return {
      name: 'settings',
      title: 'Settings',
      load: () => api('/api/settings'),
      view: (doc) => settingsView(doc),
    }
  return { name: 'home', title: 'Home', load: () => api('/api/inbox'), view: homeView }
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

function stop(message) {
  signedIn = false
  clearTimeout(timer)
  show(messageView('Open PRowlet again', message), { moveFocus: true })
  live.textContent = message
}

/** Loads the screen the address names and draws it; `announce` also tells the live region. */
async function render({ moveFocus, announce }) {
  if (!signedIn) return
  const route = routeOf()
  try {
    const data = await route.load()
    const now = Date.now()
    const signature =
      JSON.stringify(data, (name, value) =>
        name === 'generatedAt' || name === 'ageMs' ? undefined : value,
      ) + Math.floor(now / 60000)
    markNav(route.name)
    document.title = `${route.title} - PRowlet`
    if (moveFocus || signature !== shown) {
      show(route.view(data, now), { moveFocus })
      shown = signature
    }
    if (route.name === 'home' && announce) {
      live.textContent = `${liveSummary(data)} Updated at ${new Date(now).toLocaleTimeString()}.`
    } else if (announce) {
      live.textContent = `${route.title} updated.`
    }
  } catch (error) {
    if (error instanceof NeedsOpen) return stop(NEEDS_OPEN)
    if (announce)
      live.textContent =
        'Could not reach PRowlet. It may have stopped; the terminal shows prowlet status.'
  }
}

/** Reads again after 10 seconds, unless the window is hidden (it starts again when it is shown). */
function schedule() {
  clearTimeout(timer)
  if (document.visibilityState !== 'visible' || !signedIn) return
  timer = setTimeout(async () => {
    await render({ moveFocus: false, announce: false })
    schedule()
  }, REFRESH_MS)
}

async function navigate() {
  shown = null
  await render({ moveFocus: true, announce: false })
  schedule()
}

document.getElementById('refresh').addEventListener('click', async () => {
  await render({ moveFocus: false, announce: true })
  schedule()
})
window.addEventListener('hashchange', navigate)
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    await render({ moveFocus: false, announce: false })
    schedule()
  } else {
    clearTimeout(timer)
  }
})

try {
  await signIn()
  await navigate()
} catch (error) {
  stop(error instanceof NeedsOpen ? NEEDS_OPEN : 'The window could not start.')
}
