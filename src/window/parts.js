// The parts every screen is built from, as plain functions that return node trees (see `h` in render.js). Their looks are
// the "Shared parts" rules of window.css. A screen composes these and adds only what is its own.
import { icon } from './icons.js'
import { owl } from './owl.js'
import { h, SEVERITY_MARKER, findingWords, severityCount } from './render.js'

/** A card: the surface everything on a screen sits on. `title` is its heading, `aside` the quiet words at its end. */
export function card({ id, title, aside, extra = '' }, ...body) {
  return h(
    'section',
    { class: `card ${extra}`.trim(), ...(id && title ? { 'aria-labelledby': id } : {}) },
    title
      ? h(
          'div',
          { class: 'card-head' },
          h('h2', { id }, title),
          aside ? h('span', { class: 'card-aside' }, aside) : null,
        )
      : null,
    ...body,
  )
}

/**
 * The strip of numbers over a screen: one card in parts, the same height on every screen, so nothing under it moves from
 * one screen to the next. Each is `{ label, value, note, href, waits, good, title }`; `waits` colours the number amber,
 * for what waits on the reader, and `good` green, beside the label that says so.
 */
export function strip(cells, label = 'Key numbers') {
  const tone = (cell) => (cell.waits ? ' waits' : cell.good ? ' good' : '')
  return h(
    'section',
    { class: 'card strip', 'aria-label': label },
    cells.map((cell) =>
      h(
        cell.href ? 'a' : 'div',
        {
          class: 'strip-cell',
          ...(cell.title ? { title: cell.title } : {}),
          ...(cell.href ? { href: cell.href, 'data-key': cell.key } : {}),
        },
        h('span', { class: 'strip-label' }, cell.label),
        h('span', { class: `strip-value${tone(cell)}` }, cell.value),
        cell.note ? h('span', { class: 'strip-note cut' }, cell.note) : null,
      ),
    ),
  )
}

/** The first cell of a table row's name: the title, and under it the repository, number and author. */
export const twoLines = (first, second) => [
  h('span', { class: 'row-title cut' }, first),
  h('span', { class: 'row-sub cut' }, second),
]

export const CHIPS = ['draft', 'commented', 'approved', 'changes', 'failed', 'reviewing', 'queued']

/** A label in a table: the word says the state, the colour only repeats it. */
export const chip = (kind, words) =>
  h('span', { class: `lbl lbl-${CHIPS.includes(kind) ? kind : 'queued'}` }, words)

/** "1 blocker, 2 minor, 2 nits": the findings by severity, in the few words a table cell has room for. */
const shortWords = (counts) =>
  Object.keys(SEVERITY_MARKER)
    .filter((s) => (counts[s] ?? 0) > 0)
    .map((s) => severityCount(s, counts[s]))
    .join(', ')

/** One small bar for each finding in the colour of its severity (ten at most), then the words. Null with no finding. */
export function findingsMark(counts) {
  const full = findingWords(counts)
  if (!full) return null
  const bars = Object.keys(SEVERITY_MARKER).flatMap((severity) =>
    Array.from({ length: Math.min(counts[severity] ?? 0, 10) }, () => severity),
  )
  const worst = bars[0] ?? 'nit'
  return h(
    'span',
    { class: `fmark worst-${worst}`, title: full },
    h(
      'span',
      { class: 'fmark-bars', 'aria-hidden': 'true' },
      bars.slice(0, 10).map((severity) => h('span', { class: `fbar sev-${severity}` })),
    ),
    h('span', { class: 'fmark-words' }, shortWords(counts)),
  )
}

/** Tabs in a dark track; the current one is raised. Each item is `{ key, label, count, pressed, attrs }`. */
export function tabTrack(label, items) {
  return h(
    'div',
    { class: 'track-tabs', role: 'group', 'aria-label': label },
    items.map((item) =>
      h(
        'button',
        {
          type: 'button',
          class: 'track-tab',
          'data-key': item.key,
          'aria-pressed': String(item.pressed === true),
          ...item.attrs,
        },
        item.label,
        item.count === undefined || item.count === null
          ? null
          : h('span', { class: 'count' }, String(item.count)),
      ),
    ),
  )
}

/** Filter pills: the same items as `tabTrack`, each on its own and free to wrap. */
export function pills(label, items) {
  const track = tabTrack(label, items)
  return h('div', { ...track.attrs, class: 'pills' }, track.children)
}

/** The one thing that is off, above the content: what is wrong in bold, what happens next, one or two buttons. */
export function banner({ iconName = 'warning', title, text, buttons = [], extra = '' }) {
  return h(
    'div',
    { class: `callout ${extra}`.trim() },
    icon(iconName, 17),
    h('p', {}, h('strong', {}, title), text ? ` ${text}` : null),
    buttons.length ? h('div', { class: 'callout-buttons' }, buttons) : null,
  )
}

/** A dark button, or the one light button of a screen. */
export const button = (words, attrs = {}, primary = false) =>
  h('button', { type: 'button', ...attrs, class: primary ? 'pbtn primary' : 'pbtn' }, words)

/** A square button that shows an icon only, so it says its name. */
export const iconButton = (name, label, attrs = {}) =>
  h(
    'button',
    { type: 'button', ...attrs, class: 'pbtn icon-only', 'aria-label': label, title: label },
    icon(name),
  )

/** A bar for an amount that comes from data: its length is an SVG width, which the page's policy allows. */
export function valueBar(value, max, tone = 'green') {
  const share = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0
  return h(
    'svg',
    {
      class: `vbar tone-${tone}`,
      'aria-hidden': 'true',
    },
    // no viewBox: a scaled drawing would stretch the round ends with the bar's width
    h('rect', { class: 'vbar-track', width: '100%', height: '6', rx: '3' }),
    h('rect', { class: 'vbar-fill', width: `${Math.round(share * 100)}%`, height: '6', rx: '3' }),
  )
}

/** A list with nothing in it: the owl with its ring, one sentence, and at most one thing to do. */
export const emptyList = (words, action = null, state = 'idle') =>
  h('div', { class: 'empty-list' }, owl(state, { size: 'empty' }), h('p', {}, words), action)

/**
 * A screen's title, always its first node: the frame shows it in the top bar, beside the search and Pause. `says` is one
 * sentence on what the screen holds now. `back` is `{ href, words }`, the list the screen was opened from.
 */
export const pageHead = (title, says = null, { back = null, extra = '' } = {}) =>
  h(
    'div',
    { class: `page-head ${extra}`.trim() },
    back
      ? h(
          'a',
          { class: 'page-back', href: back.href, 'data-key': 'page-back' },
          back.words,
          icon('chevron', 12),
        )
      : null,
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'page-title cut' }, title),
    says ? h('p', { class: 'page-says cut' }, says) : null,
  )

/** A section that opens and closes. `app.js` keeps it as the owner left it when the screen is drawn again, by its name. */
export const fold = (name, className, summary, ...inside) =>
  h(
    'details',
    { class: className, 'data-section': name },
    h('summary', { 'data-key': `section-${name}` }, summary),
    ...inside,
  )

/**
 * A screen in two columns: what it is about, and beside it what explains it. The main column fills the height and its
 * table scrolls; the side column scrolls by itself in a low window and goes under the main one in a narrow window.
 */
export const columns = (main, side, label = 'More about this list') =>
  h(
    'div',
    { class: 'columns' },
    h('div', { class: 'column-main' }, main),
    h('aside', { class: 'column-side', 'aria-label': label, 'data-scroll': 'side' }, side),
  )
