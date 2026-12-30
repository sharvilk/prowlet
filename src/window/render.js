// What the PRowlet window shows, as plain functions: data from the local API in, a small tree of nodes out. Nothing here
// touches the page. `toDom` is the only place a node becomes an element, and it sets text with text nodes only, so a
// pull request title or a repository name from outside can never be read as markup. Links are only ever the ones this
// file builds (a screen of this page, or a pull request on GitHub made from a repository name and a number).
import { icon } from './icons.js'
import { OWL_STATES, owl, owlState } from './owl.js'

const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/
// A screen of this page, or on github.com only: a pull request (or one comment or review on it) and a file at a commit.
const SAFE_HREF =
  /^(#\/[A-Za-z0-9._/-]*|https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/(pull\/[1-9][0-9]{0,8}(#(issuecomment-|discussion_r|pullrequestreview-)[1-9][0-9]{0,19})?|blob\/[0-9a-f]{40}\/[A-Za-z0-9%._~!'()*/-]+(#L[1-9][0-9]{0,8})?))$/

/** Whether a link is one this page may carry: the allowed shapes, with no `.` or `..` part in the path. */
export function safeHref(text) {
  return SAFE_HREF.test(text) && !text.split(/[/#]/).some((part) => part === '.' || part === '..')
}
const ATTRIBUTES = new Set([
  'type',
  'data-section',
  'colspan',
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
  'disabled',
  'data-key',
  'aria-label',
  'aria-hidden',
  'aria-current',
  'aria-live',
  'aria-labelledby',
  'aria-describedby',
  'aria-selected',
  'aria-controls',
  'data-tab',
  'data-copy',
  'data-from',
  'data-own',
  'data-list',
  'data-group',
  'data-fold',
  'data-row',
  'data-chip',
  'data-palette',
  'data-finding',
  'data-finding-card',
  'data-head',
  'data-ref',
  'data-dismissed',
  'data-remember',
  'data-note',
  'for',
  'rows',
  'open',
  'aria-expanded',
  'aria-pressed',
  'title',
  'aria-disabled',
  'placeholder',
  'data-ask',
  'data-retry',
])

/** The drawings the window builds: their elements belong to SVG, and take these attributes besides the ones above. */
const SVG_TAGS = new Set(['svg', 'g', 'path', 'circle', 'line', 'rect', 'text'])
const SVG_ATTRIBUTES = new Set([
  'viewBox',
  'preserveAspectRatio',
  'focusable',
  'width',
  'height',
  'transform',
  'd',
  'x',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'x',
  'y',
  'text-anchor',
  'pathLength',
  'stroke-dasharray',
  'stroke-dashoffset',
])

/** What a control of the Ask tab may carry: what it does, and which question and source it means. */
const ASK_VERB = /^(send|retry|earlier|(starter|again|cancel):\d{1,16}|source:\d{1,16}:\d{1,2})$/

/** A node: a tag, its attributes and its children (text or nodes). Falsy children are left out. */
export function h(tag, attrs, ...children) {
  return {
    tag,
    attrs: attrs ?? {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

/** Builds the element for a node in `doc`. Text is always a text node; an attribute outside the fixed list, or a link outside the two allowed kinds, is dropped. */
export function toDom(doc, node) {
  if (typeof node === 'string' || typeof node === 'number') return doc.createTextNode(String(node))
  const drawing = SVG_TAGS.has(node.tag)
  const element = drawing
    ? // the drawing namespace is read from the page's own owl
      doc.createElementNS(doc.querySelector('svg').namespaceURI, node.tag)
    : doc.createElement(node.tag)
  for (const [name, value] of Object.entries(node.attrs)) {
    if (
      !(ATTRIBUTES.has(name) || (drawing && SVG_ATTRIBUTES.has(name))) ||
      value === null ||
      value === undefined ||
      value === false
    )
      continue
    const text = String(value)
    if (name === 'href' && !safeHref(text)) continue
    if (name === 'target' && text !== '_blank') continue
    if (name === 'type' && text !== 'button') continue
    if (name === 'data-action' && !ACTION_KINDS.includes(text)) continue
    if (name === 'data-tab' && !TABS.includes(text)) continue
    if (name === 'data-ask' && !ASK_VERB.test(text)) continue
    if (name === 'aria-disabled' && text !== 'true' && text !== 'false') continue
    if (name === 'data-copy' && !['link', 'findings', ...Object.keys(COMMANDS)].includes(text))
      continue
    if (name === 'data-from' && ![...BACKLOG_ORIGINS, LIMIT_ORIGIN].includes(text)) continue
    if (name === 'data-own' && !OWN_MODES.includes(text)) continue
    if (name === 'data-list' && !HOME_LISTS.includes(text)) continue
    if (name === 'data-group' && !HOME_GROUPS.includes(text)) continue
    if (name === 'data-fold' && !HOME_GROUPS.includes(text)) continue
    if ((name === 'data-finding' || name === 'data-finding-card') && !FINDING_ID_TEXT.test(text))
      continue
    if (name === 'data-head' && !HEAD_TEXT.test(text)) continue
    if (name === 'data-ref' && !REF_TEXT.test(text)) continue
    if (name === 'data-dismissed' && text !== 'yes' && text !== 'no') continue
    if (name === 'data-remember' && text !== 'yes') continue
    if (name === 'data-note' && !NOTE_ID_TEXT.test(text)) continue
    if (name === 'for' && text !== 'note-text') continue
    if (name === 'aria-describedby' && text !== 'note-count') continue
    if (name === 'disabled' && text !== 'true') continue
    if (name === 'rows' && !/^[1-9]$/.test(text)) continue
    if (name === 'open' && text !== 'open') continue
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
export const compact = (list) => list.filter((node) => node !== null && node !== false)

/** The screen of this page for a pull request; null for anything else. */
export function pullHref(repo, number) {
  return githubUrl(repo, number) === null ? null : `#/pull/${repo}/${number}`
}

export const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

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

// The zone every time on the page is shown in: the one PRowlet counts its days in (`schedule.time_zone`), so a time and
// "today" never disagree. Until the service has told the page its zone, the computer's own zone is used.
let shownZone

/** Sets the zone times are shown in; false when it is not a zone the browser knows (the old one stays). */
export function setShownZone(zone) {
  if (zone === shownZone) return false
  if (typeof zone !== 'string' || zone === '') return false
  try {
    new Date(0).toLocaleString('en-US', { timeZone: zone })
  } catch {
    return false
  }
  shownZone = zone
  return true
}

/** The zone times are shown in, once the service has named it; undefined before. */
export const getShownZone = () => shownZone

/** A date and time for people, in the zone given (the page's own zone when absent). */
export function absoluteTime(iso, { zone = shownZone, withZoneName = false } = {}) {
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

/** When the usage limit ends, with its day, since a weekly one ends days from now: "Dec 26, 12:02 AM PST". */
export function limitEnd(iso, { zone = shownZone } = {}) {
  if (typeof iso !== 'string' || !ISO.test(iso)) return ''
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(zone === undefined ? {} : { timeZone: zone }),
  })
}

/** `checking now` or `next check 10:37 AM PST`, with the day when it is not the end's; null when no check is known. */
function limitCheck({ until, nextCheckAt, checking }) {
  if (checking === true) return 'checking now'
  if (typeof nextCheckAt !== 'string' || !ISO.test(nextCheckAt)) return null
  const sameDay = absoluteDate(nextCheckAt) === absoluteDate(until)
  return `next check ${sameDay ? clockWithZone(Date.parse(nextCheckAt)) : limitEnd(nextCheckAt)}`
}

/**
 * The same with the next check, else "or sooner" while PRowlet keeps asking whether Claude answers again: not while it
 * is paused or stopped.
 */
export function limitEndWords(health) {
  const end = limitEnd(health.usageLimit.until)
  const check = limitCheck(health.usageLimit)
  if (check !== null) return `${end} · ${check}`
  const asks = (health.paused ?? null) === null && health.service?.running !== false
  return asks ? `${end} or sooner` : end
}

/** A date alone, for people, in the page's zone: `Dec 16, 2026`. */
export function absoluteDate(iso, { zone = shownZone } = {}) {
  if (typeof iso !== 'string' || !ISO.test(iso)) return ''
  const options = { dateStyle: 'medium', ...(zone === undefined ? {} : { timeZone: zone }) }
  return new Date(iso).toLocaleString('en-US', options)
}

/** A time as an element: its words (and, when asked, the date and time too), with the exact time for programs. */
export function timeNode(iso, now, withDate) {
  const words = agoWords(iso, now)
  if (words === '') return null
  return h(
    'time',
    { datetime: iso, title: absoluteTime(iso) },
    words,
    withDate ? h('span', { class: 'abs' }, absoluteTime(iso)) : null,
  )
}

export const number = (n) => new Intl.NumberFormat('en-US').format(n)
const cents = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})
export const dollars = (n) => `$${cents.format(n)}`

const KIND_WORDS = {
  draft_ready: 'Draft ready',
  needs_you: 'Needs you',
  approved: 'Approved',
  no_findings: 'No findings',
  posted: 'Comment posted',
  requested: 'Changes asked',
  failed: 'Review failed',
  reminder: 'Reminder',
}
const KIND_CLASS = {
  draft_ready: 't-draft',
  needs_you: 't-need',
  approved: 't-ok',
  no_findings: 't-ok',
  posted: 't-ok',
  requested: 't-req',
  failed: 't-warn',
  reminder: 't-neu',
}
const SEVERITIES = ['blocker', 'major', 'minor', 'nit', 'question']

/** The findings of a review in words: "2 findings (1 major, 1 minor)"; null when there are none. */
export function findingWords(counts) {
  if (counts === null || typeof counts !== 'object') return null
  const parts = SEVERITIES.filter((s) => Number.isInteger(counts[s]) && counts[s] > 0).map(
    (s) => `${counts[s]} ${counts[s] === 1 ? s : `${s}s`}`,
  )
  const total = SEVERITIES.reduce(
    (sum, s) => sum + (Number.isInteger(counts[s]) ? counts[s] : 0),
    0,
  )
  if (total === 0) return null
  return `${plural(total, 'finding', 'findings')} (${parts.join(', ')})`
}

/** What the summary of a request for changes starts with; the one test the window uses to tell a request from a Comment. */
export const REQUEST_SUMMARY_PREFIX = 'Requested changes: '

/** The kind a screen shows for a notice: a posted review whose summary says it is a request for changes is `requested`, never a Comment. */
export const shownKind = (kind, why) =>
  kind === 'posted' && typeof why === 'string' && why.startsWith(REQUEST_SUMMARY_PREFIX)
    ? 'requested'
    : kind

/** A notification's kind in words, as plain text. */
export const kindWords = (kind, why) => KIND_WORDS[shownKind(kind, why)] ?? 'Update'

const SEVERITY_ORDER = ['blocker', 'major', 'minor', 'nit', 'question']
export const SEVERITY_MARKER = {
  blocker: 'coral',
  major: 'amber',
  minor: 'blue',
  nit: 'nit',
  question: 'purple',
}

/** "1 nit", "4 nits", "2 major": a count of one severity in the words every screen uses. */
export const severityCount = (severity, count) =>
  `${count} ${count > 1 && (severity === 'nit' || severity === 'question') ? `${severity}s` : severity}`

/** A length of time as a table's figure: "<1 m" where the words would not fit, read out as "under 1 minute". */
export const shortFigure = (words) =>
  words === 'under 1 m'
    ? [
        h('span', { 'aria-hidden': 'true' }, '<1 m'),
        h('span', { class: 'sr said' }, 'under 1 minute'),
      ]
    : words

const NOT_APPROVED = 'Not approved because: '

/** A held approval's sentence for a narrow column: the reason first, without the words before it. */
export const shortWhy = (why) =>
  typeof why === 'string' && why.startsWith(NOT_APPROVED)
    ? why.slice(NOT_APPROVED.length).replace(/^./, (c) => c.toUpperCase())
    : why

/** The severities of a review's counts as coloured squares and words: "1 blocker  2 major". */
export function severityParts(counts) {
  if (counts === null || typeof counts !== 'object') return []
  return SEVERITY_ORDER.filter((s) => Number.isInteger(counts[s]) && counts[s] > 0).map((s) =>
    h('span', { class: 'sev' }, marker(SEVERITY_MARKER[s]), severityCount(s, counts[s])),
  )
}

/** Whether a held item's headline is its reason (`[notify] headline = "reason_only"`), which is shown once, as the reason. */
export const headlineIsReason = (headline, why) =>
  typeof headline === 'string' && typeof why === 'string' && why.startsWith(headline)

/**
 * The tag of a notification: its words, and for a draft how many findings it holds. A held item carries its own
 * words as `headline`; when those are its reason there is no tag, since the reason stands beside it.
 */
export function kindTag(kind, counts, why = null, headline = undefined) {
  if (headlineIsReason(headline, why)) return null
  const shown = shownKind(kind, why)
  const words = headline ?? KIND_WORDS[shown] ?? 'Update'
  const findings = kind === 'draft_ready' ? findingWords(counts) : null
  return h(
    'span',
    { class: `tag ${KIND_CLASS[shown] ?? 't-neu'}` },
    findings === null ? words : `${words} · ${findings}`,
  )
}

/** The note of a first review that waits for its head to stand still; empty when it is not waiting. */
function stillHead(review) {
  return Number.isInteger(review.waitMinutes) && review.waitMinutes > 0
    ? ` · waiting for the head to stand still (${review.waitMinutes} min left)`
    : ''
}

// Whether the service runs, as the page last heard. A stopped service reviews nothing, whatever a record still says.
let serviceRunning = true

/** Keeps whether the service runs; true when that changed, so what is drawn must be drawn again. */
export function setServiceRunning(running) {
  if (typeof running !== 'boolean' || running === serviceRunning) return false
  serviceRunning = running
  return true
}

// Whether the page has lost the service: it does not answer, or answers with errors. What is drawn is then the past.
let connectionLost = false

/** Keeps whether contact is lost; true when that changed, so what is drawn must be drawn again. */
export function setConnectionLost(lost) {
  if (lost === connectionLost) return false
  connectionLost = lost
  return true
}

/** "Reviewing now" as it must be said once nothing newer can be read. */
const lastReadWords = (words) => `${words.replace(/ now$/, '')} when last read`

/**
 * The words for a review said to be under way: themselves while the service runs and answers, "Interrupted" once it has
 * stopped, and in the past form while it cannot be reached.
 */
export function runningWords(words, running = serviceRunning) {
  if (!running) return 'Interrupted'
  return connectionLost ? lastReadWords(words) : words
}

export const isConnectionLost = () => connectionLost

/** What a queued review of the owner's own pull request says while it gives way (the words `stateWords.ts` has). */
export const OWN_WAITS_WORDS = "your own, after your colleagues' ones"
const ownWaits = (review) => (review.own === true ? ` · ${OWN_WAITS_WORDS}` : '')

/** Why a queued review cannot start beside the ones under way (the words `stateWords.ts` has). */
export const WAITS_WORDS = {
  places: 'waits for a free place',
  same_pull: 'waits for its review now running',
  big: 'waits for the big review now running',
  left: 'waits for a review a restart left behind',
  retry: 'tries again when the reviews beside it end',
  own_place: 'your own, leaving one place free',
}
/** Those words for a job, or null; a service that stopped reads nothing, so nothing waits for it. */
export const waitsWords = (job) =>
  serviceRunning && Object.hasOwn(WAITS_WORDS, job.waits) ? WAITS_WORDS[job.waits] : null
const waitsAfter = (review) => {
  const words = waitsWords(review)
  return words === null ? '' : ` · ${words}`
}

/** What a pull request's review is doing now: queued (with its place in line) or being reviewed; null when neither. */
export function reviewWords(review) {
  if (review === null || typeof review !== 'object') return null
  if (review.state === 'reviewing') return runningWords('Reviewing now')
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
    }${ownWaits(review)}${waitsAfter(review)}${held}${stillHead(review)}`
  }
  return null
}

/** The same, for a pull request that already has a result: its next review is "again". */
export function againWords(review) {
  if (review === null || review === undefined || typeof review !== 'object') return null
  if (review.state === 'reviewing') return runningWords('Reviewing again')
  if (review.state !== 'queued') return null
  const held =
    review.held === 'paused'
      ? ' (reviews are paused)'
      : review.held === 'usage_limit'
        ? ' (waiting for the usage limit)'
        : ''
  return `${
    Number.isInteger(review.place) && review.place > 0
      ? `Queued again · place ${review.place}`
      : 'Queued again'
  }${ownWaits(review)}${waitsAfter(review)}${held}${stillHead(review)}`
}

/** The small tag a list row carries while its pull request is queued for another review or being reviewed again; null otherwise. */
export function againTag(review) {
  const words = againWords(review)
  return words === null
    ? null
    : h(
        'span',
        { class: 'tag t-neu', title: 'PRowlet will review this pull request again.' },
        words,
      )
}

export const ATTEMPT_WORDS = { done: 'Completed', failed: 'Failed', stopped: 'Stopped' }

/**
 * A repository's name in parts for a place that may have no room for all of it: the owner, the slash and the
 * repository's own name. The owner gives way first (and, under three letters, goes with its slash: the page measures
 * that), the repository's name only after it. The parts read as the full name in one line.
 */
export function repoName(repo) {
  const slash = repo.indexOf('/')
  const tail = slash < 0 ? [repo] : [h('span', { class: 'rslash' }, '/'), repo.slice(slash + 1)]
  return h(
    'span',
    { class: 'rname' },
    slash < 0 ? null : h('span', { class: 'rhead' }, repo.slice(0, slash)),
    h('span', { class: 'rtail' }, ...tail),
  )
}

/**
 * The words for each repository in a list at the side: without the owner when every one of them has the same. The full
 * name stays in the tooltip and the link of whatever holds it.
 */
export function ownerless(repos) {
  const owners = new Set(repos.map((r) => r.split('/')[0]))
  const [owner] = owners
  return (repo) =>
    owners.size === 1 && repo.startsWith(`${owner}/`) ? repo.slice(owner.length + 1) : repo
}

const oneLine = (text) => text.replace(/\s*\n\s*/g, '')

/**
 * The words to put on the clipboard for a selection that holds drawn names. A name is drawn in parts that give way one
 * before the other, and a browser copies each part on a line of its own: each name is put back on one line. `names` is
 * each selected name as the browser would copy it; with `inside` the whole selection is within one name.
 */
export function copiedText(selected, names, inside = false) {
  if (inside) return oneLine(selected)
  return names.reduce((text, name) => text.replaceAll(name, oneLine(name)), selected)
}

/**
 * A pull request's name as a link to its screen here; plain text when it cannot be a link. `key` is the link's
 * stable place in its screen, so keyboard focus survives the screen being drawn again.
 */
export function pullName(repo, num, key) {
  // a row about a repository alone (a note kept or removed) has no number: the repository's name is all of it
  const noNumber = num === null || num === undefined
  const label = repo === null || repo === undefined ? 'PRowlet' : noNumber ? repo : `${repo}#${num}`
  const href = noNumber ? null : pullHref(repo, num)
  // the owner gives way first when the column is narrow; "#number" is its own part that never shrinks
  const parts =
    repo === null || repo === undefined
      ? label
      : noNumber
        ? repoName(repo)
        : [repoName(repo), h('span', { class: 'rnum' }, `#${num}`)]
  return href === null
    ? h('span', { class: 'repo', title: label }, parts)
    : // drawn in parts, so a screen reader is given the name whole
      h('a', { class: 'repo', href, title: label, 'aria-label': label, 'data-key': key }, parts)
}

export function githubLink(repo, num, key, primary = false) {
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
// actions: the things the window may ask the service to do. A button carries only which action it is and, for the ones
// that name a pull request, the repository and number it was drawn for (and, for a finding, its id, its `ref` and the
// head of the review record it was drawn from); `parseAction` checks them again before anything is asked, and
// `actionRequest` builds the one path from them. The only text of the owner's own in a request is a finding's reason
// and a note.

/** The actions, in the words of the buttons. */
export const ACTION_KINDS = [
  'pause',
  'resume',
  'review-again',
  'dismiss',
  'post-draft',
  'dismiss-finding',
  'undismiss-finding',
  'add-note',
  'remove-note',
]
const PULL_ACTIONS = ['review-again', 'dismiss', 'post-draft']
/** What a review of the owner's own pull request does with what it finds (`OwnMode`). */
const OWN_MODES = ['private', 'post']
/** The dialog of "Review again" for the owner's own pull request. */
const ownReviewAgain = (name, own) =>
  `Review ${name} again? It costs one review of the latest commit${
    own === 'post' ? ' and posts it as a Comment.' : '. Nothing goes to GitHub.'
  }`
const UNCHANGED_COMMIT =
  'At an unchanged commit, asking again cannot clear a serious finding; dismiss it if you disagree.'
/** What a Review now button from the Backlog list carries, so its confirmation can say the pull request was never reviewed. */
export const BACKLOG_ORIGIN = 'backlog'
/** The same, for a pull request a notification found after the first start that was already open before it. */
export const BACKLOG_LATER_ORIGIN = 'backlog-later'
const BACKLOG_ORIGINS = [BACKLOG_ORIGIN, BACKLOG_LATER_ORIGIN]
/** What the Check now button carries: a resume asked for during a usage-limit wait, which its confirmation words. */
const LIMIT_ORIGIN = 'limit'
/** The two actions on one finding of a pull request. */
export const FINDING_ACTIONS = ['dismiss-finding', 'undismiss-finding']
/** The two actions on a repository's notes. */
export const NOTE_ACTIONS = ['add-note', 'remove-note']
/** The most characters of a note the command keeps; shown beside the field. */
export const NOTE_MAX = 500
const NOTE_ID_TEXT = /^m-[0-9a-f]{8}$/
const NUMBER_TEXT = /^[1-9][0-9]{0,8}$/
const FINDING_ID_TEXT = /^[FD][1-9][0-9]{0,3}$/
const HEAD_TEXT = /^[0-9a-f]{40}$/
const REF_TEXT = /^[0-9a-f]{8}$/
/** The most characters of a reason the command keeps. */
export const REASON_MAX = 300
/** How many characters a text holds as the command counts them: one for each character, not each code unit. */
export const charCount = (text) => Array.from(text).length
/** The words under a field: how much of its limit the text uses, and by how much it is over. */
export const countWords = (length, max) =>
  length > max
    ? `${length} of ${max} characters: ${length - max} too many`
    : `${length} of ${max} characters`
const BUTTON_WORDS = {
  pause: 'Pause',
  resume: 'Resume',
  'review-again': 'Review again',
  dismiss: 'Dismiss',
  'post-draft': 'Post as a Comment review',
  'dismiss-finding': 'Dismiss finding',
  'undismiss-finding': 'Undo dismissal',
  'add-note': 'Keep this note',
  'remove-note': 'Remove note',
}
const REMEMBER_WORDS = 'Remember this'

/** A button for an action; for a pull request action, its repository and number ride along and a hidden phrase names them. */
export function actionButton(kind, key, pull, fromBacklog = null) {
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': key,
      'data-action': kind,
      'data-repo': pull === undefined ? null : pull.repo,
      'data-number': pull === undefined ? null : String(pull.number),
      'data-from': fromBacklog,
      'data-own': pull?.own ?? null,
    },
    fromBacklog === null ? BUTTON_WORDS[kind] : 'Review now',
    pull === undefined ? null : h('span', { class: 'sr' }, ` (${pull.repo} number ${pull.number})`),
  )
}

/** During a usage-limit wait: the resume action, which asks Claude at once whether it answers again. */
export const checkNowButton = (key) =>
  h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': key,
      'data-action': 'resume',
      'data-from': LIMIT_ORIGIN,
    },
    'Check now',
  )

/** A button for an action on one finding: it carries the finding's id and `ref` and the head of the record they were read from. */
export function findingButton(kind, key, pull, finding) {
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': key,
      'data-action': kind,
      'data-repo': pull.repo,
      'data-number': String(pull.number),
      'data-finding': finding.id,
      'data-head': finding.head,
      'data-ref': finding.ref,
    },
    BUTTON_WORDS[kind],
    h('span', { class: 'sr' }, ` (finding ${finding.id} of ${pull.repo} number ${pull.number})`),
  )
}

/** The button that dismisses a finding and keeps the reason as a note; it asks the same dialog as Dismiss, with the note's words. */
export function rememberButton(key, pull, finding) {
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': key,
      'data-action': 'dismiss-finding',
      'data-remember': 'yes',
      'data-repo': pull.repo,
      'data-number': String(pull.number),
      'data-finding': finding.id,
      'data-head': finding.head,
      'data-ref': finding.ref,
    },
    REMEMBER_WORDS,
    h('span', { class: 'sr' }, ` (finding ${finding.id} of ${pull.repo} number ${pull.number})`),
  )
}

/** The button that removes one note of a repository; its note's text is read from the screen's document when the dialog opens. */
export function removeNoteButton(key, repo, id) {
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': key,
      'data-action': 'remove-note',
      'data-repo': repo,
      'data-note': id,
    },
    BUTTON_WORDS['remove-note'],
    h('span', { class: 'sr' }, ` (note ${id} of ${repo})`),
  )
}

/** The action buttons of a pull request: review again, and (when something waits on you) dismiss. */
export function pullActions(repo, num, keys, { dismiss, review = true, backlog = null, own }) {
  if (githubUrl(repo, num) === null) return []
  // a list row of the owner's own says so, for its dialog
  const pull = { repo, number: num, own }
  return [
    review ? actionButton('review-again', keys.review, pull, backlog) : null,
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
  if (NOTE_ACTIONS.includes(kind)) {
    const home = data['repo']
    if (typeof home !== 'string' || githubUrl(home, 1) === null) return null
    if (kind === 'add-note') return { kind, repo: home }
    const note = data['note']
    if (typeof note !== 'string' || !NOTE_ID_TEXT.test(note)) return null
    return { kind, repo: home, id: note }
  }
  if (kind === 'resume' && data['from'] === LIMIT_ORIGIN) return { kind, from: LIMIT_ORIGIN }
  if (!PULL_ACTIONS.includes(kind) && !FINDING_ACTIONS.includes(kind)) return { kind }
  const repo = data['repo']
  const text = data['number']
  if (typeof repo !== 'string' || githubUrl(repo, Number(text)) === null) return null
  if (typeof text !== 'string' || !NUMBER_TEXT.test(text)) return null
  if (!FINDING_ACTIONS.includes(kind))
    return {
      kind,
      repo,
      number: Number(text),
      ...(kind === 'review-again' && BACKLOG_ORIGINS.includes(data['from'])
        ? { from: data['from'] }
        : {}),
      ...(kind === 'review-again' && OWN_MODES.includes(data['own']) ? { own: data['own'] } : {}),
    }
  const { finding, head, ref } = data
  if (typeof finding !== 'string' || !FINDING_ID_TEXT.test(finding)) return null
  if (typeof head !== 'string' || !HEAD_TEXT.test(head)) return null
  if (typeof ref !== 'string' || !REF_TEXT.test(ref)) return null
  return {
    kind,
    repo,
    number: Number(text),
    id: finding,
    head,
    ref,
    ...(kind === 'dismiss-finding' && data['remember'] === 'yes' ? { remember: true } : {}),
  }
}

/** The name an action's answer is worded under: a dismissal that also keeps a note has words of its own. */
export const outcomeKind = (action) =>
  action.kind === 'dismiss-finding' && action.remember === true ? 'remember-finding' : action.kind

/**
 * What the owner typed into the dialog of a finding action, checked: a reason (to dismiss) is needed and is never cut
 * (one over the limit is refused, saying its length and the limit, so nothing is dismissed), and a dismissal that also
 * reaches findings with the same title needs the box ticked. `ok: false` says in a sentence what is wrong; the dialog
 * stays open with the text as typed.
 */
export function checkAnswers(view, typed) {
  const reason = String(typed.reason ?? '').trim()
  if (view.reason !== undefined && reason === '') {
    return {
      ok: false,
      say: 'Say why this is not a problem; the reason is kept with the dismissal.',
    }
  }
  const length = charCount(reason)
  if (view.reason !== undefined && length > view.reason.max) {
    return {
      ok: false,
      say: `The reason is ${length} characters and the limit is ${view.reason.max}. Shorten it by ${length - view.reason.max} and try again; nothing was dismissed.`,
    }
  }
  const siblings = view.siblings ?? []
  if (siblings.length > 0 && typed.include !== true) {
    return {
      ok: false,
      say: `This dismissal also reaches ${siblings.map((f) => f.id).join(', ')}. Tick the box to include them, or cancel.`,
    }
  }
  return {
    ok: true,
    ...(view.reason === undefined ? {} : { reason }),
    include: siblings.length > 0,
  }
}

/** The finding an action names (a holding finding of the document, or a dismissal the newest review no longer shows); undefined when the screen is for another pull request. */
function findingOf(doc, mine, { id }) {
  if (!mine || doc.findings === undefined || doc.findings === null) return undefined
  return [...doc.findings.holding, ...doc.findings.gone].find((f) => f.id === id)
}

/** The findings with the same title in the same file that dismissing this one would also reach, as the dialog lists them. */
const siblingsOf = (finding, doc, mine) =>
  (finding?.siblings ?? [])
    .map((id) => findingOf(doc, mine, { id }))
    .filter((f) => f !== undefined)
    .map((f) => ({ id: f.id, title: f.title, path: f.path }))

/** The dialog of "Remember this": a dismissal that also keeps the owner's reason as a note; nothing of the finding fills the field. */
function rememberView(action, name, finding, doc, mine) {
  const security = finding !== undefined && finding.security === true
  const siblings = siblingsOf(finding, doc, mine)
  return {
    title: 'Dismiss and remember?',
    text: security
      ? `This is a security finding. The dismissal works as usual, and your reason is kept as a note that every later review of ${action.repo} is told. A note never sets a security finding aside.`
      : `Dismisses this finding and keeps your reason as a note. Every later review of ${action.repo} is told it, and it may set similar findings aside.`,
    facts: [
      [
        'Finding',
        finding === undefined ? `${action.id} of ${name}` : `${finding.id} · ${finding.path}`,
      ],
      ['Dismissal', 'on this Mac, for this pull request only; you can undo it'],
      ['Note', `kept for ${action.repo}; you can remove it on the Memory screen`],
    ],
    reason: { max: REASON_MAX },
    siblings,
    confirm: 'Dismiss and remember',
  }
}

/** The dialog of "Remove note": the note's text from the screen on show, and what follows. */
function removeNoteView(action, doc) {
  const note =
    doc !== undefined && doc !== null && doc.repository === action.repo && Array.isArray(doc.notes)
      ? doc.notes.find((n) => n.id === action.id)
      : undefined
  return {
    title: 'Remove this note?',
    text: `Remove note ${action.id} from ${action.repo}? Reviews are no longer told it, and any finding it set aside holds again from the next review.`,
    facts: [
      note === undefined ? null : ['Note', note.fact],
      ['On this Mac', "Its text stays in PRowlet's notes log on this Mac"],
    ].filter((row) => row !== null),
    confirm: 'Remove note',
  }
}

/** What a review costs and where it goes, for a row that does not say whose pull request it is. */
const REVIEW_COST =
  "It costs one review of the latest commit, and what it finds goes where that repository's settings say."

/**
 * What "Review again" asks. With no document of this pull request the page cannot know what a review of it will post,
 * unless the row said it is the owner's own.
 */
function reviewAgainText(name, own, doc) {
  // with a stop to expect, nothing is promised about what gets posted
  if ((doc?.story?.sameStop ?? null) !== null) {
    return `Review ${name} again? It costs one review. ${doc.story.sameStop}`
  }
  if (own !== undefined) {
    return `${ownReviewAgain(name, own)}${doc === null ? '' : ` ${UNCHANGED_COMMIT}`}`
  }
  if (doc === null) return `Review ${name} again? ${REVIEW_COST}`
  return `Review ${name} again? It costs one review and posts a new review of the latest commit. A head with a standing approval from PRowlet stays as it is. ${UNCHANGED_COMMIT}`
}

/**
 * What the one confirmation dialog says for an action: a title, the question in words, a few facts as label and value
 * pairs, and the label of its confirm button. `doc` is the pull request document the screen shows, when it is for this
 * very pull request, and `today` is Home's count of the day's reviews with the daily cap; a fact it cannot give is
 * left out rather than guessed. Dismissing a finding also returns `reason` (a required text, at most `max` characters)
 * and `siblings` (the findings with the same title in the same file the dismissal would also reach, which the owner
 * must include); the page checks both with `checkAnswers`.
 */
export function confirmView(action, doc, now = Date.now(), today = null) {
  if (action.kind === 'remove-note') return removeNoteView(action, doc)
  const name = `${action.repo}#${action.number}`
  const mine =
    doc !== undefined && doc !== null && doc.repo === action.repo && doc.number === action.number
  const detail = mine && doc.detail !== undefined && doc.detail !== null ? doc.detail : null
  const commit = detail === null ? null : detail.headSha.slice(0, 7)
  const draft = mine && doc.draft !== undefined && doc.draft !== null ? doc.draft : null
  // the draft's own commit, and findings that may be those of a newer review than the one that left it
  const draftCommit = draft === null ? commit : draft.headSha.slice(0, 7)
  const findingsOf = (d) => {
    const n = String(d.findings.filter((f) => f.kept).length)
    return draft !== null && draft.jobId !== d.jobId ? `${n} (from the newest review)` : n
  }
  const facts = (list) => list.filter((row) => row[1] !== null)
  // the pull request's own document says it where the screen has it, else the row the button was on
  const own = (mine ? doc.own : undefined) ?? action.own
  switch (action.kind) {
    case 'dismiss':
      return {
        title: 'Dismiss?',
        text: `Dismiss ${name} from your inbox on this Mac? Nothing changes on GitHub.`,
        facts: facts([
          ['On this Mac', 'it leaves Needs you and gets no reminder'],
          ['On GitHub', 'nothing changes; a draft PRowlet left stays for you'],
        ]),
        confirm: 'Dismiss',
      }
    case 'review-again':
      if (BACKLOG_ORIGINS.includes(action.from))
        return {
          title: 'Review now?',
          text: `Review ${name} now? ${
            action.from === BACKLOG_LATER_ORIGIN
              ? 'PRowlet found it after the first start, when it was already open before it, so it held it back and has not reviewed it.'
              : 'PRowlet held it back at the first start and has not reviewed it.'
          } ${REVIEW_COST}`,
          facts: facts([
            ['Starts', 'after the reviews ahead of it'],
            [
              'Uses',
              today === null || today.dailyCap === null
                ? null
                : `one review of today's ${today.dailyCap} (${today.reviews} started so far)`,
            ],
          ]),
          confirm: 'Review now',
        }
      return {
        title: 'Review again?',
        text: reviewAgainText(name, own, mine ? doc : null),
        facts: facts([
          [
            'Latest commit',
            commit === null ? null : `${commit} · reviewed ${agoWords(detail.reviewedAt, now)}`,
          ],
          ['Starts', 'after the reviews ahead of it'],
          [
            'Uses',
            today === null || today.dailyCap === null
              ? null
              : `one review of today's ${today.dailyCap} (${today.reviews} started so far)`,
          ],
          [
            'Last review used',
            detail === null || detail.costUsd === null
              ? null
              : `${dollars(detail.costUsd)}${detail.costPartial ? ' or more' : ''} at API prices`,
          ],
        ]),
        confirm: 'Review again',
      }
    case 'post-draft':
      return {
        title: 'Post the draft?',
        text: `Post this draft review on ${name}? It posts PRowlet's draft and any comments you added to it on GitHub, as a Comment review from your account; it never approves.`,
        facts: facts([
          ['Commit', draftCommit],
          ['Findings', detail === null ? null : findingsOf(detail)],
          ['Posts as', 'a Comment review, from your GitHub account'],
          ['Checked first', 'the pull request is open at this commit and the draft is still there'],
        ]),
        confirm: 'Post the draft',
      }
    case 'dismiss-finding': {
      const finding = findingOf(doc, mine, action)
      if (action.remember === true) return rememberView(action, name, finding, doc, mine)
      const siblings = siblingsOf(finding, doc, mine)
      return {
        title: 'Dismiss this finding?',
        text:
          own !== undefined
            ? `Mark ${action.id}${finding === undefined ? '' : ` (${finding.title})`} of ${name} as not a problem. The next review leaves it out. Nothing changes on GitHub.`
            : `Mark ${action.id}${finding === undefined ? '' : ` (${finding.title})`} of ${name} as not a problem. It stops holding the approval, and PRowlet tries to queue a review of the pull request; the answer says whether it did. Other findings may still hold the approval. Nothing changes on GitHub until a review posts.`,
        facts: facts([
          ['Finding', finding === undefined ? action.id : `${finding.id} · ${finding.path}`],
          ['On this Mac', 'kept with your reason; you can undo it'],
          // one's own holds no approval, so a dismissal queues nothing
          [
            'Next',
            own === undefined ? 'PRowlet tries to queue a review of the latest commit' : null,
          ],
        ]),
        reason: { max: REASON_MAX },
        siblings,
        confirm: 'Dismiss finding',
      }
    }
    case 'undismiss-finding': {
      const finding = findingOf(doc, mine, action)
      return {
        title: 'Undo the dismissal?',
        text:
          own !== undefined
            ? `Undo the dismissal of ${action.id}${finding === undefined ? '' : ` (${finding.title})`} of ${name}? The next review can list it again. Nothing changes on GitHub.`
            : `The finding ${action.id}${finding === undefined ? '' : ` (${finding.title})`} of ${name} holds the approval again, and PRowlet tries to queue a review of the pull request.`,
        facts: facts([
          ['On this Mac', 'the dismissal and its reason stay on record, marked undone'],
        ]),
        confirm: 'Undo dismissal',
      }
    }
    case 'pause':
      return {
        title: 'Pause?',
        text: 'Pause PRowlet? No review starts until you resume; requests are still found and queued.',
        facts: [],
        confirm: 'Pause',
      }
    default:
      if (action.from === LIMIT_ORIGIN)
        return {
          title: 'Check now?',
          text: 'Ask Claude now whether the usage limit is over? It is one tiny question to each model your reviews use. Reviews start if it answers.',
          facts: [],
          confirm: 'Check now',
        }
      return {
        title: 'Resume?',
        text: 'Resume PRowlet? Reviews start again when the schedule allows.',
        facts: [],
        confirm: 'Resume',
      }
  }
}

/** The one request an action makes: its path (built from the checked parts) and the fixed body. */
export function actionRequest(action) {
  if (action.kind === 'add-note') {
    return {
      path: '/api/memory/remember',
      body: JSON.stringify({ repository: action.repo, text: action.text }),
    }
  }
  if (action.kind === 'remove-note') {
    return { path: '/api/memory/remove', body: JSON.stringify({ id: action.id }) }
  }
  if (FINDING_ACTIONS.includes(action.kind)) {
    const dismiss = action.kind === 'dismiss-finding'
    return {
      path: `/api/findings/${dismiss ? 'dismiss' : 'undismiss'}`,
      body: JSON.stringify({
        repository: action.repo,
        number: action.number,
        id: action.id,
        head: action.head,
        ref: action.ref,
        ...(dismiss ? { reason: action.reason } : {}),
        ...(dismiss && action.includeSameTitle === true ? { includeSameTitle: true } : {}),
        ...(dismiss && action.remember === true ? { remember: true } : {}),
      }),
    }
  }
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
export const ACTION_PENDING = 'PRowlet may still be doing that; the change shows once it is done.'
const ANSWER_MAX = 400
/** What a failed add of a note says for a 404: the repository, not a pull request, is what PRowlet does not know. */
const NO_REPOSITORY = 'PRowlet has no record of this repository.'
/** What a "Remember this" that may still be running says: the dismissal and the note are two steps, and only the first is shown on the page. */
const REMEMBER_PENDING =
  "PRowlet may still be doing that. The finding may be dismissed, which the pull request's page shows shortly; whether the note was kept shows on the repository's Memory page."
/** The clause the command's answer carries, after its own sentence, when the dismissal could not queue a review. */
const QUEUE_REFUSED = /; no review could be queued \((.*)\)$/

/** How long a notice that is not a failure stays on the screen. */
export const NOTICE_FADE_MS = 15000

/**
 * The window's own sentence for each known result of its actions; the commands print these for a terminal, where
 * they point at other terminal commands. Each entry is a test on the command's sentence and the window's version.
 */
const FINDINGS_CHANGED =
  'The findings of this pull request changed since you looked. They are shown again; choose the finding again.'
/** When Claude is asked whether the usage limit is over, from the command's own words for it. */
const askedWords = (when) => {
  const then = 'Reviews start if it answers; if not, PRowlet goes on waiting and keeps checking.'
  if (when === '') return `Claude is being asked now. ${then}`
  if (when.startsWith('within a minute')) return `Claude is asked within a minute. ${then}`
  if (when.startsWith('it is quiet hours'))
    return 'It is quiet hours. When they end, Claude is asked whether the usage limit is over.'
  return 'When the service starts, Claude is asked whether the usage limit is over.'
}
const WINDOW_SENTENCES = {
  pause: [
    [
      /^paused: /,
      'Paused. No review starts until you resume; requests are still found and queued.',
    ],
    [/^already paused/, 'Already paused. Resume when you want reviews to start again.'],
  ],
  resume: [
    [
      /^(resumed: )?(.*?)Claude is asked (?:now )?whether the usage limit is over/,
      (_, [resumed, when]) => `${resumed === undefined ? '' : 'Resumed. '}${askedWords(when)}`,
    ],
    [/^resumed: /, 'Resumed. Reviews start again when the schedule allows.'],
    [/^not paused$/, 'Not paused.'],
  ],
  'post-draft': [[/^posted the draft /, 'Posted the draft as a Comment review.']],
  'dismiss-finding': [[/^the findings of .* changed since you looked/, FINDINGS_CHANGED]],
  'remember-finding': [
    [/^the findings of .* changed since you looked/, FINDINGS_CHANGED],
    [
      /^noted (m-[0-9a-f]{8}) for (\S+?);.*a note can never set a security finding aside/,
      (_text, [id, repo]) =>
        `The finding is dismissed and your reason is kept as note ${id} for ${repo}. A note can never set a security finding aside.`,
    ],
    [
      /^noted (m-[0-9a-f]{8}) for (\S+?);/,
      (_text, [id, repo]) =>
        `The finding is dismissed and your reason is kept as note ${id} for ${repo}. Every later review of it is told the note.`,
    ],
    [
      /^already remembered for (\S+) as (m-[0-9a-f]{8})/,
      (_text, [repo, id]) =>
        `The finding is dismissed. The same note was already kept for ${repo} as ${id}.`,
    ],
  ],
  'add-note': [
    [
      /^noted (m-[0-9a-f]{8}) for (\S+?);/,
      (_text, [id, repo]) =>
        `Kept note ${id}. The next review of a pull request in ${repo} is told it.`,
    ],
  ],
  'remove-note': [
    [
      /^removed (m-[0-9a-f]{8}) from (\S+?);/,
      (_text, [id]) =>
        `Removed note ${id}. Reviews are no longer told it, and what it set aside holds again from the next review.`,
    ],
  ],
  'undismiss-finding': [[/^the findings of .* changed since you looked/, FINDINGS_CHANGED]],
}

/**
 * Where a command's refusal tells the owner to type another command, the window says what to press instead. The
 * terminal keeps its own words.
 */
const PRESS_INSTEAD = [
  [
    /^(\S+) already has (\d+) notes; remove one first with prowlet memory remove <id>/,
    (_text, [repo, count]) =>
      `${repo} already has ${count} notes; remove one first with Remove note on the repository's Memory page`,
  ],
  [
    /^no note (m-[0-9a-f]{8}); see prowlet memory <owner\/repo>/,
    (_text, [id]) => `there is no note ${id} any more; the Memory page lists the notes there are`,
  ],
]

/** A refusal in the window's words: the terminal's instruction to type a command becomes what to press. */
function plainRefusal(text) {
  for (const [pattern, sentence] of PRESS_INSTEAD) {
    const found = pattern.exec(text)
    if (found !== null) return text.replace(pattern, sentence(text, found.slice(1)))
  }
  return text.replaceAll('`', '')
}

/** The sentence the window shows for a command's sentence: its own for a known result, else the command's without backticks. */
function windowSentence(kind, text) {
  for (const [pattern, sentence] of WINDOW_SENTENCES[kind] ?? []) {
    const found = pattern.exec(text)
    if (found !== null)
      return typeof sentence === 'function' ? sentence(text, found.slice(1)) : sentence
  }
  return plainRefusal(text)
}

const NOTE_NOT_KEPT = /^the finding was dismissed, but the note was not kept: /

/**
 * The words for a dismissal that worked while its note was not kept, led by what is true: the finding is dismissed.
 * The owner's reason is repeated so it is not lost; they can keep it from the Memory page.
 */
function halfDone(text, reason, unqueued = '') {
  const why = plainRefusal(text.replace(NOTE_NOT_KEPT, ''))
  const ended = /[.!?]$/.test(why) ? why : `${why}.`
  const kept =
    typeof reason === 'string' && reason !== '' ? ` Your reason, to keep yourself: "${reason}"` : ''
  return `The finding is dismissed. Its note was not kept: ${ended}${unqueued}${kept}`
}

/**
 * What an action's reply means: `signedOut` for a refusal of the session, else `ok` and the sentence to show and say.
 * A failure is shown with a lead in words, so it never relies on colour; a dismissal that worked while its note was not kept is `ok` with `warning` and its own lead. A 503, or no reply at all (`status` 0), is
 * `pending`: the action may still be running. `kind` is the action's own name; it picks the window's wording.
 */
export function actionOutcome(status, body, kind, reason) {
  if (status === 403) return { signedOut: true }
  if (status === 503 || status === 0) {
    const say = kind === 'remember-finding' ? REMEMBER_PENDING : ACTION_PENDING
    return { signedOut: false, ok: false, pending: true, say }
  }
  const text = typeof body === 'object' && body !== null ? body['message'] : null
  const ok = typeof body === 'object' && body !== null ? body['ok'] : null
  if (typeof text !== 'string' || text === '' || typeof ok !== 'boolean') {
    const say =
      kind === 'add-note' && status === 404
        ? NO_REPOSITORY
        : (ACTION_REFUSED[status] ?? ACTION_UNREADABLE)
    return { signedOut: false, ok: false, say }
  }
  // a dismissal that also keeps a note: the review it asked for may have been refused, and the page says so
  const refusedQueue = kind === 'remember-finding' ? QUEUE_REFUSED.exec(text) : null
  const said = refusedQueue === null ? text : text.slice(0, refusedQueue.index)
  const unqueued =
    refusedQueue === null
      ? ''
      : ` No new review could be queued (${refusedQueue[1]}); ask for one with Review again on the pull request.`
  if (kind === 'remember-finding' && NOTE_NOT_KEPT.test(said)) {
    return { signedOut: false, ok: true, warning: true, say: halfDone(said, reason, unqueued) }
  }
  const shown = `${windowSentence(kind, said)}${unqueued}`
  const sentence = shown.length > ANSWER_MAX ? `${shown.slice(0, ANSWER_MAX)}...` : shown
  return { signedOut: false, ok, say: ok ? sentence : `Could not do that: ${sentence}` }
}

/** How long to keep an action's notice: a failure stays until the next action or navigation (null); the rest fade. */
export function noticeLifetime(outcome) {
  return (outcome.ok && outcome.warning !== true) || outcome.pending === true
    ? NOTICE_FADE_MS
    : null
}

/** Whether a sentence already names this pull request or repository, and not a longer name that only starts with it. */
const names = (say, about) =>
  say
    .split(about)
    .slice(1)
    .some((after) => !/^\.?[\w-]/.test(after))

/**
 * What an action's answer says when the owner went to another screen while it ran: the pull request or repository it is
 * about comes first, so it is not read as being about the screen it shows on. Pause and Resume are about PRowlet itself.
 */
export function answerElsewhere(action, say) {
  if (action.repo === undefined) return say
  const about = action.number === undefined ? action.repo : `${action.repo}#${action.number}`
  return names(say, about) ? say : `${about}: ${say}`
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
// helpers shared by the screens (Home itself is in home.js)

export function stateLine(health) {
  if (!health.service.running)
    return {
      word: 'Stopped',
      note: `PRowlet isn't running. ${START_SERVICE}`,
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

/** A panel: a small uppercase header, with a count when it has one, over its body. */
export function panel(id, title, count, ...body) {
  return h(
    'section',
    { class: 'panel', 'aria-labelledby': id },
    h('h2', { id }, title, count === null ? null : h('span', { class: 'count' }, String(count))),
    ...body,
  )
}

/** The words that name a pull request in a list: "acme/api#412", or PRowlet itself for a notice that is about PRowlet. */
export const pullLabel = (repo, num) =>
  repo === null || repo === undefined ? 'PRowlet' : `${repo}#${num}`

/** The name of a pull request as it is drawn in lists: a long name gives up its owner first (`repoName`), the number never is cut. */
export function pullTag(repo, num, extra = '') {
  const full = pullLabel(repo, num)
  const attrs = { class: `label ${extra}`.trim(), title: full }
  return repo === null || repo === undefined
    ? h('span', attrs, full)
    : h('span', attrs, repoName(repo), h('span', { class: 'rnum' }, `#${num}`))
}

/** One quiet line for the items that left Needs you because a newer commit or review replaced them; null when none did. */
export function replacedLine(count) {
  if (!Number.isInteger(count) || count < 1) return null
  const [which, verb] = count === 1 ? ['item was', 'it is'] : ['items were', 'they are']
  return h(
    'p',
    { class: 'panel-text quiet' },
    `${count} older ${which} replaced by a newer commit or a newer review, so ${verb} no longer listed.`,
  )
}

/** The lists of the lists panel, in order. */
export const HOME_LISTS = [
  'today',
  'needs',
  'changes',
  'approved',
  'requested',
  'none',
  'failed',
  'own',
]
/** The groups of Needs you, in the order Home lists them. */
export const HOME_GROUPS = [
  'blockers',
  'majors',
  'minors',
  'unrated',
  'sensitive',
  'too_big',
  'disagreed',
  'forks',
  'other',
]

export const marker = (name) => h('span', { class: `mk ${name}`, 'aria-hidden': 'true' })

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
/** What the two figures after a repository name are; shown once, at the top of the sidebar, where the sidebar's own fold never cuts it. */
const REPO_LEGEND = 'Repositories show: waiting on you now · finished in the last 24 hours'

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

/**
 * Which tabs of the strip show whole when it is `room` pixels wide and the "more" button takes `moreRoom`: all of them
 * when they fit, else Home, the selected tab and then the others in order while they fit. `widths` has one entry per
 * tab, Home first; `active` is the selected tab's place (or -1). Returns one boolean per tab.
 */
export function fitTabs(widths, room, active, moreRoom) {
  const total = widths.reduce((sum, w) => sum + w, 0)
  if (total <= room) return widths.map(() => true)
  const shown = widths.map(() => false)
  let used = moreRoom
  for (const i of [0, active]) {
    if (i >= 0 && i < widths.length && !shown[i]) {
      shown[i] = true
      used += widths[i]
    }
  }
  for (let i = 1; i < widths.length; i += 1) {
    if (shown[i]) continue
    if (used + widths[i] > room) break
    shown[i] = true
    used += widths[i]
  }
  return shown
}

/** The pull requests open as tabs, listed in the side menu under "Open"; the one on screen is marked. Nothing with none open. */
export function tabBarView(hash, tabs = []) {
  const active = tabRef(parseRoute(hash))
  const open = tabs
    .map((t) => {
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
          icon('pull', 14),
          h('span', { class: 'sr' }, `${t.repo.slice(0, t.repo.indexOf('/') + 1)}`),
          h('span', { class: 'tab-repo cut' }, t.repo.slice(t.repo.indexOf('/') + 1)),
          h('span', { class: 'rnum' }, `#${t.number}`),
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
          icon('close', 12),
        ),
      )
    })
    .filter((n) => n !== null)
  return open.length === 0 ? [] : [h('h2', { class: 'sh' }, 'Open'), ...open]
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
  const kind = health.paused === null ? 'pause' : 'resume'
  const button = actionButton(kind, TOP_BUTTON_KEY)
  button.attrs.class = 'pbtn'
  button.children.unshift(icon(kind === 'pause' ? 'pause' : 'play', 14))
  return [button]
}
export const TOP_BUTTON_KEY = 'action-top'

/** Whether a key press is the palette's shortcut, wherever it is typed: K with the platform's key and nothing else held. */
export function isPaletteShortcut(event, { mac = isMac() } = {}) {
  if (typeof event.key !== 'string' || event.key.toLowerCase() !== 'k') return false
  if (event.altKey || event.shiftKey) return false
  return mac ? event.metaKey === true && !event.ctrlKey : event.ctrlKey === true && !event.metaKey
}

/**
 * Whether a key press opens the command palette: K with Meta on macOS or Ctrl elsewhere, nothing else held, no dialog
 * open, and not while typing in a field (input, textarea, select or editable content).
 */
export function isPaletteKey(event, { dialogOpen = false, mac = isMac() } = {}) {
  if (dialogOpen) return false
  if (!isPaletteShortcut(event, { mac })) return false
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

/**
 * The word beside the owl: the state the owl shows (owl.js decides it, as the menu bar does), "Checking" before the
 * first answer and "PRowlet cannot be reached" when a read that was tried failed.
 */
export function owlWords(inbox, unreachable = false) {
  const state = owlState(inbox)
  if (state === 'unknown') return unreachable ? 'PRowlet cannot be reached' : 'Checking'
  return OWL_STATES[state][0]
}

/** What the owl's button opens: the ten states, each with its owl and what it means, the one shown now marked. */
export function owlMenuView(current) {
  return [
    h('h2', { class: 'owl-menu-title' }, 'What the owl means'),
    h(
      'ul',
      {},
      Object.entries(OWL_STATES).map(([state, [word, meaning]]) =>
        h(
          'li',
          { 'aria-current': state === current ? 'true' : null },
          owl(state, { size: 'small' }),
          h('p', {}, h('strong', {}, word), h('span', {}, meaning)),
        ),
      ),
    ),
  ]
}

/** What the sidebar's counts are, computed from one inbox reply: the pull requests waiting on you, split, the true counts of the last day's outcomes, and each repository's two counts. */
export function sideCounts(inbox) {
  const waiting = inbox.needsYou
  const day = inbox.home.outcomes24h
  return {
    needsYou: waiting.length,
    drafts: waiting.filter((i) => i.kind === 'draft_ready').length,
    blockers: waiting.filter((i) => i.kind === 'draft_ready' && (i.counts?.blocker ?? 0) > 0)
      .length,
    yourCall: waiting.filter((i) => i.kind === 'needs_you').length,
    backlog: inbox.home.kpis.queue.backlog,
    approved: day.approved,
    commented: day.commented,
    requested: day.requested,
    noFindings: day.noFindings,
    failed: day.failed,
    repos: inbox.home.repos,
    reposMore: inbox.home.reposMore,
  }
}

/**
 * One sidebar row: a link, an optional coloured square marker (the words still carry the meaning), its words, and a
 * count (or none) on the right. `level` indents nested rows; `repository` says the words are a repository's name.
 */
function sideRow(
  key,
  href,
  words,
  count,
  level,
  { marker = null, repository = false, hash = '', title = null, glyph = null } = {},
) {
  return h(
    'li',
    {},
    h(
      'a',
      {
        class: `side-row l${level}`,
        href,
        'data-key': key,
        'aria-current': href !== '#/' && href === hash ? 'page' : null,
        title,
      },
      glyph === null
        ? marker === null
          ? null
          : h('span', { class: `mk ${marker}`, 'aria-hidden': 'true' })
        : h('span', { class: `si ${marker}`, 'aria-hidden': 'true' }, icon(glyph)),
      repository && typeof words === 'string' && words.includes('/')
        ? h('span', { class: 'rlabel grow', title: words }, repoName(words))
        : h('span', { class: 'cut grow' }, words),
      count === null ? null : h('span', { class: 'n' }, count),
    ),
  )
}

/** The screen of each list: Needs you (whole, or the drafts or your-call part of it), a group of it, or a list of what ended in the last day. */
export const LIST_HREF = {
  needs: '#/needs-you',
  drafts: '#/needs-you/drafts',
  blockers: '#/needs-you/blockers',
  call: '#/needs-you/your-call',
  approved: '#/posted/approved',
  changes: '#/posted/comments',
  requested: '#/posted/requested',
  none: '#/posted/no-findings',
  failed: '#/posted/failed',
  backlog: '#/backlog',
}

/** Addresses of lists the window no longer has: each opens Needs you. */
const OLD_LISTS = new Set(['#/people', '#/bots', '#/next/people', '#/next/bots'])

/**
 * The sidebar's lists: what waits, what PRowlet posted in the last day, and the repositories, each with what waits there
 * now and what finished there in the last day. Needs you, Backlog, Commented and Approved always stand in the same
 * places. The parts of Needs you and the rarer results have a row only while they hold something or are on show, so
 * no row leads to an empty screen. Each list opens its own screen; a repository opens what waits on you in it.
 * The counts of the outcomes are the true counts of the last 24 hours; the waiting counts are of the waiting items the
 * inbox returns, so a waiting count whose list was cut shows a plus.
 */
export function sidebarView(inbox, hash = '') {
  const c = sideCounts(inbox)
  const current = OLD_LISTS.has(hash) ? LIST_HREF.needs : hash
  const row = (key, href, words, count, level, options = {}) =>
    sideRow(key, href, words, count, level, { ...options, hash: current })
  const rowWhileFull = (n, key, href, ...rest) =>
    n > 0 || current === href ? row(key, href, ...rest) : null
  const waitCut = inbox.truncated ? '+' : ''
  const group = (id, title, ...rows) => [
    h('h2', { id, class: 'sh' }, title),
    h('ul', { class: 'side-list', 'aria-labelledby': id }, ...compact(rows)),
  ]
  const busy = c.repos.filter(
    (r) => r.waiting > 0 || r.finished > 0 || current === `#/needs-you/repo/${r.repo}`,
  )
  const shown = busy.slice(0, MAX_SIDE_REPOS)
  const sideName = ownerless(shown.map((r) => r.repo))
  const more = busy.length - shown.length + c.reposMore
  return [
    ...group(
      'side-wait-h',
      'Waiting',
      row('side-needs', LIST_HREF.needs, 'Needs you', `${c.needsYou}${waitCut}`, 0, {
        marker: 'amber',
        glyph: 'needs',
      }),
      rowWhileFull(
        c.drafts,
        'side-drafts',
        LIST_HREF.drafts,
        'Drafts ready',
        `${c.drafts}${waitCut}`,
        1,
        { marker: 'green' },
      ),
      rowWhileFull(
        c.blockers,
        'side-blockers',
        LIST_HREF.blockers,
        'Blockers',
        `${c.blockers}${waitCut}`,
        2,
        { marker: 'coral' },
      ),
      rowWhileFull(
        c.yourCall,
        'side-call',
        LIST_HREF.call,
        'Your call',
        `${c.yourCall}${waitCut}`,
        1,
        { marker: 'amber' },
      ),
      row('side-backlog', LIST_HREF.backlog, 'Backlog', String(c.backlog), 0, {
        marker: 'clay',
        glyph: 'backlog',
        title: 'Already open when PRowlet first started. It reviews one when you ask.',
      }),
    ),
    ...group(
      'side-posted-h',
      'Last 24 hours',
      row('side-changes', LIST_HREF.changes, 'Commented', String(c.commented), 0, {
        marker: 'light',
        glyph: 'commented',
      }),
      row('side-approved', LIST_HREF.approved, 'Approved', String(c.approved), 0, {
        marker: 'green',
        glyph: 'approved',
      }),
      rowWhileFull(
        c.requested,
        'side-requested',
        LIST_HREF.requested,
        'Changes asked',
        String(c.requested),
        0,
        { marker: 'purple', glyph: 'changes' },
      ),
      rowWhileFull(
        c.noFindings,
        'side-none',
        LIST_HREF.none,
        'No findings',
        String(c.noFindings),
        0,
        { marker: 'grey', glyph: 'none' },
      ),
      rowWhileFull(c.failed, 'side-failed', LIST_HREF.failed, 'Failed', String(c.failed), 0, {
        marker: 'coral',
        glyph: 'failed',
      }),
    ),
    h(
      'div',
      { class: 'side-repos' },
      h('h2', { id: 'side-repos-h', class: 'sh' }, 'Repositories'),
      shown.length > 0
        ? h(
            'p',
            { class: 'side-legend', title: REPO_LEGEND },
            h('span', { 'aria-hidden': 'true' }, 'waiting \u00b7 done'),
            h('span', { class: 'sr' }, REPO_LEGEND),
          )
        : null,
    ),
    shown.length === 0
      ? h('p', { class: 'side-none' }, 'Nothing in the last 24 hours.')
      : h(
          'ul',
          { class: 'side-list', 'aria-labelledby': 'side-repos-h' },
          shown.map((r) =>
            row(
              `side-repo-${r.repo}`,
              `#/needs-you/repo/${r.repo}`,
              sideName(r.repo),
              h(
                'span',
                {},
                h('span', { class: 'sr' }, `${r.waiting} waiting, ${r.finished} finished`),
                h('span', { 'aria-hidden': 'true' }, `${r.waiting}${waitCut} · ${r.finished}`),
              ),
              0,
              {
                repository: true,
                title: `${r.repo}: ${plural(r.waiting, 'item', 'items')} waiting on you now${waitCut === '' ? '' : ' (more may be cut off)'}; ${plural(r.finished, 'review', 'reviews')} finished in the last 24 hours. Opens what waits on you in this repository.`,
              },
            ),
          ),
        ),
    more > 0 ? h('p', { class: 'side-none' }, `and ${more} more`) : null,
  ].filter((n) => n !== null)
}

/** A time of day, the one form the window uses everywhere, as the lists' dates have it: "3:05 PM", with the zone's short name when asked. */
export function clockTime(ms, { zone = shownZone, withZoneName = false } = {}) {
  return new Date(ms).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    ...(withZoneName ? { timeZoneName: 'short' } : {}),
    ...(zone === undefined ? {} : { timeZone: zone }),
  })
}

/** A time of day with its zone's short name, in the page's zone: "3:05 PM PST". */
export const clockWithZone = (ms) => clockTime(ms, { withZoneName: true })

/**
 * Why no review is starting, in a sentence; null when reviews run. Home's alert is headed by the same sentence. The
 * first that holds wins, so everything that says what comes next agrees.
 */
export function holdWords(health) {
  if (!health.service.running) return 'PRowlet is not running.'
  if (health.adminSwitchedOff) return 'Claude is switched off for this account.'
  if (health.breaker !== null) return 'Reviews are held after failing in a row.'
  if (health.usageLimit !== null)
    return `Reviews are waiting for the Claude usage limit, until ${limitEndWords(health)}.`
  if (health.paused !== null) return 'Reviewing is paused.'
  if ((health.throttle ?? null) !== null) return 'Reviews are waiting out a rate limit.'
  if ((health.reserve ?? null) !== null)
    return 'Reviews and background checks are waiting for GitHub requests.'
  if ((health.dailyCap ?? null) !== null)
    return `Today's limit of ${plural(health.dailyCap.cap, 'review', 'reviews')} is reached.`
  if ((health.quietHours ?? null) !== null)
    return `Reviews are waiting for quiet hours to end, at ${clockWithZone(Date.parse(health.quietHours.until))}.`
  return null
}

/** What the status bar's first word and colour are: the first thing that holds reviewing back, else Paused or Running. */
function barState(health, unreachable = false) {
  // the health block is the last one heard: while the service cannot be reached, "Running" would be a guess
  if (unreachable) return { word: 'Not reachable', class: 'problem' }
  if (!health.service.running) return { word: 'Stopped', class: 'stopped' }
  if (health.breaker !== null) return { word: 'Failing in a row', class: 'problem' }
  if (health.usageLimit !== null)
    return {
      word: `Usage limit until ${limitEnd(health.usageLimit.until)}`,
      class: 'problem',
    }
  if (health.adminSwitchedOff) return { word: 'Switched off by an administrator', class: 'problem' }
  if (health.paused !== null) return { word: 'Paused', class: 'paused' }
  return { word: 'Running', class: 'running' }
}

const severalCut = (health) => health.queue.reviewing > 1

/**
 * The status bar's count of reviews under way. A service that stopped reviews nothing: what it was on was cut off. One
 * that cannot be read gives only what was last read.
 */
function reviewingWords(health, fresh, since) {
  const n = health.queue.reviewing
  if (!health.service.running) return `0 reviewing${n > 0 ? `, ${n} interrupted` : ''}`
  const places = health.places ?? 1
  const count = places > 1 && n <= places ? `${n} of ${places}` : `${n}`
  if (fresh !== null && (fresh.stale || fresh.readFailed === true))
    return `${count} reviewing when last read`
  return `${count} reviewing${n > 0 ? since : ''}`
}

/** The zone of the machine this page is open on. */
const ownZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone

/**
 * The status bar, from the health reply: the state in words, the queue on the left (a failed job is one PRowlet is not
 * retrying; the Failed list counts reviews that ended badly in the last 24 hours); on the right how fresh it all is,
 * the GitHub requests left (only while PRowlet holds background checks back for them), the zone, the usage-limit state
 * and today's cost. `fresh` is `{ now, readAt, fullReadAt, stale, readFailed, needs }`: when the page last heard from the
 * service, when it last read its documents for good, the owl's word while something waits on you (`needs`), whether the latest poll failed (`stale`: the service cannot be
 * reached) and whether the poll works but the documents could not be read (`readFailed`). A narrow window drops the
 * queue and the requests, and the zone and the last GitHub check as far as the room needs (`fitStatusBar`), never the
 * freshness, the usage-limit state or the cost.
 */
export function statusBarView(health, fresh = null) {
  const bar = barState(health, fresh !== null && fresh.stale)
  // when something waits on you, a running service's first word is the owl's: that is the news
  // the owl's words come from the last full read: after one that failed they would claim what may have ended
  const needs = fresh?.readFailed === true ? null : fresh?.needs
  const state = bar.class === 'running' && needs ? { word: needs, class: 'needs' } : bar
  const q = health.queue
  const cost = health.today.costUsd
  const seg = (text, cls = 'sb-seg', title = null) => h('span', { class: cls, title }, text)
  const since =
    health.reviewingSince === null || health.reviewingSince === undefined
      ? ''
      : ` since ${clockWords(Date.parse(health.reviewingSince))}`
  const checked =
    fresh === null
      ? null
      : health.lastCheckAt === null
        ? health.service.running
          ? 'No GitHub check yet'
          : null
        : `GitHub checked ${ageWords(fresh.now - Date.parse(health.lastCheckAt))}`
  // how old the page is, only while that is news: it is read again every few seconds
  const behind =
    fresh === null
      ? null
      : fresh.stale
        ? `Not up to date: last read ${fresh.fullReadAt === null ? 'never' : ageWords(fresh.now - fresh.fullReadAt)}`
        : fresh.readFailed === true
          ? 'Could not read this page, trying again'
          : null
  return [
    h(
      'span',
      { class: `sb-state ${state.class}` },
      h('span', { class: 'dot' }),
      h('span', {}, state.word),
    ),
    seg(reviewingWords(health, fresh, since), 'sb-seg q'),
    seg(`${q.queued} in line`, 'sb-seg q'),
    health.interrupted
      ? seg(
          severalCut(health)
            ? 'Interrupted: the service stopped while reviews were running'
            : 'Interrupted: the service stopped while a review was running',
          'sb-seg sb-warn',
          `${START_SERVICE} ${severalCut(health) ? 'They run again.' : 'The review runs again.'}`,
        )
      : null,
    health.lastFailure === null || health.lastFailure === undefined
      ? null
      : seg(
          `GitHub check failed: ${health.lastFailure.sentence}`,
          'sb-seg sb-warn',
          `The last check of GitHub did not work (${agoWords(health.lastFailure.at, fresh === null ? Date.now() : fresh.now)}). It tries again on its own.`,
        ),
    h('span', { class: 'sp' }),
    checked === null
      ? null
      : seg(
          checked,
          'sb-seg sb-checked',
          'When PRowlet last checked GitHub. A narrow window drops this first after the zone.',
        ),
    behind === null
      ? null
      : seg(
          behind,
          'sb-seg sb-warn sb-fresh',
          'This window asks PRowlet for news every 2 seconds. It has not had an answer it could show.',
        ),
    health.reserve === null
      ? null
      : seg(`GitHub requests left: ${number(health.reserve.remaining)}`, 'sb-seg q'),
    shownZone === undefined || shownZone === ownZone()
      ? null
      : seg(`Times in ${shownZone}`, 'sb-seg sb-zone'),
    health.usageLimit === null
      ? null
      : seg(`Claude usage limit until ${limitEndWords(health)}`, 'sb-seg'),
    cost === null
      ? null
      : h(
          'span',
          {
            class: 'sb-cost mono',
            title: 'What today would cost at API prices. It is not a bill.',
          },
          `${health.today.partial ? 'at least ' : ''}${dollars(cost)} today`,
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
export const TAB_WORDS = { detail: 'Review', ask: 'Ask' }

/** The tab a name stands for; Review for anything else. */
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

/** The tab to show after a load: the chosen one while the same address is refreshed, Review for a new address or none loaded. */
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

export const COPIED_FINDINGS = 'Copied the findings. Nothing was sent to GitHub.'
export const COPY_FINDINGS_FAILED =
  'Could not copy the findings: the browser refused the clipboard. Allow it and try again.'

/** The findings to copy for the author, from the pull request document; null when it holds none to copy. */
export function findingsToCopy(doc) {
  const text = doc?.detail?.forAuthor
  return typeof text === 'string' && text !== '' ? text : null
}

/**
 * Copies the findings text with `writeText`; nothing is sent anywhere. When the clipboard is missing or refuses,
 * `copied` is false and the page says so.
 */
export async function copyFindings(text, writeText) {
  if (typeof text === 'string' && typeof writeText === 'function') {
    try {
      await writeText(text)
      return { copied: true, say: COPIED_FINDINGS }
    } catch {
      // The clipboard refused: say so.
    }
  }
  return { copied: false, say: COPY_FINDINGS_FAILED }
}

/** The command that gives a signed-out window a new link. */
export const OPEN_COMMAND = 'prowlet open'

/**
 * What a reason kept in the page belongs to: one finding, by its fingerprint. A finding's number is not enough: a newer
 * review gives the same number to another finding.
 */
export const reasonKey = (action) => `${action.repo}#${action.number}:${action.ref}`

/** The command that says whether PRowlet runs, and on a machine that can have a background service, how to set it up. */
export const STATUS_COMMAND = 'prowlet status'

/** What every sentence about a stopped service says to do. */
export const START_SERVICE = `If it does not come back, run ${STATUS_COMMAND} in a terminal.`

/** The commands a button can copy, by the value of its `data-copy`. */
export const COMMANDS = { command: OPEN_COMMAND, status: STATUS_COMMAND }

/** A button that copies one of `COMMANDS`; `attrs` and `children` are for a place that draws it another way. */
export const commandButton = (kind, attrs = {}, ...children) =>
  h(
    'button',
    {
      type: 'button',
      class: 'pbtn',
      'data-key': kind === 'command' ? 'copy-command' : `copy-${kind}`,
      'data-copy': kind,
      ...attrs,
    },
    ...(children.length > 0 ? children : ['Copy command']),
  )

/** One of the two ways back to a signed-in window: its mark, its name, and what to do. */
const wayBack = (mark, name, what, button = null) =>
  h(
    'li',
    {},
    h('span', { class: 'way-mark' }, icon(mark, 16)),
    h('div', {}, h('h2', {}, name), h('p', {}, what)),
    button,
  )

/** The screen of a window whose session ended: the two ways back, with the terminal's command to copy. */
export function signedOutView({ mac = isMac() } = {}) {
  return [
    ...messageView(
      'Open PRowlet again',
      'This window needs a new link. Reviews go on without it: nothing stopped, and nothing you typed is lost.',
      'idle',
    ),
    h(
      'ul',
      { class: 'card reconnect' },
      // the menu bar exists on macOS only
      mac ? wayBack('home', 'From the menu bar', 'Click the owl, then Open PRowlet.') : null,
      wayBack(
        'activity',
        'From a terminal',
        h('code', {}, OPEN_COMMAND),
        commandButton('command', { 'aria-label': 'Copy command' }, icon('copy', 14), 'Copy'),
      ),
    ),
    h(
      'p',
      { class: 'reconnect-after' },
      'When you come back to this window after that, it carries on where it was.',
    ),
  ]
}

/**
 * One try at the session for each time a signed-out window is shown: focus and visibility both tell of one showing, and
 * a refused request is worth a line in the service's log. `rearm` when the window is left.
 */
export function newSignInRetry() {
  let tried = false
  return {
    take() {
      if (tried) return false
      tried = true
      return true
    },
    rearm() {
      tried = false
    },
  }
}

/** Whether a failed read has nothing of the address to show: the screen on the page belongs to another address. */
export const nothingShown = (last, hash) => last === null || last.hash !== hash

/**
 * The screen of an address that could not be read: what could not be read, why as far as the page knows, and what to
 * do. It takes the place of the screen before, which would otherwise stand under the new address.
 */
export function cannotReadView(title, answered) {
  const why = answered
    ? 'PRowlet answered with an error, so this screen could not be read. If this stays, run prowlet status in the terminal.'
    : `PRowlet could not be reached, so this screen could not be read. ${START_SERVICE}`
  return [
    ...messageView(`Cannot read ${title}`, `${why} It tries again on its own.`),
    h(
      'p',
      {},
      h(
        'button',
        { type: 'button', class: 'pbtn primary', 'data-key': 'retry', 'data-retry': '' },
        'Retry',
      ),
    ),
  ]
}

/**
 * How far down each screen was scrolled, by its address, kept for the life of the page: going back to a long list from
 * a pull request lands where the list was left.
 */
export function newScrollMemory() {
  const kept = new Map()
  return {
    leave: (hash, top) => kept.set(hash, top),
    // an entry of the history the page has been on before is reached by Back or Forward; a click makes a new one
    arrive: (hash, state) => (state?.seen === true ? (kept.get(hash) ?? 0) : 0),
  }
}

/**
 * How far to scroll after a redraw so that what was read stays where it stood: `moves` is how far each row or card that
 * was in view and is still there has moved, the topmost first. The topmost decides. Only when it moved and no other
 * moved with it did it go to another place in its list: then the page stays with the others. When rows change above it
 * and right below it in one redraw the two cannot be told apart, and it is the topmost alone that moves.
 */
export function heldMove(moves) {
  const [first = 0] = moves
  const alike = (one, other) => Math.abs(one - other) < 1
  if (alike(first, 0)) return first
  const shared = moves.find((move, i) => moves.some((other, at) => at !== i && alike(other, move)))
  return shared ?? first
}

/**
 * How far a key moves the page, as a browser would move a scroller it has focus in: pixels, negative upwards, very far
 * for Home and End; null for any other key.
 */
export function scrollKey(key, shift, height) {
  const page = Math.round(height * 0.875)
  const far = 10_000_000
  const by = {
    ArrowDown: 40,
    ArrowUp: -40,
    PageDown: page,
    PageUp: -page,
    ' ': shift ? -page : page,
    Home: -far,
    End: far,
  }
  return by[key] ?? null
}

/** What the reviewed commit has at a place the review's diff did not change. */
export const outsideWords = (outside) => {
  if (outside.exists) return 'not among the changed files'
  return outside.folder ? 'a folder, not a file' : 'not in this commit'
}

/** The sentence under a finding whose file the review's diff did not change. */
export const outsideSentence = (outside, file) => {
  if (outside.folder && !outside.exists) return `It names a folder, not a file: ${file}`
  return `The file it names is ${outsideWords(outside)}: ${file}`
}

/** What the page writes on a history entry it has shown. */
export const SEEN_ENTRY = Object.freeze({ seen: true })

/** A one-paragraph screen: a title and a sentence, with the owl above them in the state that fits. */
export function messageView(title, text, state = 'problem') {
  return [
    h('div', { class: 'message-mark' }, owl(state, { size: 'review' })),
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'lh' }, title),
    h('p', { class: 'big' }, text),
  ]
}

// ---------------------------------------------------------------------------------------------
// the page's behaviour, as functions: which screen an address names, what the live region says, the banner, and the
// counter that drops a reply that arrives after a newer request. app.js only connects them to the page.

const PULL_HASH = /^#\/pull\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})\/([1-9][0-9]{0,8})$/
const MEMORY_HASH = /^#\/memory\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})$/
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

/** The titles of Needs you's groups, as a group's own page names them. */
export const GROUP_TITLES = {
  blockers: 'Blockers',
  majors: 'Majors',
  minors: 'Minor, nits and questions',
  unrated: 'No severity recorded',
  sensitive: 'Sensitive or workflow files',
  too_big: 'Too big to review in full',
  disagreed: 'Verdict and findings disagreed',
  forks: 'Forks and hidden text',
  other: 'Other',
}

/**
 * The finished lists, by the part of their address: the name of the list in the API, its title, the colour of its marker
 * and the key of its true count in the document's `outcomes`.
 */
export const FINISHED_ROUTES = {
  comments: { api: 'changes', title: 'Commented', outcome: 'commented' },
  approved: { api: 'approved', title: 'Approved', outcome: 'approved' },
  requested: { api: 'requested', title: 'Changes asked', outcome: 'requested' },
  'no-findings': { api: 'no-findings', title: 'No findings', outcome: 'noFindings' },
  failed: { api: 'failed', title: 'Failed', outcome: 'failed' },
}

const BACKLOG_HASH = '#/backlog'
const NEEDS_PRESETS = { drafts: 'draft', 'your-call': 'call' }
const LIST_HASH = /^#\/(needs-you|posted)(?:\/([a-z_-]{1,20}))?$/
const REPO_LIST_HASH = /^#\/needs-you\/repo\/([A-Za-z0-9._-]{1,100})\/([A-Za-z0-9._-]{1,100})$/

/** The screen of a list address (`#/needs-you`, `#/needs-you/<group>`, `#/needs-you/repo/<owner>/<name>`, `#/posted/<list>`); null for any other address. */
function listRoute(hash) {
  const ofRepo = REPO_LIST_HASH.exec(hash)
  if (ofRepo !== null && !dotted(ofRepo[1]) && !dotted(ofRepo[2]))
    return {
      name: 'needs',
      title: 'Needs you',
      api: '/api/lists/needs-you',
      preset: null,
      repo: `${ofRepo[1]}/${ofRepo[2]}`,
    }
  const match = LIST_HASH.exec(hash)
  if (match === null) return null
  const [, area, part] = match
  if (area === 'posted') {
    if (part === undefined || !Object.hasOwn(FINISHED_ROUTES, part)) return null
    const list = FINISHED_ROUTES[part]
    return { name: 'finished', title: list.title, api: `/api/lists/${list.api}`, list: part }
  }
  if (part === undefined || Object.hasOwn(NEEDS_PRESETS, part))
    return {
      name: 'needs',
      title: 'Needs you',
      api: '/api/lists/needs-you',
      preset: part === undefined ? null : NEEDS_PRESETS[part],
    }
  if (!Object.hasOwn(GROUP_TITLES, part)) return null
  return {
    name: 'group',
    title: GROUP_TITLES[part],
    api: `/api/lists/needs-you/${part}`,
    group: part,
  }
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
  const list = listRoute(OLD_LISTS.has(hash) ? LIST_HREF.needs : hash)
  if (list !== null) return list
  if (hash === BACKLOG_HASH) return { name: 'backlog', title: 'Backlog', api: '/api/lists/backlog' }
  if (hash === '#/activity') return { name: 'activity', title: 'Activity', api: '/api/activity' }
  if (hash === '#/usage') return { name: 'usage', title: 'Usage', api: '/api/usage' }
  if (hash === '#/memory') return { name: 'memory', title: 'Memory', api: '/api/memory' }
  const memory = MEMORY_HASH.exec(hash)
  if (memory !== null && !dotted(memory[1]) && !dotted(memory[2])) {
    const repo = `${memory[1]}/${memory[2]}`
    return { name: 'memory', title: `Memory: ${repo}`, api: `/api/memory/${repo}`, repo }
  }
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

/** A time of day for the banner and the live region, in the zone given (the page's zone when absent). */
export const clockWords = (ms, zone = shownZone) => clockTime(ms, { zone })

/** What the page remembers between refreshes: when contact was lost, and the last Home figures it announced against. */
export function newRefreshState() {
  return { failedSince: null, failedAnswered: false, readAt: null, needs: null, service: null }
}

/** The text of the persistent banner while PRowlet cannot be reached; null when it can. */
export function bannerText(state, zone) {
  if (state.failedSince === null) return null
  const since = clockWords(state.failedSince, zone)
  return [
    state.failedAnswered
      ? `PRowlet answered with an error since ${since}.`
      : `Could not reach PRowlet since ${since}.`,
    state.readAt === null
      ? null
      : `The figures shown are from before that, read at ${clockWords(state.readAt, zone)}.`,
    state.failedAnswered ? `If this stays, run ${STATUS_COMMAND} in a terminal.` : START_SERVICE,
  ]
    .filter((s) => s !== null)
    .join(' ')
}

/** The banner's words and the button that copies the command they name. */
export function bannerView(text) {
  const end = text.indexOf('. ') + 1 || text.length
  return [
    h(
      'div',
      { class: 'callout' },
      icon('warning', 17),
      h('p', {}, h('strong', {}, text.slice(0, end)), `${text.slice(end)} `),
      commandButton('status'),
    ),
  ]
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
  const next = { ...state, failedSince: null, failedAnswered: false, readAt: now }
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

/** How long a read may take before the page counts it as unanswered. */
export const FETCH_TIMEOUT_MS = 8000

/**
 * One GET of JSON from the service. A `fetch` that rejects, or that has not answered within `timeoutMs`, is
 * `Unreachable`; a refusal (`NeedsOpen`), any other status, and a body that is not JSON all mean the service answered.
 * A read that never ends cannot stall the page's timer chain.
 */
export async function fetchJson(fetchFn, path, { timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const controller =
    typeof globalThis.AbortController === 'function' ? new globalThis.AbortController() : null
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort()
      reject(new Unreachable('no answer in time'))
    }, timeoutMs)
  })
  const read = async () => {
    let reply
    try {
      reply = await fetchFn(path, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        ...(controller === null ? {} : { signal: controller.signal }),
      })
    } catch {
      throw new Unreachable('no answer')
    }
    if (reply.status === 403) throw new NeedsOpen()
    if (!reply.ok) throw new Error(`status ${reply.status}`)
    return reply.json()
  }
  try {
    return await Promise.race([read(), timeout])
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------------------------------------
// keeping the window live: a cheap poll says whether the store changed; the heavy documents are read again only then

/** How often the page asks the service whether anything changed while the window is visible. */
export const PULSE_MS = 2000
/** The most the page goes without reading its documents again, changed or not (the minute's words and anything the poll cannot see). */
export const FULL_READ_MS = 10000
/** How long the cheap poll may take. */
export const PULSE_TIMEOUT_MS = 4000

/** What the page remembers of its polling: the store's last change mark, when the documents were last tried, when anything was last heard (a poll counts), when the documents were last read for good, and since when the poll has failed. */
export function newPoll() {
  return { mark: null, fullAt: null, readAt: null, fullReadAt: null, pulseFailedSince: null }
}

/**
 * A poll that worked. Says whether the documents must be read again: the mark moved, the poll had failed (what is
 * shown may be old), nothing was read yet, or `FULL_READ_MS` passed. The new mark is kept whether or not a read follows.
 */
export function pulseSucceeded(poll, mark, now) {
  const moved = poll.mark !== null && mark !== poll.mark
  const old = poll.fullAt === null || now - poll.fullAt >= FULL_READ_MS || now < poll.fullAt
  const reread = moved || old || poll.pulseFailedSince !== null
  return { poll: { ...poll, mark, readAt: now, pulseFailedSince: null }, reread }
}

/** A poll that failed (no answer, an error, or a body that is not a pulse). */
export function pulseFailed(poll, now) {
  return { ...poll, pulseFailedSince: poll.pulseFailedSince ?? now }
}

/**
 * The documents were read: that is a read of everything. `mark` is the change mark taken just before the read (from
 * the poll that asked for it, or one the read took itself), so a change made after the read began is seen by the next
 * poll instead of waiting for the 10-second fallback; null keeps the mark the poll last saw.
 */
export function readSucceeded(poll, now, mark = null) {
  return { ...poll, ...(mark === null ? {} : { mark }), fullAt: now, readAt: now, fullReadAt: now }
}

/** The documents were tried and could not be read: the next try waits `FULL_READ_MS`, so a service that is down is not asked three times every 2 seconds. */
export function readFailed(poll, now) {
  return { ...poll, fullAt: now }
}

/** A pulse reply as the page may use it: a change mark and the health block; null for anything else. */
export function readPulse(body) {
  if (typeof body !== 'object' || body === null) return null
  if (typeof body.mark !== 'string' || typeof body.health !== 'object' || body.health === null)
    return null
  return { mark: body.mark, health: body.health }
}

/** The running PRowlet's version as a pulse carries it; null when it carries none (an older service) or nonsense. */
export function pulseApp(body) {
  const app = typeof body === 'object' && body !== null ? body.app : null
  return typeof app === 'string' && app !== '' && app.length <= 64 ? app : null
}

/** The shortest time between two reloads of one tab for a new version. */
export const RELOAD_GAP_MS = 60_000
/** How many versions one tab remembers having reloaded for. */
export const RELOADS_KEPT = 16
const RELOADS_KEY = 'prowlet-reloads'

/**
 * Whether the tab may reload itself for this version, and if so records that it did, with what the page hands to the one
 * that comes (`left`, read by `takeLeft`). The record is in the tab's session store, which a reload keeps, so a version
 * gets one reload, and a service that keeps naming new ones gets one a `RELOAD_GAP_MS`. A store that cannot be read or
 * written means no reload, so nothing handed over is ever lost.
 */
export function claimReload(storageOf, version, now, left) {
  try {
    const storage = storageOf()
    const done = JSON.parse(storage.getItem(RELOADS_KEY) ?? '{"versions":[]}')
    if (done.versions.includes(version)) return false
    if (typeof done.at === 'number' && Math.abs(now - done.at) < RELOAD_GAP_MS) return false
    const versions = [...done.versions, version].slice(-RELOADS_KEPT)
    storage.setItem(RELOADS_KEY, JSON.stringify({ versions, at: now, left }))
    return true
  } catch {
    return false
  }
}

/** The `[key, value]` pairs in what a page left whose value is of that type; anything else in it is dropped. */
const pairsOf = (type, list) =>
  (Array.isArray(list) ? list : []).filter(
    (pair) =>
      Array.isArray(pair) &&
      pair.length === 2 &&
      typeof pair[0] === 'string' &&
      typeof pair[1] === type &&
      pair[1] !== null,
  )

/**
 * What the page before the reload left, taken once: the open tabs, the pull request's inner tab, and by their keys the
 * dismissal reasons typed and the conversations with a question not sent or not settled. Nothing after a reload by hand.
 */
export function takeLeft(storageOf) {
  const left = { tabs: [], tab: TABS[0], reasons: [], asks: [] }
  try {
    const storage = storageOf()
    const { left: found, ...record } = JSON.parse(storage.getItem(RELOADS_KEY) ?? '{}')
    if (typeof found !== 'object' || found === null) return left
    storage.setItem(RELOADS_KEY, JSON.stringify(record))
    return {
      tabs: (Array.isArray(found.tabs) ? found.tabs : [])
        .filter((ref) => pullHref(ref?.repo, ref?.number) !== null)
        .slice(-MAX_TABS)
        .map(({ repo, number }) => ({ repo, number })),
      tab: TABS.includes(found.tab) ? found.tab : left.tab,
      reasons: pairsOf('string', found.reasons),
      asks: pairsOf('object', found.asks),
    }
  } catch {
    return left
  }
}

/**
 * Whether reloading the page now would interrupt or lose something: the new note's words, text in the field that has the
 * focus, a question being sent, a dialog, the palette or a menu that is open, a message on show, an action under way.
 * What was typed elsewhere does not hold it: `takeLeft` brings that back.
 */
export function holdsReload({ note, typing, asks, dialog, menu, message, busy }) {
  if (dialog || menu || message || busy || note.trim() !== '' || typing.trim() !== '') return true
  return asks.some((ask) => ask.sending)
}

/** How long ago, in the words the status bar uses: "just now", "12 s ago", "3 min ago", "2 h ago". */
export function ageWords(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000)
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds} s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} min ago`
  return `${Math.floor(minutes / 60)} h ago`
}

/** Whether a failed refresh was the service answering badly: anything but a connection that never answered. */
export function answeredBadly(error) {
  return !(error instanceof Unreachable)
}

/** A refresh that failed: the banner stays until one works, and the live region hears of it once (or when the button asks). */
export function refreshFailed(state, now, { manual, answered = false } = {}) {
  const first = state.failedSince === null
  const words = answered
    ? 'PRowlet answered with an error. Try Refresh again. If this stays, run prowlet status in the terminal.'
    : `Could not reach PRowlet. ${START_SERVICE}`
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
