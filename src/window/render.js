// What the PRowlet window shows, as plain functions: data from the local API in, a small tree of nodes out. Nothing here
// touches the page. `toDom` is the only place a node becomes an element, and it sets text with text nodes only, so a
// pull request title or a repository name from outside can never be read as markup. Links are only ever the ones this
// file builds (a screen of this page, or a pull request on GitHub made from a repository name and a number).

const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/
const SAFE_HREF =
  /^(#\/[A-Za-z0-9._/-]*|https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]{0,8})$/

/** Whether a link is one this page may carry: the two allowed shapes, with no `.` or `..` part in the path. */
export function safeHref(text) {
  return SAFE_HREF.test(text) && !text.split('/').some((part) => part === '.' || part === '..')
}
const ATTRIBUTES = new Set([
  'type',
  'data-action',
  'data-repo',
  'data-number',
  'class',
  'href',
  'target',
  'rel',
  'datetime',
  'id',
  'role',
  'scope',
  'tabindex',
  'data-key',
  'aria-label',
  'aria-current',
  'aria-live',
  'aria-labelledby',
  'aria-selected',
  'aria-controls',
  'data-tab',
  'data-copy',
  'title',
])

/** A node: a tag, its attributes and its children (text or nodes). Falsy children are left out. */
export function h(tag, attrs, ...children) {
  return {
    tag,
    attrs: attrs ?? {},
    children: children.flat().filter((c) => c !== null && c !== undefined && c !== false),
  }
}

/** Builds the element for a node in `doc`. Text is always a text node; an attribute outside the fixed list, or a link outside the two allowed kinds, is dropped. */
export function toDom(doc, node) {
  if (typeof node === 'string' || typeof node === 'number') return doc.createTextNode(String(node))
  const element = doc.createElement(node.tag)
  for (const [name, value] of Object.entries(node.attrs)) {
    if (!ATTRIBUTES.has(name) || value === null || value === undefined || value === false) continue
    const text = String(value)
    if (name === 'href' && !safeHref(text)) continue
    if (name === 'target' && text !== '_blank') continue
    if (name === 'type' && text !== 'button') continue
    if (name === 'data-action' && !ACTION_KINDS.includes(text)) continue
    if (name === 'data-tab' && !TABS.includes(text)) continue
    if (name === 'data-copy' && text !== 'link') continue
    if (name === 'aria-selected' && text !== 'true' && text !== 'false') continue
    element.setAttribute(name, text)
  }
  if (node.attrs.target === '_blank') element.setAttribute('rel', 'noopener noreferrer')
  for (const child of node.children) element.appendChild(toDom(doc, child))
  return element
}

/** The address of a pull request on GitHub, built from a repository and a number; null for anything else. */
export function githubUrl(repo, number) {
  if (typeof repo !== 'string' || !REPO.test(repo)) return null
  if (repo.split('/').some((part) => part === '.' || part === '..')) return null
  if (!Number.isSafeInteger(number) || number < 1) return null
  return `https://github.com/${repo}/pull/${number}`
}

/** The nodes of a list without the empty places. */
const compact = (list) => list.filter((node) => node !== null && node !== false)

/** The screen of this page for a pull request; null for anything else. */
export function pullHref(repo, number) {
  return githubUrl(repo, number) === null ? null : `#/pull/${repo}/${number}`
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

/** A length of time in words: "less than a minute", "5 minutes", "2 hours", "3 days". */
export function durationWords(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return plural(minutes, 'minute', 'minutes')
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return plural(hours, 'hour', 'hours')
  return plural(Math.floor(hours / 24), 'day', 'days')
}

/** "5 minutes ago", for a time given as ISO text; the empty text for anything that is not one. */
export function agoWords(iso, now) {
  if (typeof iso !== 'string' || !ISO.test(iso)) return ''
  const ms = now - Date.parse(iso)
  return ms < 60000 ? 'just now' : `${durationWords(ms)} ago`
}

/** A date and time for people, in the zone given (the browser's own when absent). */
export function absoluteTime(iso, { zone, withZoneName = false } = {}) {
  if (typeof iso !== 'string' || !ISO.test(iso)) return ''
  // `dateStyle` cannot be combined with a zone name, so the same look is spelled out when the zone is named.
  const look = withZoneName
    ? {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      }
    : { dateStyle: 'medium', timeStyle: 'short' }
  const options = { ...look, ...(zone === undefined ? {} : { timeZone: zone }) }
  return new Date(iso).toLocaleString('en-US', options)
}

/** A time as an element: its words (and, when asked, the date and time too), with the exact time for programs. */
export function timeNode(iso, now, zone, withDate) {
  const words = agoWords(iso, now)
  if (words === '') return null
  const text = withDate ? `${words} (${absoluteTime(iso, { zone })})` : words
  return h('time', { datetime: iso }, text)
}

const number = (n) => new Intl.NumberFormat('en-US').format(n)
const dollars = (n) => `$${n.toFixed(2)}`

const KIND_WORDS = {
  draft_ready: 'Draft ready',
  needs_you: 'Needs you',
  approved: 'Approved',
  no_findings: 'No findings',
  posted: 'Comment posted',
  failed: 'Review failed',
  reminder: 'Reminder',
}
const KIND_CLASS = {
  draft_ready: 't-draft',
  needs_you: 't-need',
  approved: 't-ok',
  no_findings: 't-ok',
  posted: 't-ok',
  failed: 't-warn',
  reminder: 't-neu',
}
const SEVERITIES = ['blocker', 'major', 'minor', 'nit', 'question']

/** The findings of a review in words: "2 findings (1 major, 1 minor)"; null when there are none. */
export function findingWords(counts) {
  if (counts === null || typeof counts !== 'object') return null
  const parts = SEVERITIES.filter((s) => Number.isInteger(counts[s]) && counts[s] > 0).map(
    (s) => `${counts[s]} ${s === 'question' ? (counts[s] === 1 ? 'question' : 'questions') : s}`,
  )
  const total = SEVERITIES.reduce(
    (sum, s) => sum + (Number.isInteger(counts[s]) ? counts[s] : 0),
    0,
  )
  if (total === 0) return null
  return `${plural(total, 'finding', 'findings')} (${parts.join(', ')})`
}

/** The tag of a notification: its words, and for a draft how many findings it holds. */
export function kindTag(kind, counts) {
  const words = KIND_WORDS[kind] ?? 'Update'
  const findings = kind === 'draft_ready' ? findingWords(counts) : null
  return h(
    'span',
    { class: `tag ${KIND_CLASS[kind] ?? 't-neu'}` },
    findings === null ? words : `${words} · ${findings}`,
  )
}

const OUTCOME_WORDS = {
  approved: 'Approved on GitHub',
  needs_you: 'Left for you to review',
  draft: 'Left a private draft',
  posted: 'Posted a comment review',
}
const JOB_WORDS = {
  queued: 'Waiting in the queue',
  backlog: 'In the backlog',
  reviewing: 'Reviewing now',
  done: 'Finished',
  failed: 'Failed',
  superseded: 'Replaced by a newer commit',
  dropped: 'Dropped',
}
/** What a pull request's review is doing now: queued (with its place in line) or being reviewed; null when neither. */
export function reviewWords(review) {
  if (review === null || typeof review !== 'object') return null
  if (review.state === 'reviewing') return 'Reviewing now'
  if (review.state === 'queued') {
    const held =
      review.held === 'paused'
        ? ' (reviews are paused)'
        : review.held === 'usage_limit'
          ? ' (waiting for the usage limit to reset)'
          : ''
    return `${
      Number.isInteger(review.place) && review.place > 0
        ? `Queued for review · place ${review.place}`
        : 'Queued for review'
    }${held}`
  }
  return null
}

/** The tag for a review in progress or waiting; null when there is none. */
function reviewTag(review) {
  const words = reviewWords(review)
  return words === null ? null : h('span', { class: 'tag t-neu review-now' }, words)
}

const ATTEMPT_WORDS = { done: 'Finished', failed: 'Failed', stopped: 'Stopped' }

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 7) : '')

/**
 * A pull request's name as a link to its screen here; plain text when it cannot be a link. `key` is the link's
 * stable place in its screen, so keyboard focus survives the screen being drawn again.
 */
function pullName(repo, num, key) {
  const label = repo === null || repo === undefined ? 'PRowlet' : `${repo}#${num}`
  const href = pullHref(repo, num)
  return href === null
    ? h('span', { class: 'repo' }, label)
    : h('a', { class: 'repo', href, 'data-key': key }, label)
}

/** "Waiting 5 minutes": how long something has waited, as a time element; null when the time is not one. */
function waitNode(iso, now) {
  if (typeof iso !== 'string' || !ISO.test(iso)) return null
  return h(
    'span',
    { class: 'wait' },
    'Waiting ',
    h('time', { datetime: iso }, durationWords(now - Date.parse(iso))),
  )
}

function githubLink(repo, num, key, primary = false) {
  const href = githubUrl(repo, num)
  if (href === null) return null
  return h(
    'a',
    { class: primary ? 'btn small pri' : 'btn small', href, target: '_blank', 'data-key': key },
    'Open in GitHub',
    h('span', { class: 'sr' }, ` (${repo} number ${num}, opens in a new window)`),
  )
}

// ---------------------------------------------------------------------------------------------
// actions: the four things the window may ask the service to do. A button carries only which action it is and, for
// the two that name a pull request, the repository and number it was drawn for; `parseAction` checks them again before
// anything is asked, and `actionRequest` builds the one path from them. Nothing else about a request comes from the page.

/** The actions, in the words of the buttons. */
export const ACTION_KINDS = ['pause', 'resume', 'review-again', 'dismiss']
const PULL_ACTIONS = ['review-again', 'dismiss']
const NUMBER_TEXT = /^[1-9][0-9]{0,8}$/
const BUTTON_WORDS = {
  pause: 'Pause',
  resume: 'Resume',
  'review-again': 'Review again',
  dismiss: 'Dismiss',
}

/** A button for an action; for a pull request action, its repository and number ride along and a hidden phrase names them. */
function actionButton(kind, key, pull) {
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': key,
      'data-action': kind,
      'data-repo': pull === undefined ? null : pull.repo,
      'data-number': pull === undefined ? null : String(pull.number),
    },
    BUTTON_WORDS[kind],
    pull === undefined ? null : h('span', { class: 'sr' }, ` (${pull.repo} number ${pull.number})`),
  )
}

/** The action buttons of a pull request: review again, and (when something waits on you) dismiss. */
function pullActions(repo, num, keys, { dismiss }) {
  if (githubUrl(repo, num) === null) return []
  const pull = { repo, number: num }
  return [
    actionButton('review-again', keys.review, pull),
    dismiss ? actionButton('dismiss', keys.dismiss, pull) : null,
  ]
}

/**
 * The action a button stands for, from its data attributes: `{ kind }` for pause and resume, `{ kind, repo, number }`
 * for the others; null for anything else, so a button changed in the page's own tools asks for nothing.
 */
export function parseAction(data) {
  if (data === null || typeof data !== 'object') return null
  const kind = data['action']
  if (!ACTION_KINDS.includes(kind)) return null
  if (!PULL_ACTIONS.includes(kind)) return { kind }
  const repo = data['repo']
  const text = data['number']
  if (typeof repo !== 'string' || githubUrl(repo, Number(text)) === null) return null
  if (typeof text !== 'string' || !NUMBER_TEXT.test(text)) return null
  return { kind, repo, number: Number(text) }
}

/** What the confirmation dialog says for an action: the question, in words, and the label of its confirm button. */
export function confirmView(action) {
  const name = `${action.repo}#${action.number}`
  switch (action.kind) {
    case 'dismiss':
      return {
        text: `Dismiss ${name} from your inbox on this Mac? Nothing changes on GitHub.`,
        confirm: 'Dismiss',
      }
    case 'review-again':
      return {
        text: `Review ${name} again? It costs one review and posts a new review of the latest commit. A head PRowlet already approved stays as it is.`,
        confirm: 'Review again',
      }
    case 'pause':
      return {
        text: 'Pause PRowlet? No review starts until you resume; requests are still found and queued.',
        confirm: 'Pause',
      }
    default:
      return {
        text: 'Resume PRowlet? Reviews start again when the schedule allows.',
        confirm: 'Resume',
      }
  }
}

/** The one request an action makes: its path (built from the checked parts) and the fixed body. */
export function actionRequest(action) {
  const path = PULL_ACTIONS.includes(action.kind)
    ? `/api/${action.kind}/${action.repo}/${action.number}`
    : `/api/${action.kind}`
  return { path, body: '{}' }
}

const ACTION_UNREADABLE = 'PRowlet could not do that: its answer could not be read.'
/** What an error status says when its body carries no sentence of its own. */
const ACTION_REFUSED = {
  400: 'PRowlet could not do that: it did not understand the request.',
  404: 'PRowlet has no record of this pull request.',
  413: 'PRowlet could not do that: the request was too large.',
  500: 'PRowlet could not do that: it hit an error.',
}
/**
 * What the page says when an action's answer did not arrive: the request timed out (503) or the connection dropped.
 * The command may still have run, so this is neither a success nor a failure.
 */
export const ACTION_PENDING = 'PRowlet may still be doing that; the screen will show it shortly.'
const ANSWER_MAX = 400

/** How long a notice that is not a failure stays on the screen. */
export const NOTICE_FADE_MS = 15000

/**
 * The window's own sentence for each known result of the four actions; the commands print these for a terminal, where
 * they point at other terminal commands. Each entry is a test on the command's sentence and the window's version.
 */
const WINDOW_SENTENCES = {
  pause: [
    [
      /^paused: /,
      'Paused. No review starts until you resume; requests are still found and queued.',
    ],
    [/^already paused/, 'Already paused. Resume when you want reviews to start again.'],
  ],
  resume: [
    [/^resumed: /, 'Resumed. Reviews start again when the schedule allows.'],
    [/^not paused$/, 'Not paused.'],
  ],
}

/** The sentence the window shows for a command's sentence: its own for a known result, else the command's without backticks. */
function windowSentence(kind, text) {
  for (const [pattern, sentence] of WINDOW_SENTENCES[kind] ?? []) {
    if (pattern.test(text)) return sentence
  }
  return text.replaceAll('`', '')
}

/**
 * What an action's reply means: `signedOut` for a refusal of the session, else `ok` and the sentence to show and say.
 * A failure is shown with a lead in words, so it never relies on colour. A 503, or no reply at all (`status` 0), is
 * `pending`: the action may still be running. `kind` is the action's own name; it picks the window's wording.
 */
export function actionOutcome(status, body, kind) {
  if (status === 403) return { signedOut: true }
  if (status === 503 || status === 0) {
    return { signedOut: false, ok: false, pending: true, say: ACTION_PENDING }
  }
  const text = typeof body === 'object' && body !== null ? body['message'] : null
  const ok = typeof body === 'object' && body !== null ? body['ok'] : null
  if (typeof text !== 'string' || text === '' || typeof ok !== 'boolean') {
    const say = ACTION_REFUSED[status] ?? ACTION_UNREADABLE
    return { signedOut: false, ok: false, say }
  }
  const shown = windowSentence(kind, text)
  const sentence = shown.length > ANSWER_MAX ? `${shown.slice(0, ANSWER_MAX)}...` : shown
  return { signedOut: false, ok, say: ok ? sentence : `Could not do that: ${sentence}` }
}

/** How long to keep an action's notice: a failure stays until the next action or navigation (null); the rest fade. */
export function noticeLifetime(outcome) {
  return outcome.ok || outcome.pending === true ? NOTICE_FADE_MS : null
}

/** One action at a time: `start` says whether this one may begin; `release` frees the place. */
export function newActionGate() {
  let busy = false
  return {
    busy: () => busy,
    start() {
      if (busy) return false
      busy = true
      return true
    },
    release() {
      busy = false
    },
  }
}

// ---------------------------------------------------------------------------------------------
// home

function stateLine(health) {
  if (!health.service.running)
    return {
      word: 'Stopped',
      note: "PRowlet isn't running. Start it from the terminal with: prowlet start",
      class: 'stopped',
    }
  if (health.paused !== null)
    return {
      word: 'Paused',
      note:
        health.paused.by === 'you'
          ? 'You paused reviewing.'
          : 'PRowlet paused reviewing because the usage limit kept coming back.',
      class: 'paused',
    }
  return { word: 'Running', note: null, class: 'running' }
}

/** Pause and Resume are one place on the strip, so they share a key: focus stays on it when one becomes the other. */
export const STRIP_BUTTON_KEY = 'action-strip'

/** The status strip: whether PRowlet is running, what holds reviewing back, the queue and today's work. */
export function statusStrip(health, now) {
  const state = stateLine(health)
  const holds = []
  if (health.adminSwitchedOff) holds.push('An administrator switched Claude off for this account.')
  if (health.breaker !== null) holds.push('Reviews are held after failing several times in a row.')
  if (health.usageLimit !== null)
    holds.push(
      `Reviews wait for the Claude usage limit to end (${absoluteTime(health.usageLimit.until, { withZoneName: true })}).`,
    )
  if (health.throttle !== null) holds.push('Reviews wait out a rate limit.')
  if (health.reserve !== null)
    holds.push('Background checks wait for GitHub requests to come back.')
  if (health.interrupted) holds.push('The service stopped while a review was running.')
  const q = health.queue
  const today = health.today
  const cost =
    today.costUsd === null
      ? ''
      : `, about ${dollars(today.costUsd)} at API prices${today.partial ? ' (some figures missing)' : ''}`
  return panel(
    'status-h',
    'Status',
    null,
    h(
      'div',
      { class: `strip ${state.class}` },
      h(
        'p',
        { class: 'state' },
        h('span', { class: 'dot' }),
        h('span', { class: 'state-word' }, state.word),
      ),
      state.note === null ? null : h('p', { class: 'meta' }, state.note),
      health.lastCheckAt === null
        ? null
        : h('p', { class: 'meta' }, 'Last check ', timeNode(health.lastCheckAt, now)),
      h(
        'p',
        { class: 'meta' },
        `${q.reviewing} reviewing, ${q.queued} queued, ${q.backlog} in the backlog, ${q.failed} failed`,
      ),
      h('p', { class: 'meta' }, `Today: ${plural(today.reviews, 'review', 'reviews')}${cost}`),
      holds.map((text) => h('p', { class: 'meta hold' }, text)),
      health.paused === null
        ? actionButton('pause', STRIP_BUTTON_KEY)
        : actionButton('resume', STRIP_BUTTON_KEY),
    ),
  )
}

/** A panel: a small uppercase header, with a count when it has one, over its body. */
function panel(id, title, count, ...body) {
  return h(
    'section',
    { class: 'panel', 'aria-labelledby': id },
    h('h2', { id }, title, count === null ? null : h('span', { class: 'count' }, String(count))),
    ...body,
  )
}

/** The words that name a pull request in a list: "acme/api#412", or PRowlet itself for a notice that is about PRowlet. */
const pullLabel = (repo, num) =>
  repo === null || repo === undefined ? 'PRowlet' : `${repo}#${num}`

/** The name of a pull request as it is drawn in lists: the repository is cut when it is long, the number never is. */
function pullTag(repo, num, extra = '') {
  const full = pullLabel(repo, num)
  const attrs = { class: `mono label ${extra}`.trim(), title: full }
  return repo === null || repo === undefined
    ? h('span', attrs, full)
    : h('span', attrs, h('span', { class: 'cut' }, repo), `#${num}`)
}

/**
 * A pull request's own text (its title) as a link to its screen here; plain text when it cannot be a link. Long text
 * is cut by the stylesheet and kept whole in `title`.
 */
function pullText(repo, num, key, text, extra) {
  const href = pullHref(repo, num)
  const shown = text === '' ? pullLabel(repo, num) : text
  const attrs = { class: `cut ${extra}`, title: shown }
  return href === null
    ? h('span', attrs, shown)
    : h('a', { ...attrs, href, 'data-key': key }, shown)
}

function card(item, now) {
  return h(
    'li',
    { class: 'item' },
    h(
      'div',
      { class: 'item-main' },
      pullText(item.repo, item.number, `card-${item.id}`, item.title, 'ttl'),
      h(
        'p',
        { class: 'meta' },
        pullTag(item.repo, item.number),
        kindTag(item.kind, item.counts),
        reviewTag(item.review),
        item.why === null ? null : h('span', { class: 'why-text' }, item.why),
        waitNode(item.at, now),
      ),
    ),
    h(
      'div',
      { class: 'item-acts' },
      githubLink(item.repo, item.number, `gh-${item.id}`),
      pullActions(
        item.repo,
        item.number,
        { review: `review-${item.id}`, dismiss: `dismiss-${item.id}` },
        { dismiss: true },
      ),
    ),
  )
}

function recentRow(item, now) {
  const when = timeNode(item.at, now)
  if (when !== null) when.attrs.title = absoluteTime(item.at)
  return h(
    'li',
    { class: 'recent-row' },
    pullTag(item.repo, item.number),
    pullText(item.repo, item.number, `recent-${item.id}`, item.title, 'ttl'),
    kindTag(item.kind, item.counts),
    reviewTag(item.review),
    h('span', { class: 'when' }, when),
  )
}

/** What a list says when its cap cut older entries off. */
export const OLDER_NOT_SHOWN = 'Older entries are not shown.'

/** One quiet line for the items that left Needs you because a newer commit or review replaced them; null when none did. */
function replacedLine(count) {
  if (!Number.isInteger(count) || count < 1) return null
  const [which, verb] = count === 1 ? ['item was', 'it is'] : ['items were', 'they are']
  return h(
    'p',
    { class: 'panel-text quiet' },
    `${count} older ${which} replaced by a newer commit or a newer review, so ${verb} no longer listed.`,
  )
}

/** The Home screen from `/api/inbox`. */
export function homeView(inbox, now) {
  const waiting = inbox.needsYou
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page' }, 'Home'),
    statusStrip(inbox.health, now),
    panel(
      'needs-h',
      'Needs you',
      waiting.length,
      waiting.length === 0
        ? h('p', { class: 'panel-text quiet' }, 'Nothing needs you right now.')
        : h(
            'ul',
            { class: 'list' },
            waiting.map((i) => card(i, now)),
          ),
      inbox.truncated
        ? h(
            'p',
            { class: 'panel-text quiet' },
            'Older items are not shown: only the newest 1000 are looked at.',
          )
        : null,
      replacedLine(inbox.counts.replaced),
    ),
    panel(
      'recent-h',
      'Recent',
      null,
      inbox.recent.length === 0
        ? h('p', { class: 'panel-text quiet' }, 'Nothing finished in the last 24 hours.')
        : h(
            'ul',
            { class: 'list recent' },
            inbox.recent.map((i) => recentRow(i, now)),
          ),
      inbox.recentTruncated ? h('p', { class: 'panel-text quiet' }, OLDER_NOT_SHOWN) : null,
    ),
  ]
}

/** What the live region says after a refresh. */
export function liveSummary(inbox) {
  const n = inbox.needsYou.length
  return n === 0
    ? 'Nothing needs you.'
    : `${plural(n, 'pull request needs', 'pull requests need')} you.`
}

// ---------------------------------------------------------------------------------------------
// the frame around every screen: the sidebar's lists, the status bar and the tab bar. They are drawn from the same
// inbox reply as Home, on every screen, and sit outside the screen that is redrawn.

const SQUARE_CLASS = {
  draft_ready: 'ok',
  needs_you: 'need',
  approved: 'ok',
  no_findings: 'ok',
  posted: 'ok',
  failed: 'bad',
  reminder: 'neu',
}

function sideItem(item, key, hash, withOutcome) {
  const label = pullLabel(item.repo, item.number)
  const href = pullHref(item.repo, item.number)
  const full = item.title === '' ? label : `${label}: ${item.title}`
  const inside = [
    h('span', { class: `sq ${SQUARE_CLASS[item.kind] ?? 'neu'}` }),
    pullTag(item.repo, item.number, 'grow'),
    withOutcome ? h('span', { class: 'oc' }, KIND_WORDS[item.kind] ?? 'Update') : null,
  ]
  return h(
    'li',
    {},
    href === null
      ? h('span', { class: 'side-row', title: full }, inside)
      : h(
          'a',
          {
            class: 'side-row',
            href,
            title: full,
            'data-key': key,
            'aria-current': href === hash ? 'page' : null,
          },
          inside,
        ),
  )
}

/** The sidebar's two lists: the pull requests that need you and the recent ones with how each ended. */
export function sidebarView(inbox, hash) {
  const list = (id, title, items, prefix, withOutcome, none) => [
    h('h2', { id, class: 'sh' }, title, h('span', { class: 'count' }, String(items.length))),
    items.length === 0
      ? h('p', { class: 'side-none' }, none)
      : h(
          'ul',
          { class: 'side-list', 'aria-labelledby': id },
          items.map((i) => sideItem(i, `${prefix}-${i.id}`, hash, withOutcome)),
        ),
  ]
  return [
    ...list('side-need-h', 'Needs you', inbox.needsYou, 'side-need', false, 'Nothing needs you.'),
    ...list('side-recent-h', 'Recent', inbox.recent, 'side-recent', true, 'Nothing recent.'),
  ]
}

/** The status bar: whether PRowlet runs, the queue and today's cost at API prices. */
export function statusBarView(health) {
  const state = stateLine(health)
  const q = health.queue
  const cost = health.today.costUsd
  return compact([
    h(
      'span',
      { class: `sb-state ${state.class}` },
      h('span', { class: 'dot' }),
      h('span', {}, state.word),
    ),
    h(
      'span',
      { class: 'sb-counts' },
      `${q.reviewing} reviewing · ${q.queued} queued · ${q.backlog} backlog · ${q.failed} failed`,
    ),
    h('span', { class: 'sp' }),
    cost === null ? null : h('span', { class: 'sb-cost' }, `${dollars(cost)} today`),
  ])
}

/** What the sidebar lists and the status bar say when the inbox could not be read but the screen's own data could. */
export function frameErrorView() {
  return [h('p', { class: 'side-none' }, 'Could not read the lists.')]
}

/** The top tabs: Home, and the screen that is open when it is not Home. */
export function tabBarView(hash) {
  const route = parseRoute(hash)
  const home = route.name === 'home'
  const [repo, num] = route.title.split(' #')
  return compact([
    h(
      'a',
      { class: 'tab', href: '#/', 'data-key': 'tab-home', 'aria-current': home ? 'page' : null },
      'Home',
    ),
    home || !safeHref(hash)
      ? null
      : h(
          'a',
          {
            class: 'tab',
            href: hash,
            title: route.title,
            'data-key': 'tab-open',
            'aria-current': 'page',
          },
          route.name === 'pull' ? pullTag(repo, Number(num)) : route.title,
        ),
  ])
}

// ---------------------------------------------------------------------------------------------
// one pull request

/** The tabs of a pull request screen, in order. */
export const TABS = ['detail', 'ask']
const TAB_WORDS = { detail: 'Detail', ask: 'Ask' }

/** What the Ask tab says until asking is built. */
export const ASK_SOON = 'Asking about this pull request comes in the next version.'

/** The tab a name stands for; Detail for anything else. */
export function parseTab(name) {
  return TABS.includes(name) ? name : 'detail'
}

/**
 * The tab a key moves to from `current`: the arrows go to the neighbour and wrap round, Home and End go to the ends;
 * null for any other key, which moves nothing.
 */
export function nextTab(current, key) {
  const at = TABS.indexOf(current)
  if (at < 0) return null
  if (key === 'ArrowRight') return TABS[(at + 1) % TABS.length]
  if (key === 'ArrowLeft') return TABS[(at + TABS.length - 1) % TABS.length]
  if (key === 'Home') return TABS[0]
  if (key === 'End') return TABS[TABS.length - 1]
  return null
}

/** What the screen remembers of the last load: which screen, its data and the address it was read for. */
export function loadedScreen(route, data, hash) {
  return { route, data, hash }
}

/** The tab to show after a load: the chosen one while the same address is refreshed, Detail for a new address or none loaded. */
export function tabAfterLoad(last, hash, tab) {
  return last === null || last.hash !== hash ? 'detail' : tab
}

/** Whether a tab may be chosen now: a pull request screen is loaded for this very address, and `name` is another tab. */
export function canSelectTab(last, hash, tab, name) {
  return name !== tab && last !== null && last.route.name === 'pull' && last.hash === hash
}

/**
 * What Esc does to the Menu overlay: nothing unless it is open (and no dialog is); else it closes, and focus goes to the
 * Menu button when it was inside the sidebar (which is about to be hidden).
 */
export function escapeAction(open, focusInside) {
  return { close: open, focusMenu: open && focusInside }
}

/**
 * Whether a screen change should move focus to the page heading (which helps screen-reader users hear where they
 * are): not for the first screen shown, where nobody has navigated yet and the heading would only get a focus ring.
 */
export function newNavigationFocus() {
  let shownBefore = false
  return {
    next() {
      const move = shownBefore
      shownBefore = true
      return move
    },
  }
}

/** The tab row: a real tablist, one tab selected and in the tab order, the others reached by the arrow keys. */
function tabRow(selected) {
  return h(
    'div',
    { class: 'ptabs', role: 'tablist', 'aria-label': 'Pull request' },
    TABS.map((name) =>
      h(
        'button',
        {
          type: 'button',
          role: 'tab',
          class: 'ptab',
          id: `tab-${name}`,
          'aria-selected': name === selected ? 'true' : 'false',
          'aria-controls': 'tabpanel',
          tabindex: name === selected ? '0' : '-1',
          'data-tab': name,
          'data-key': `tab-${name}`,
        },
        TAB_WORDS[name],
      ),
    ),
  )
}

/** The pull request address to copy from a Copy link button's data; null for anything that is not a pull request on GitHub. */
export function copyTarget(data) {
  if (data === null || typeof data !== 'object') return null
  const text = data['number']
  if (typeof text !== 'string' || !NUMBER_TEXT.test(text)) return null
  return githubUrl(data['repo'], Number(text))
}

export const COPIED = 'Copied'
export const COPY_FAILED =
  'Could not copy the link. It is selected in the box below; press Command and C to copy it.'

/**
 * Copies `url` with `writeText` (the clipboard's own function, absent when the browser has none). When that is missing
 * or refuses, `copied` is false and the page shows the link in a read-only box for the owner to copy by hand.
 */
export async function copyLink(url, writeText) {
  if (typeof url === 'string' && typeof writeText === 'function') {
    try {
      await writeText(url)
      return { copied: true, say: COPIED }
    } catch {
      // The clipboard refused: fall through to the box.
    }
  }
  return { copied: false, say: COPY_FAILED }
}

function copyButton(repo, num) {
  if (githubUrl(repo, num) === null) return null
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': 'copy-pull',
      'data-copy': 'link',
      'data-repo': repo,
      'data-number': String(num),
    },
    'Copy link',
    h('span', { class: 'sr' }, ` (${repo} number ${num})`),
  )
}

/** The Detail tab: why it needs you, then what PRowlet's records hold. */
function detailPanels(doc, now, empty, waiting) {
  const rows = (id, title, items) => panel(id, title, null, h('ul', { class: 'rows' }, items))
  return compact([
    empty ? h('p', { class: 'quiet' }, 'PRowlet has no record of this pull request.') : null,
    empty
      ? null
      : panel(
          'why-h',
          'Why it needs you',
          null,
          waiting.length === 0
            ? h('p', { class: 'panel-text quiet' }, 'Nothing is waiting on you here.')
            : waiting.map((n) =>
                h(
                  'div',
                  { class: 'why' },
                  kindTag(n.kind, n.counts),
                  ' ',
                  n.why === null ? null : h('span', {}, n.why),
                  ' ',
                  waitNode(n.at, now),
                ),
              ),
        ),
    doc.jobs.length === 0
      ? null
      : rows(
          'jobs-h',
          'Reviews',
          doc.jobs.map((j) =>
            h(
              'li',
              {},
              `${JOB_WORDS[j.state] ?? 'Unknown'} · commit ${short(j.headSha)} · `,
              timeNode(j.at, now, undefined, true),
            ),
          ),
        ),
    doc.outcomes.length === 0
      ? null
      : rows(
          'out-h',
          'What PRowlet did',
          doc.outcomes.map((o) =>
            h(
              'li',
              {},
              `${OUTCOME_WORDS[o.kind] ?? 'Did something'} · commit ${short(o.headSha)} · `,
              timeNode(o.at, now, undefined, true),
            ),
          ),
        ),
    doc.notifications.length === 0
      ? null
      : rows(
          'notes-h',
          'Notices',
          doc.notifications.map((n) =>
            h(
              'li',
              {},
              kindTag(n.kind, n.counts),
              ' ',
              n.why === null ? null : h('span', {}, `${n.why} `),
              timeNode(n.at, now, undefined, true),
            ),
          ),
        ),
    doc.activity.length === 0
      ? null
      : rows(
          'hist-h',
          'History',
          doc.activity.map((a) => h('li', {}, timeNode(a.at, now, undefined, true), ' ', a.detail)),
        ),
    doc.truncated ? h('p', { class: 'quiet' }, 'Older records are not shown.') : null,
  ])
}

/**
 * The pull request screen from `/api/pull/<owner>/<name>/<number>`: the title and the buttons (Open in GitHub, Copy link,
 * Review again, Dismiss), then the tab row, then the tab that is `tab`. Everything above the tabs is the same for both.
 */
export function pullView(doc, now, tab = 'detail') {
  const name = `${doc.repo} #${doc.number}`
  const title = doc.title || name
  const empty =
    doc.jobs.length === 0 &&
    doc.outcomes.length === 0 &&
    doc.notifications.length === 0 &&
    doc.activity.length === 0
  const waiting = doc.notifications.filter((n) => n.waiting)
  const selected = parseTab(tab)
  return compact([
    h(
      'p',
      { class: 'crumb' },
      h('a', { href: '#/', 'data-key': 'back' }, 'Home'),
      h('span', {}, name),
    ),
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'wrap', title }, title),
    reviewTag(doc.review) === null ? null : h('p', { class: 'meta' }, reviewTag(doc.review)),
    h(
      'div',
      { class: 'acts' },
      githubLink(doc.repo, doc.number, 'gh-pull', true),
      copyButton(doc.repo, doc.number),
      empty
        ? null
        : pullActions(
            doc.repo,
            doc.number,
            { review: 'review-pull', dismiss: 'dismiss-pull' },
            { dismiss: waiting.length > 0 },
          ),
    ),
    tabRow(selected),
    h(
      'div',
      { role: 'tabpanel', id: 'tabpanel', 'aria-labelledby': `tab-${selected}` },
      selected === 'ask'
        ? panel('ask-h', 'Ask', null, h('p', { class: 'panel-text' }, ASK_SOON))
        : detailPanels(doc, now, empty, waiting),
    ),
  ])
}

// ---------------------------------------------------------------------------------------------
// activity, usage, settings

/** The Activity screen from `/api/activity`. */
export function activityView(doc, now) {
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page' }, 'Activity'),
    panel(
      'act-h',
      'History',
      null,
      doc.activity.length === 0
        ? h('p', { class: 'panel-text quiet' }, 'Nothing has happened yet.')
        : h(
            'ul',
            { class: 'list act' },
            doc.activity.map((a) =>
              h(
                'li',
                { class: 'act-row' },
                h('span', { class: 'when' }, timeNode(a.at, now, undefined, true)),
                h(
                  'span',
                  { class: 'rr' },
                  a.repo === null ? null : [pullName(a.repo, a.number, `act-${a.id}`), ' '],
                  a.detail,
                ),
              ),
            ),
          ),
      doc.truncated ? h('p', { class: 'panel-text quiet' }, OLDER_NOT_SHOWN) : null,
    ),
  ]
}

function totalsRow(label, t) {
  const tokens = t.outputTokens === null ? 'not reported' : number(t.outputTokens)
  const cost = t.costUsd === null ? 'not reported' : dollars(t.costUsd)
  return h(
    'tr',
    {},
    h('th', { scope: 'row' }, label),
    h('td', {}, plural(t.attempts, 'attempt', 'attempts')),
    h('td', {}, tokens),
    h('td', {}, cost),
  )
}

/**
 * A stable key for each attempt row. The rows carry no id, so the key is what names an attempt: pull request, attempt
 * number and time. A new attempt is added at the top and shifts every position, but not these keys. Two rows with the
 * same three values (not seen in practice) are told apart by their order among the equals.
 */
export function attemptKeys(attempts) {
  const seen = new Map()
  return attempts.map((a) => {
    const base = `use-${a.repo}#${a.number}-${a.attempt}-${a.at}`
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}-${count}`
  })
}

/** The Usage screen from `/api/usage`. */
export function usageView(doc, now) {
  const keys = attemptKeys(doc.attempts)
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page' }, 'Usage'),
    h(
      'p',
      { class: 'quiet' },
      'What reviews used of your Claude. Dollars are what the same use would cost at API prices, not a bill.',
    ),
    panel(
      'tot-h',
      'Totals',
      null,
      h(
        'div',
        { class: 'tw' },
        h(
          'table',
          {},
          h(
            'thead',
            {},
            h(
              'tr',
              {},
              ['Period', 'Attempts', 'Output tokens', 'API-equivalent cost'].map((c) =>
                h('th', { scope: 'col' }, c),
              ),
            ),
          ),
          h(
            'tbody',
            {},
            totalsRow('Today', doc.totals.today),
            totalsRow('Last 7 days', doc.totals.last7Days),
            totalsRow(`Last ${doc.windowDays} days`, doc.totals.last30Days),
          ),
        ),
      ),
    ),
    panel(
      'att-h',
      'Attempts',
      null,
      doc.attempts.length === 0
        ? h('p', { class: 'panel-text quiet' }, 'No review has run in this period.')
        : h(
            'div',
            { class: 'tw' },
            h(
              'table',
              {},
              h(
                'thead',
                {},
                h(
                  'tr',
                  {},
                  [
                    'When',
                    'Pull request',
                    'Attempt',
                    'Result',
                    'Output tokens',
                    'API-equivalent cost',
                  ].map((c) => h('th', { scope: 'col' }, c)),
                ),
              ),
              h(
                'tbody',
                {},
                doc.attempts.map((a, row) =>
                  h(
                    'tr',
                    {},
                    h('td', {}, timeNode(a.at, now, undefined, true)),
                    h('td', {}, pullName(a.repo, a.number, keys[row])),
                    h('td', {}, String(a.attempt)),
                    h('td', {}, ATTEMPT_WORDS[a.outcome] ?? 'Unknown'),
                    h(
                      'td',
                      {},
                      a.totals.outputTokens === null
                        ? 'not reported'
                        : number(a.totals.outputTokens),
                    ),
                    h(
                      'td',
                      {},
                      a.totals.costUsd === null ? 'not reported' : dollars(a.totals.costUsd),
                    ),
                  ),
                ),
              ),
            ),
          ),
      doc.truncated
        ? h(
            'p',
            { class: 'panel-text quiet' },
            `${OLDER_NOT_SHOWN} The totals above count all of them.`,
          )
        : null,
    ),
  ]
}

const yesNo = (value) => (value ? 'On' : 'Off')
const orNone = (value, none) =>
  value === null || value === undefined || value === '' ? none : String(value)

function group(id, title, rows) {
  return panel(
    id,
    title,
    null,
    h(
      'dl',
      { class: 'summary' },
      rows.map(([term, value]) => h('div', {}, h('dt', {}, term), h('dd', {}, value))),
    ),
  )
}

/** The Settings screen from `/api/settings`: shown, never changed. */
export function settingsView(doc) {
  const repos = doc.watch.repos.map((r) => {
    const parts = [
      r.publish === null ? null : `publish ${r.publish}`,
      r.approve === null ? null : `approve ${yesNo(r.approve).toLowerCase()}`,
      r.teams === null ? null : `team requests ${yesNo(r.teams).toLowerCase()}`,
    ].filter((p) => p !== null)
    return [r.pattern, parts.length === 0 ? 'default settings' : parts.join(', ')]
  })
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page' }, 'Settings'),
    h('p', { class: 'big' }, 'Change settings in the terminal.'),
    h('p', { class: 'quiet' }, 'This window only shows them; it never changes a setting.'),
    group('s-acct', 'Account', [['GitHub account', doc.account]]),
    group('s-watch', 'What PRowlet watches', [
      [
        'Repositories',
        doc.watch.allow === 'all'
          ? 'Every repository where your review is requested'
          : 'Only the ones listed below',
      ],
      ...(repos.length === 0 ? [['Listed repositories', 'None']] : repos),
      ['Skipped labels', orNone(doc.watch.skipLabels.join(', '), 'None')],
      ['Skipped authors', orNone(doc.watch.skipAuthors.join(', '), 'None')],
      ['Safety-net search', `every ${doc.watch.safetyNetMinutes} minutes`],
    ]),
    group('s-sched', 'Schedule', [
      ['Time zone', doc.schedule.timeZone],
      ['Reviews per day', orNone(doc.schedule.dailyCap, 'No limit')],
      ['Quiet hours', orNone(doc.schedule.quietHours, 'None')],
      ['Wait while a Claude Code session is open', yesNo(doc.schedule.waitForInteractive)],
      [
        'When open sessions cannot be detected',
        doc.schedule.whenInteractiveUnknown === 'wait' ? 'Wait' : 'Run',
      ],
      [
        'Spend limit per review',
        doc.schedule.reviewBudgetUsd === null ? 'None' : dollars(doc.schedule.reviewBudgetUsd),
      ],
      ['Model', orNone(doc.schedule.reviewModel, 'Your Claude default')],
    ]),
    group('s-notify', 'Notifications', [
      ['Desktop notifications', yesNo(doc.notify.macos)],
      ['Webhook', doc.notify.webhook ? 'Set' : 'Not set'],
    ]),
    group('s-other', 'Other', [
      [
        'Clone store size limit',
        doc.clonesMaxGib === null ? 'No limit' : `${doc.clonesMaxGib} GiB`,
      ],
      ['Window port', String(doc.windowPort)],
      ...doc.other.map((line) => ['Set', line]),
    ]),
  ]
}

/** A one-paragraph screen: a title and a sentence. */
export function messageView(title, text) {
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page' }, title),
    h('p', { class: 'big' }, text),
  ]
}

// ---------------------------------------------------------------------------------------------
// the page's behaviour, as functions: which screen an address names, what the live region says, the banner, and the
// counter that drops a reply that arrives after a newer request. app.js only connects them to the page.

const PULL_HASH = /^#\/pull\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})\/([1-9][0-9]{0,8})$/
const CODE_HASH = /^#c=([A-Za-z0-9_-]{16,128})$/
const dotted = (part) => part === '.' || part === '..'

/** The one-time code an address carries as `#c=<code>`; null when it carries none. */
export function codeFromHash(hash) {
  return CODE_HASH.exec(hash)?.[1] ?? null
}

/**
 * What the page does when its address changes: post the code when the address carries one (a `--print` address pasted
 * into a tab that is already open only changes the fragment, so the page is not loaded again), else show the screen.
 */
export function hashAction(hash) {
  const code = codeFromHash(hash)
  return code === null ? { kind: 'show' } : { kind: 'signIn', code }
}

/**
 * The screen an address names: `name` (which view draws it), `title`, and `api`, the one path it reads. Anything that
 * is not exactly one of the screens is Home; a pull request whose owner or name is `.` or `..` is not a screen, so
 * it can never make the page read another path.
 */
export function parseRoute(hash) {
  const pull = PULL_HASH.exec(hash)
  if (pull !== null && !dotted(pull[1]) && !dotted(pull[2])) {
    const [, owner, name, num] = pull
    return {
      name: 'pull',
      title: `${owner}/${name} #${num}`,
      api: `/api/pull/${owner}/${name}/${num}`,
    }
  }
  if (hash === '#/activity') return { name: 'activity', title: 'Activity', api: '/api/activity' }
  if (hash === '#/usage') return { name: 'usage', title: 'Usage', api: '/api/usage' }
  if (hash === '#/settings') return { name: 'settings', title: 'Settings', api: '/api/settings' }
  return { name: 'home', title: 'Home', api: '/api/inbox' }
}

/** What decides whether a screen must be drawn again: the data without its clock fields, and the minute (the words of "5 minutes ago"). */
export function signatureOf(data, now) {
  return (
    JSON.stringify(data, (name, value) =>
      name === 'generatedAt' || name === 'ageMs' ? undefined : value,
    ) + Math.floor(now / 60000)
  )
}

/** A time of day for the banner and the live region: "15:05" in the zone given (the browser's own when absent). */
export function clockWords(ms, zone) {
  return new Date(ms).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    ...(zone === undefined ? {} : { timeZone: zone }),
  })
}

/** What the page remembers between refreshes: when contact was lost, and the last Home figures it announced against. */
export function newRefreshState() {
  return { failedSince: null, failedAnswered: false, needs: null, service: null }
}

/** The text of the persistent banner while PRowlet cannot be reached; null when it can. */
export function bannerText(state, zone) {
  if (state.failedSince === null) return null
  const since = clockWords(state.failedSince, zone)
  return state.failedAnswered
    ? `PRowlet answered with an error since ${since}. The figures shown are the last it gave.`
    : `Could not reach PRowlet since ${since}`
}

/** What a reply of Home says about the service itself: Running, Paused or Stopped. */
const serviceWord = (inbox) => stateLine(inbox.health).word

/**
 * A refresh that worked. `manual` is the Refresh button: it always says what the screen holds. An automatic refresh
 * says something only when it matters, once: the "Needs you" count went up, the service changed state, or contact
 * came back. Returns the new state and the sentences for the live region.
 */
export function refreshSucceeded(state, route, data, now, { manual, zone } = {}) {
  const say = []
  const next = { ...state, failedSince: null, failedAnswered: false }
  if (state.failedSince !== null) say.push('PRowlet is reachable again.')
  if (route.name === 'home') {
    const needs = data.needsYou.length
    const word = serviceWord(data)
    if (manual) {
      say.push(`${liveSummary(data)} Updated at ${clockWords(now, zone)}.`)
    } else {
      if (state.needs !== null && needs > state.needs) {
        say.push(
          `${plural(needs, 'pull request needs', 'pull requests need')} you now (was ${state.needs}).`,
        )
      }
      if (state.service !== null && word !== state.service) {
        say.push(`PRowlet is now ${word.toLowerCase()}.`)
      }
    }
    next.needs = needs
    next.service = word
  } else if (manual) {
    say.push(`${route.title} updated.`)
  }
  return { state: next, say }
}

/** The service did not answer at all: the connection was refused or lost. */
export class Unreachable extends Error {}

/** The service answered 403: the window's session is no longer accepted. */
export class NeedsOpen extends Error {}

/**
 * One GET of JSON from the service. Only a `fetch` that rejects is `Unreachable`; a refusal (`NeedsOpen`), any other
 * status, and a body that is not JSON all mean the service answered.
 */
export async function fetchJson(fetchFn, path) {
  let reply
  try {
    reply = await fetchFn(path, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
  } catch {
    throw new Unreachable('no answer')
  }
  if (reply.status === 403) throw new NeedsOpen()
  if (!reply.ok) throw new Error(`status ${reply.status}`)
  return reply.json()
}

/** Whether a failed refresh was the service answering badly: anything but a connection that never answered. */
export function answeredBadly(error) {
  return !(error instanceof Unreachable)
}

/** A refresh that failed: the banner stays until one works, and the live region hears of it once (or when the button asks). */
export function refreshFailed(state, now, { manual, answered = false } = {}) {
  const first = state.failedSince === null
  const words = answered
    ? 'PRowlet answered with an error. Try Refresh again; if it stays, the terminal shows prowlet status.'
    : 'Could not reach PRowlet. It may have stopped; the terminal shows prowlet status.'
  return {
    state: {
      ...state,
      failedSince: state.failedSince ?? now,
      failedAnswered: answered,
    },
    say: first || manual ? [words] : [],
  }
}

/** A counter for requests: only the newest one's reply may be drawn. */
export function newRequestCounter() {
  let latest = 0
  return {
    next: () => ++latest,
    isCurrent: (id) => id === latest,
  }
}

/** The focusable nodes of a screen that have no `data-key`, which focus could not be put back on after a redraw. */
export function unkeyedFocusables(nodes) {
  const found = []
  const walk = (node) => {
    if (typeof node !== 'object' || node === null) return
    const focusable =
      (node.tag === 'a' && node.attrs.href !== undefined) ||
      node.tag === 'button' ||
      node.attrs.tabindex !== undefined
    if (focusable && node.attrs['data-key'] === undefined) found.push(node)
    for (const child of node.children) walk(child)
  }
  for (const node of nodes) walk(node)
  return found
}
