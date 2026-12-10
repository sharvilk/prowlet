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
  'aria-hidden',
  'aria-current',
  'aria-live',
  'aria-labelledby',
  'aria-selected',
  'aria-controls',
  'data-tab',
  'data-copy',
  'data-list',
  'data-group',
  'aria-expanded',
  'aria-pressed',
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
    if (name === 'data-list' && !HOME_LISTS.includes(text)) continue
    if (name === 'data-group' && !HOME_GROUPS.includes(text)) continue
    if (
      (name === 'aria-expanded' || name === 'aria-pressed') &&
      text !== 'true' &&
      text !== 'false'
    )
      continue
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

/** The key of the Resume button in the alert, so focus stays on it across a redraw. */
export const ALERT_BUTTON_KEY = 'action-alert'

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

// ---------------------------------------------------------------------------------------------
// Home: five numbers, the one alert, the lists with Needs you grouped by reason, and what PRowlet is doing. Every number
// comes from `inbox.home` and `inbox.health`; a number the service could not compute honestly is not drawn.

/** The lists of the lists panel, in order. */
export const HOME_LISTS = ['needs', 'changes', 'approved', 'none', 'failed']
/** The groups of Needs you, in the order Home lists them. */
export const HOME_GROUPS = [
  'blockers',
  'majors',
  'minors',
  'sensitive',
  'too_big',
  'disagreed',
  'forks',
  'other',
]

const LIST_WORDS = {
  needs: 'Needs you',
  changes: 'Changes asked',
  approved: 'Approved',
  none: 'No findings',
  failed: 'Failed',
}
const LIST_MARKER = {
  needs: 'amber',
  changes: 'blue',
  approved: 'green',
  none: 'grey',
  failed: 'coral',
}
/** The kind of finished review each list shows from the newest finished reviews. */
const LIST_KIND = { changes: 'posted', approved: 'approved', none: 'no_findings', failed: 'failed' }
const GROUP_WORDS = {
  blockers: 'Blockers in drafts',
  majors: 'Majors in drafts',
  minors: 'Minor, nits and questions only',
  sensitive: 'Sensitive or workflow files',
  too_big: 'Too big to review in full',
  disagreed: 'Passes disagreed',
  forks: 'Forks and hidden text',
  other: 'Other',
}
const GROUP_MARKER = {
  blockers: 'coral',
  majors: 'amber',
  minors: 'green',
  sensitive: 'amber',
  too_big: 'amber2',
  disagreed: 'amber3',
  forks: 'coral',
  other: 'grey',
}

/** What the page remembers of Home between refreshes: the list on show, and the groups opened (`null`: the first one). */
export function newHomeUi() {
  return { list: 'needs', open: null }
}

/** The state after a list is chosen; unchanged for a name that is not one. */
export function chooseList(ui, name) {
  return HOME_LISTS.includes(name) ? { ...ui, list: name } : ui
}

/** The state after a group is opened or closed. Before any choice the first group is open, so closing it keeps the others closed. */
export function toggleGroup(ui, key, inbox) {
  if (!HOME_GROUPS.includes(key)) return ui
  const open = ui.open ?? (inbox.home.groups.length === 0 ? [] : [inbox.home.groups[0].key])
  return { ...ui, open: open.includes(key) ? open.filter((k) => k !== key) : [...open, key] }
}

/** A short length of time for a figure: "2 h 5 m", "48 m", "under 1 m". */
export function compactDuration(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000)
  if (minutes < 1) return 'under 1 m'
  if (minutes < 60) return `${minutes} m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} m`
  const days = Math.floor(hours / 24)
  return hours % 24 === 0 ? `${days} d` : `${days} d ${hours % 24} h`
}

/** How long ago, for a row: "22 m", "2 h", "3 d". */
function rowAge(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} m`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h`
  return `${Math.floor(minutes / (24 * 60))} d`
}

const marker = (name) => h('span', { class: `mk ${name}`, 'aria-hidden': 'true' })

function kpi(label, value, ...rest) {
  const [tone, note, line] = rest
  return h(
    'li',
    { class: 'kpi' },
    h('p', { class: 'kpi-l' }, label),
    h(
      'p',
      { class: 'kpi-row' },
      h('span', { class: tone === null ? 'kpi-v' : `kpi-v ${tone}` }, value),
      note === null ? null : h('span', { class: 'kpi-n' }, note),
    ),
    line === null ? null : h('p', { class: 'kpi-s' }, line),
  )
}

/** The five numbers; one that cannot be computed honestly (a median with no review, a cost nobody reported) is left out. */
export function kpiStrip(inbox, now) {
  const k = inbox.home.kpis
  const cut = inbox.truncated ? '+' : ''
  const fresh = k.needsYou.newLastHour
  const oldest = k.queue.oldestQueuedAt
  const today = k.today
  const cells = [
    kpi(
      'Needs you',
      `${number(k.needsYou.total)}${cut}`,
      'amber',
      fresh > 0 ? `${number(fresh)} new in the last hour` : null,
      `${plural(k.needsYou.drafts, 'draft', 'drafts')} · ${k.needsYou.yourCall} your call`,
    ),
    kpi(
      'Queue',
      number(k.queue.queued),
      null,
      k.queue.backlog > 0 ? `${number(k.queue.backlog)} in the backlog` : null,
      oldest === null
        ? 'nothing is waiting'
        : `oldest waiting ${compactDuration(now - Date.parse(oldest))}`,
    ),
    kpi(
      'Reviewed in the last hour',
      number(k.reviewed.lastHour),
      null,
      `${number(k.reviewed.arrivedLastHour)} arrived`,
      'one review at a time',
    ),
    k.wait.medianMs === null
      ? null
      : kpi(
          'Median wait',
          compactDuration(k.wait.medianMs),
          null,
          'last 24 hours',
          `request to review, ${plural(k.wait.reviews, 'review', 'reviews')}`,
        ),
    today.costUsd === null
      ? null
      : kpi(
          'Today',
          dollars(today.costUsd),
          null,
          today.partial ? '(some figures missing)' : null,
          today.dailyCap === null
            ? `${plural(today.reviews, 'review', 'reviews')} started`
            : `${today.reviews} of ${today.dailyCap} reviews started`,
        ),
  ]
  return h('ul', { class: 'kpis', 'aria-label': 'Key numbers' }, compact(cells))
}

const alertLink = (href, words, key) => h('a', { class: 'btn small', href, 'data-key': key }, words)

/**
 * The one alert, or null when nothing is off. In order: PRowlet not running, an administrator's switch-off, reviews
 * held after failing in a row, the usage limit, a pause, a rate limit, background checks held for GitHub requests, then
 * requests arriving much faster than reviews finish. Each says what and why, with at most two actions that exist.
 */
export function homeAlert(inbox) {
  const health = inbox.health
  let title = null
  let text = ''
  let actions = []
  const resume = () => actionButton('resume', ALERT_BUTTON_KEY)
  const activity = () => alertLink('#/activity', 'Open Activity', 'alert-activity')
  const usage = () => alertLink('#/usage', 'Open Usage', 'alert-usage')
  if (!health.service.running) {
    title = 'PRowlet is not running.'
    text = 'Nothing is being found or reviewed. Start it from the terminal with: prowlet start'
    actions = [activity()]
  } else if (health.adminSwitchedOff) {
    title = 'Claude is switched off for this account.'
    text = 'An administrator switched it off, so each review fails until it is switched back on.'
    actions = [activity()]
  } else if (health.breaker !== null) {
    title = 'Reviews are held.'
    text = 'Reviews failed several times in a row, so PRowlet stopped starting new ones.'
    actions = [activity()]
  } else if (health.usageLimit !== null) {
    title = 'Reviews are waiting for the Claude usage limit.'
    text = `The limit ends ${absoluteTime(health.usageLimit.until, { withZoneName: true })}; the queue goes on after that.`
    actions = [usage(), health.paused === null ? null : resume()]
  } else if (health.paused !== null) {
    title = 'Reviewing is paused.'
    text =
      health.paused.by === 'you'
        ? 'No review starts until you resume; requests are still found and queued.'
        : 'PRowlet paused reviewing because the usage limit kept coming back; requests are still found and queued.'
    actions = [resume(), health.paused.by === 'you' ? activity() : usage()]
  } else if (health.throttle !== null) {
    title = 'Reviews are waiting out a rate limit.'
    text = 'Claude is limiting requests; reviews start again when the limit ends.'
    actions = [activity()]
  } else if (health.reserve !== null) {
    title = 'Background checks are waiting for GitHub requests.'
    text = 'PRowlet keeps some of its GitHub requests back; checks start again when they return.'
    actions = [activity()]
  } else if (inbox.home.growing !== null) {
    const g = inbox.home.growing
    title = 'Requests arrive faster than reviews finish.'
    text = `${plural(g.arrived, 'request', 'requests')} arrived and ${plural(g.reviewed, 'review', 'reviews')} finished in the last ${plural(g.hours, 'hour', 'hours')}; ${inbox.home.kpis.queue.queued} wait in the queue.`
    actions = [usage(), activity()]
  }
  if (title === null) return null
  return h(
    'section',
    { class: 'alert', 'aria-labelledby': 'alert-h' },
    h('p', { class: 'alert-text' }, h('strong', { id: 'alert-h' }, `${title} `), text),
    h('div', { class: 'alert-acts' }, compact(actions)),
  )
}

/** The row's own menu: Open in GitHub, Review again and (for an item that waits on you) Dismiss; null when the row has no pull request. */
function rowMenu(repo, num, id, { dismiss }) {
  const link = githubLink(repo, num, `gh-${id}`)
  if (link === null) return null
  return h(
    'details',
    { class: 'row-menu' },
    h(
      'summary',
      { 'data-key': `menu-${id}`, class: 'btn small' },
      'Actions',
      h('span', { class: 'sr' }, ` for ${repo} number ${num}`),
    ),
    h(
      'div',
      { class: 'menu-pop' },
      link,
      pullActions(repo, num, { review: `review-${id}`, dismiss: `dismiss-${id}` }, { dismiss }),
    ),
  )
}

/** A row's title; its repository and number when the pull request has none. */
const titleOf = (row) => (row.title === '' ? pullLabel(row.repo, row.number) : row.title)

function groupRow(row, now) {
  const age = Date.parse(row.at)
  return h(
    'li',
    { class: 'grp-row' },
    pullName(row.repo, row.number, `ref-${row.id}`),
    h('span', { class: 'cut ttl', title: titleOf(row) }, titleOf(row)),
    h('span', { class: 'who cut' }, row.author ?? ''),
    h('time', { class: 'when', datetime: row.at, title: absoluteTime(row.at) }, rowAge(now - age)),
    rowMenu(row.repo, row.number, row.id, { dismiss: true }),
  )
}

function groupMeta(group, now) {
  const repos = group.repos.map((r) => `${r.repo} ${r.count}`).join(' · ')
  const oldest = `oldest ${compactDuration(now - Date.parse(group.oldestAt))}`
  return repos === '' ? oldest : `${repos} · ${oldest}`
}

function groupBlock(group, now, isOpen) {
  const name = GROUP_WORDS[group.key]
  const first = group.rows[0]
  const firstHref = first === undefined ? null : pullHref(first.repo, first.number)
  return h(
    'li',
    { class: isOpen ? 'grp open' : 'grp' },
    h(
      'div',
      { class: 'grp-h' },
      h(
        'button',
        {
          type: 'button',
          class: 'grp-toggle',
          'data-group': group.key,
          'data-key': `group-${group.key}`,
          'aria-expanded': isOpen ? 'true' : 'false',
          'aria-controls': `grp-${group.key}`,
        },
        h('span', { class: 'chev', 'aria-hidden': 'true' }),
        marker(GROUP_MARKER[group.key]),
        h('span', { class: 'grp-name' }, name),
        h('span', { class: 'grp-n' }, String(group.count)),
        h('span', { class: 'grp-meta cut' }, groupMeta(group, now)),
      ),
      firstHref === null
        ? null
        : h(
            'a',
            { class: 'btn small', href: firstHref, 'data-key': `first-${group.key}` },
            'Open first',
            h('span', { class: 'sr' }, ` in ${name}`),
          ),
    ),
    isOpen
      ? h(
          'div',
          { id: `grp-${group.key}`, class: 'grp-body' },
          h(
            'ul',
            { class: 'grp-rows', 'aria-label': name },
            group.rows.map((r) => groupRow(r, now)),
          ),
          group.more > 0 ? h('p', { class: 'grp-more' }, `${group.more} more in this group`) : null,
        )
      : null,
  )
}

function needsBody(inbox, now, ui) {
  const groups = inbox.home.groups
  const open = ui.open ?? (groups.length === 0 ? [] : [groups[0].key])
  return [
    groups.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'Nothing needs you right now.')
      : h(
          'ul',
          { class: 'groups' },
          groups.map((g) => groupBlock(g, now, open.includes(g.key))),
        ),
    inbox.truncated
      ? h(
          'p',
          { class: 'panel-text quiet' },
          'Older items are not shown: only the newest 1000 are looked at.',
        )
      : null,
    replacedLine(inbox.counts.replaced),
  ]
}

function finishedRow(item, now) {
  const when = timeNode(item.at, now)
  if (when !== null) when.attrs.title = absoluteTime(item.at)
  return h(
    'li',
    { class: 'recent-row' },
    pullTag(item.repo, item.number),
    h('span', { class: 'cut ttl', title: titleOf(item) }, titleOf(item)),
    kindTag(item.kind, item.counts),
    h('span', { class: 'when' }, when),
    rowMenu(item.repo, item.number, item.id, { dismiss: false }),
  )
}

function finishedBody(inbox, now, list) {
  const rows = inbox.recent.filter((i) => i.kind === LIST_KIND[list])
  return [
    rows.length === 0
      ? h(
          'p',
          { class: 'panel-text quiet' },
          inbox.recent.length === 0
            ? 'Nothing finished in the last 24 hours.'
            : 'Nothing here in the last 24 hours.',
        )
      : h(
          'ul',
          { class: 'list recent' },
          rows.map((i) => finishedRow(i, now)),
        ),
    inbox.recentTruncated ? h('p', { class: 'panel-text quiet' }, OLDER_NOT_SHOWN) : null,
  ]
}

function listCount(inbox, name) {
  const c = inbox.home.last24h
  const n = {
    needs: c.needsYou,
    changes: c.changesAsked,
    approved: c.approved,
    none: c.noFindings,
    failed: c.failed,
  }[name]
  return name === 'needs' && inbox.truncated ? `${n}+` : String(n)
}

function listsPanel(inbox, now, ui) {
  const list = HOME_LISTS.includes(ui.list) ? ui.list : 'needs'
  return h(
    'section',
    { class: 'panel lists', 'aria-labelledby': 'lists-h' },
    h('h2', { id: 'lists-h', class: 'sr' }, 'Lists'),
    h(
      'div',
      { class: 'list-tabs' },
      h(
        'div',
        {
          class: 'list-tabs-in',
          role: 'group',
          'aria-label': 'Lists, counts are for the last 24 hours',
        },
        HOME_LISTS.map((name) =>
          h(
            'button',
            {
              type: 'button',
              class: name === list ? 'ltab on' : 'ltab',
              'data-list': name,
              'data-key': `list-${name}`,
              'aria-pressed': name === list ? 'true' : 'false',
            },
            marker(LIST_MARKER[name]),
            h('span', { class: 'ltab-name' }, LIST_WORDS[name]),
            h('span', { class: 'ltab-n' }, listCount(inbox, name)),
          ),
        ),
      ),
      h(
        'a',
        { class: 'view-all', href: '#/activity', 'data-key': 'view-all' },
        `View all ${listCount(inbox, list)}`,
        h('span', { class: 'sr' }, ` in ${LIST_WORDS[list]}, opens Activity`),
      ),
    ),
    list === 'needs' ? needsBody(inbox, now, ui) : finishedBody(inbox, now, list),
  )
}

function reviewingPanel(inbox, now) {
  const home = inbox.home
  const running = home.reviewing
  const held = inbox.health.paused !== null ? 'Reviews are paused.' : null
  return h(
    'section',
    { class: 'panel', 'aria-labelledby': 'now-h' },
    h('h2', { id: 'now-h', class: 'ph' }, 'Reviewing now'),
    running.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'Nothing is being reviewed right now.')
      : h(
          'ul',
          { class: 'now-rows' },
          running.map((j, i) =>
            h(
              'li',
              { class: 'now-row' },
              pullName(j.repo, j.number, `now-${i}`),
              h('span', { class: 'cut ttl', title: j.title }, j.title),
              h('span', { class: 'when' }, `started ${durationWords(now - Date.parse(j.at))} ago`),
            ),
          ),
        ),
    running.length === 0
      ? null
      : h(
          'p',
          { class: 'panel-text quiet' },
          'PRowlet records each pass when its review ends, so the pass in progress is not shown.',
        ),
    home.next.length === 0
      ? null
      : h(
          'div',
          { class: 'next' },
          h('p', { class: 'next-h' }, held === null ? 'Next in line' : `Next in line. ${held}`),
          h(
            'ul',
            { class: 'now-rows' },
            home.next.map((j, i) =>
              h(
                'li',
                { class: 'now-row' },
                pullName(j.repo, j.number, `next-${i}`),
                h('span', { class: 'cut ttl', title: j.title }, j.title),
                h('span', { class: 'when' }, `found ${durationWords(now - Date.parse(j.at))} ago`),
              ),
            ),
          ),
          home.nextMore > 0
            ? h('p', { class: 'grp-more' }, `and ${home.nextMore} more queued`)
            : null,
        ),
  )
}

/** The words a screen reader gets for one hour of the chart. */
export function chartWords(bucket) {
  return `Arrived ${bucket.arrived}, reviewed ${bucket.reviewed} at ${bucket.label}`
}

const STEPS = 20
const step = (n, max) => (max === 0 ? 0 : Math.round((n / max) * STEPS))

function chartPanel(inbox) {
  const chart = inbox.home.chart
  const max = Math.max(0, ...chart.flatMap((b) => [b.arrived, b.reviewed]))
  const hours = chart.length
  return h(
    'section',
    { class: 'panel', 'aria-labelledby': 'chart-h' },
    h(
      'h2',
      { id: 'chart-h', class: 'ph' },
      'Arrived vs reviewed',
      h('span', { class: 'ph-n' }, 'per hour'),
    ),
    max === 0
      ? h(
          'p',
          { class: 'panel-text quiet' },
          `No request arrived and no review finished in the last ${hours} hours.`,
        )
      : [
          h(
            'ul',
            { class: 'chart', 'aria-label': `Arrived and reviewed per hour, last ${hours} hours` },
            chart.map((b) =>
              h(
                'li',
                { class: 'col' },
                h('span', { class: 'sr' }, chartWords(b)),
                h(
                  'span',
                  { class: 'bars', 'aria-hidden': 'true' },
                  h('span', { class: `bar arr h${step(b.arrived, max)}` }),
                  h('span', { class: `bar rev h${step(b.reviewed, max)}` }),
                ),
                h('span', { class: 'hr', 'aria-hidden': 'true' }, b.label.replace(/:00$/, '')),
              ),
            ),
          ),
          h(
            'p',
            { class: 'legend' },
            marker('grey'),
            'Arrived (requests found)',
            marker('green'),
            'Reviewed (reviews finished)',
          ),
        ],
  )
}

const DONE_ROWS = [
  ['changesAsked', 'Changes asked', 'blue'],
  ['approved', 'Approved', 'green'],
  ['draftsLeft', 'Drafts left', 'green'],
  ['noFindings', 'No findings', 'grey'],
  ['yourCall', 'Your call', 'amber'],
  ['failed', 'Failed', 'coral'],
]

function donePanel(inbox) {
  const done = inbox.home.doneToday
  const total = DONE_ROWS.reduce((sum, [key]) => sum + done[key], 0)
  const max = Math.max(...DONE_ROWS.map(([key]) => done[key]))
  return h(
    'section',
    { class: 'panel', 'aria-labelledby': 'done-h' },
    h('h2', { id: 'done-h', class: 'ph' }, `Done today · ${number(total)}`),
    total === 0
      ? h('p', { class: 'panel-text quiet' }, 'Nothing finished today.')
      : h(
          'ul',
          { class: 'done-rows' },
          DONE_ROWS.map(([key, words, tone]) =>
            h(
              'li',
              { class: 'done-row' },
              h('span', { class: 'done-l' }, words),
              h(
                'span',
                { class: 'track', 'aria-hidden': 'true' },
                h('span', { class: `fill ${tone} w${step(done[key], max)}` }),
              ),
              h('span', { class: 'done-n' }, number(done[key])),
            ),
          ),
        ),
  )
}

/** The Home screen from `/api/inbox`; `ui` is what the page remembers (the list on show, the groups opened). */
export function homeView(inbox, now, ui = newHomeUi()) {
  const alert = homeAlert(inbox)
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page' }, 'Home'),
    h(
      'div',
      { class: 'home' },
      kpiStrip(inbox, now),
      alert,
      h(
        'div',
        { class: 'home-grid' },
        h('div', { class: 'home-main' }, listsPanel(inbox, now, ui)),
        h(
          'div',
          { class: 'home-side' },
          reviewingPanel(inbox, now),
          chartPanel(inbox),
          donePanel(inbox),
        ),
      ),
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
// the frame around every screen: the top bar's tabs and buttons, the sidebar, the status bar and the owl. They are drawn
// from the same inbox reply as Home, on every screen, and sit outside the screen that is redrawn.

/** The most pull request tabs open at once: past this the tab opened longest ago closes, so the bar never has to scroll. */
export const MAX_TABS = 8
/** The most repositories the sidebar lists; the rest are named in one line. */
export const MAX_SIDE_REPOS = 12

/** The pull request a route names as a tab entry, `{ repo, number }`; null for any other screen. */
export function tabRef(route) {
  return route.name === 'pull' ? { repo: route.repo, number: route.number } : null
}

const sameRef = (a, b) => a.repo === b.repo && a.number === b.number

/** The tabs after `ref` is opened: unchanged when it is already open, else added last; the oldest goes when the cap is passed. */
export function openTab(tabs, ref) {
  if (tabs.some((t) => sameRef(t, ref))) return tabs
  const next = [...tabs, { repo: ref.repo, number: ref.number }]
  return next.slice(Math.max(0, next.length - MAX_TABS))
}

/**
 * Closing `ref`: the tabs without it, and where to go. `go` is null when the closed tab was not the one on screen;
 * else the tab that was next to it (the one before it when it was last), or Home when none is left.
 */
export function closeTab(tabs, ref, activeRef) {
  const at = tabs.findIndex((t) => sameRef(t, ref))
  if (at < 0) return { tabs, go: null }
  const rest = tabs.filter((_, i) => i !== at)
  if (activeRef === null || !sameRef(activeRef, ref)) return { tabs: rest, go: null }
  const neighbour = rest[at] ?? rest[at - 1]
  return {
    tabs: rest,
    go: neighbour === undefined ? '#/' : (pullHref(neighbour.repo, neighbour.number) ?? '#/'),
  }
}

/** The top bar's tabs: Home, then one closable tab for each pull request opened, the one on screen marked. */
export function tabBarView(hash, tabs = []) {
  const route = parseRoute(hash)
  const active = tabRef(route)
  return [
    h(
      'a',
      {
        class: 'tab home',
        href: '#/',
        'data-key': 'tab-home',
        'aria-current': route.name === 'home' ? 'page' : null,
      },
      'Home',
    ),
    ...tabs.map((t) => {
      const href = pullHref(t.repo, t.number)
      if (href === null) return null
      const full = `${t.repo} #${t.number}`
      const on = active !== null && sameRef(active, t)
      return h(
        'span',
        { class: on ? 'tab pr on' : 'tab pr' },
        h(
          'a',
          {
            href,
            title: full,
            'data-key': `tab-${t.repo}#${t.number}`,
            'aria-current': on ? 'page' : null,
          },
          pullTag(t.repo, t.number),
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'tab-x',
            'data-repo': t.repo,
            'data-number': String(t.number),
            'data-key': `tab-x-${t.repo}#${t.number}`,
            'aria-label': `Close ${full}`,
            title: `Close ${full}`,
          },
          '×',
        ),
      )
    }),
  ].filter((n) => n !== null)
}

/** The pull request a tab's close button stands for, from its data attributes; null for anything that is not one. */
export function parseClose(data) {
  if (data === null || typeof data !== 'object') return null
  const repo = data['repo']
  const text = data['number']
  if (typeof repo !== 'string' || typeof text !== 'string' || !NUMBER_TEXT.test(text)) return null
  return githubUrl(repo, Number(text)) === null ? null : { repo, number: Number(text) }
}

/** The top bar's right side: Pause or Resume (through the same confirmation as before), from the health reply. */
export function topActionsView(health) {
  if (health === null) return []
  return [
    health.paused === null
      ? actionButton('pause', TOP_BUTTON_KEY)
      : actionButton('resume', TOP_BUTTON_KEY),
  ]
}
export const TOP_BUTTON_KEY = 'action-top'

/**
 * Whether a key press opens the command palette: K with Meta on macOS or Ctrl elsewhere, nothing else held, no dialog
 * open, and not while typing in a field (input, textarea, select or editable content).
 */
export function isPaletteKey(event, { dialogOpen = false, mac = isMac() } = {}) {
  if (dialogOpen) return false
  if (typeof event.key !== 'string' || event.key.toLowerCase() !== 'k') return false
  if (event.altKey || event.shiftKey) return false
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false
  const target = event.target
  if (target !== null && typeof target === 'object') {
    const tag = String(target.tagName ?? '').toLowerCase()
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return false
    if (target.isContentEditable === true) return false
  }
  return true
}

/** Whether the page runs on macOS (where the shortcut is the Command key); false when the browser does not say. */
function isMac() {
  const nav = globalThis.navigator
  return typeof nav?.platform === 'string' && /^mac/i.test(nav.platform)
}

/** What the search button and the keyboard shortcut say until the command palette exists. */
export const PALETTE_SOON =
  'Jumping to a pull request and running a command from here comes in a later version.'

/**
 * The owl's state, from the inbox reply: `problem` when reviewing cannot run (the service is stopped, reviews are held
 * after failing in a row, the usage limit is on, or an administrator switched Claude off), `paused`, `reviewing`,
 * `needs` when something waits on you, else `idle`. `unknown` when the inbox could not be read. The status bar always
 * says the same in words.
 */
export function owlState(inbox) {
  if (inbox === null) return 'unknown'
  const health = inbox.health
  if (
    !health.service.running ||
    health.breaker !== null ||
    health.usageLimit !== null ||
    health.adminSwitchedOff
  )
    return 'problem'
  if (health.paused !== null) return 'paused'
  if (health.queue.reviewing > 0) return 'reviewing'
  return inbox.needsYou.length > 0 ? 'needs' : 'idle'
}

/** The words beside the owl while it is still for a reason: the status bar's state word for a problem or a pause; empty otherwise. */
export function owlWords(inbox) {
  const state = owlState(inbox)
  return state === 'problem' || state === 'paused' ? barState(inbox.health).word : ''
}

/** What the sidebar's counts are, computed from one inbox reply: the pull requests waiting on you, split, and the true counts of the last day's outcomes. */
export function sideCounts(inbox) {
  const waiting = inbox.needsYou
  const day = inbox.home.last24h
  const repos = new Map()
  for (const item of [...waiting, ...inbox.recent]) {
    if (item.repo === null || item.repo === undefined) continue
    if (!repos.has(item.repo)) repos.set(item.repo, 0)
  }
  for (const item of waiting) {
    if (item.repo !== null && item.repo !== undefined)
      repos.set(item.repo, repos.get(item.repo) + 1)
  }
  return {
    needsYou: waiting.length,
    drafts: waiting.filter((i) => i.kind === 'draft_ready').length,
    blockers: waiting.filter((i) => i.kind === 'draft_ready' && (i.counts?.blocker ?? 0) > 0)
      .length,
    yourCall: waiting.filter((i) => i.kind === 'needs_you').length,
    approved: day.approved,
    changesAsked: day.changesAsked,
    noFindings: day.noFindings,
    failed: day.failed,
    repos: [...repos.entries()]
      .map(([repo, count]) => ({ repo, count }))
      .sort((a, b) => b.count - a.count || (a.repo < b.repo ? -1 : 1)),
  }
}

/**
 * One sidebar row: a link, an optional coloured square marker (the words still carry the meaning), its words, and a
 * count (or none) on the right. `level` indents nested rows; `mono` sets the words in the code font (repositories).
 */
function sideRow(key, href, words, count, level, { marker = null, mono = false } = {}) {
  return h(
    'li',
    {},
    h(
      'a',
      { class: `side-row l${level}`, href, 'data-key': key },
      marker === null ? null : h('span', { class: `mk ${marker}`, 'aria-hidden': 'true' }),
      h('span', { class: mono ? 'cut grow mono' : 'cut grow' }, words),
      count === null ? null : h('span', { class: 'n' }, count),
    ),
  )
}

/** The route of a list that has no screen yet; its page says so. */
export const NEXT_HREF = { people: '#/next/people', bots: '#/next/bots' }

/**
 * The sidebar's lists: what waits on you, what PRowlet posted in the last day, the same waiting items by author (not
 * built yet), and the repositories. A list that has no screen of its own links to Home, which draws the same items.
 * The counts of the outcomes are the true counts of the last 24 hours; the waiting counts are of the waiting items the
 * inbox returns, so a waiting count whose list was cut shows a plus.
 */
export function sidebarView(inbox) {
  const c = sideCounts(inbox)
  const waitCut = inbox.truncated ? '+' : ''
  const group = (id, title, ...rows) => [
    h('h2', { id, class: 'sh' }, title),
    h('ul', { class: 'side-list', 'aria-labelledby': id }, ...rows),
  ]
  const shown = c.repos.slice(0, MAX_SIDE_REPOS)
  const more = c.repos.length - shown.length
  return [
    ...group(
      'side-wait-h',
      'Waiting on you',
      sideRow('side-needs', '#/', 'Needs you', `${c.needsYou}${waitCut}`, 0, { marker: 'amber' }),
      sideRow('side-drafts', '#/', 'Drafts ready', `${c.drafts}${waitCut}`, 1, { marker: 'green' }),
      sideRow('side-blockers', '#/', 'Blockers', `${c.blockers}${waitCut}`, 2, { marker: 'coral' }),
      sideRow('side-call', '#/', 'Your call', `${c.yourCall}${waitCut}`, 1, { marker: 'amber' }),
    ),
    ...group(
      'side-posted-h',
      'Posted, last 24 hours',
      sideRow('side-approved', '#/', 'Approved', String(c.approved), 0, { marker: 'green' }),
      sideRow('side-changes', '#/', 'Changes asked', String(c.changesAsked), 0, {
        marker: 'blue',
      }),
      sideRow('side-none', '#/', 'No findings', String(c.noFindings), 0, { marker: 'grey' }),
      sideRow('side-failed', '#/', 'Failed', String(c.failed), 0, { marker: 'coral' }),
    ),
    ...group(
      'side-author-h',
      'Needs you, by author',
      sideRow('side-people', NEXT_HREF.people, 'People', null, 0, { marker: 'blue' }),
      sideRow('side-bots', NEXT_HREF.bots, 'Bots', null, 0, { marker: 'grey' }),
    ),
    h('h2', { id: 'side-repos-h', class: 'sh' }, 'Repositories'),
    shown.length === 0
      ? h('p', { class: 'side-none' }, 'No repository has anything yet.')
      : h(
          'ul',
          { class: 'side-list', 'aria-labelledby': 'side-repos-h' },
          shown.map((r) =>
            sideRow(`side-repo-${r.repo}`, '#/', r.repo, `${r.count}${waitCut}`, 0, { mono: true }),
          ),
        ),
    more > 0 ? h('p', { class: 'side-none' }, `and ${more} more`) : null,
  ].filter((n) => n !== null)
}

/** The page a list without a screen opens: one plain sentence, and where the same items are today. */
export function comesNextView(route) {
  const what = route.what === 'bots' ? 'Bots' : 'People'
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page' }, what),
    h(
      'p',
      { class: 'big' },
      `Waiting pull requests grouped by author, ${what.toLowerCase()} first, comes in a later version.`,
    ),
    h('p', { class: 'quiet' }, 'Home lists every pull request that needs you today.'),
  ]
}

/** A time of day with its zone's short name, in the browser's own zone: "15:05 PST". */
function clockWithZone(ms) {
  return new Date(ms).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  })
}

/** What the status bar's first word and colour are: the first thing that holds reviewing back, else Paused or Running. */
function barState(health) {
  if (!health.service.running) return { word: 'Stopped', class: 'stopped' }
  if (health.breaker !== null) return { word: 'Failing in a row', class: 'problem' }
  if (health.usageLimit !== null)
    return {
      word: `Usage limit until ${clockWithZone(Date.parse(health.usageLimit.until))}`,
      class: 'problem',
    }
  if (health.adminSwitchedOff) return { word: 'Switched off by an administrator', class: 'problem' }
  if (health.paused !== null) return { word: 'Paused', class: 'paused' }
  return { word: 'Running', class: 'running' }
}

/**
 * The status bar, from the health reply: the state in words, the queue and failures on the left; on the right the GitHub
 * requests left (only while PRowlet holds background checks back for them: it records the figure only then), the
 * usage-limit state and today's cost. Narrow windows drop the queue and the requests, never the usage-limit state or the cost.
 */
export function statusBarView(health) {
  const state = barState(health)
  const q = health.queue
  const cost = health.today.costUsd
  const seg = (text, cls = 'sb-seg') => h('span', { class: cls }, text)
  return [
    h(
      'span',
      { class: `sb-state ${state.class}` },
      h('span', { class: 'dot' }),
      h('span', {}, state.word),
    ),
    seg(`${q.reviewing} reviewing`, 'sb-seg q'),
    seg(`${q.queued} queued`, 'sb-seg q'),
    seg(`${q.backlog} backlog`, 'sb-seg q'),
    seg(`${q.failed} failed`, 'sb-seg q'),
    h('span', { class: 'sp' }),
    health.reserve === null
      ? null
      : seg(`GitHub requests left: ${number(health.reserve.remaining)}`, 'sb-seg q'),
    seg(
      health.usageLimit === null
        ? 'Usage limit: clear'
        : `Usage limit: until ${clockWithZone(Date.parse(health.usageLimit.until))}`,
    ),
    cost === null
      ? null
      : h(
          'span',
          { class: 'sb-cost mono' },
          `${dollars(cost)} today${health.today.partial ? ' (partial)' : ''}`,
        ),
  ].filter((n) => n !== null)
}

/** What the sidebar lists and the status bar say when the inbox could not be read but the screen's own data could. */
export function frameErrorView() {
  return [h('p', { class: 'side-none' }, 'Could not read the lists.')]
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
      repo: `${owner}/${name}`,
      number: Number(num),
    }
  }
  if (hash === '#/next/people' || hash === '#/next/bots')
    return {
      name: 'next',
      title: hash === '#/next/bots' ? 'Bots' : 'People',
      api: '/api/inbox',
      what: hash === '#/next/bots' ? 'bots' : 'people',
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
