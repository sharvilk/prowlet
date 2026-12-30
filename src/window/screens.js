// Activity, Usage and Settings, and the data side of the command palette (what it lists, how it matches, what an item
// does). Pure functions: data from the local API in, nodes out. The page's own wiring (the dialog, focus, the keys) is
// in app.js. The shared helpers and the frame are in render.js.
import {
  absoluteDate,
  absoluteTime,
  agoWords,
  ATTEMPT_WORDS,
  limitEndWords,
  clockWords,
  compact,
  dollars,
  githubUrl,
  h,
  kindTag,
  LIST_HREF,
  number,
  parseAction,
  plural,
  pullHref,
  pullTag,
  pullName,
  timeNode,
  shortFigure,
  ownerless,
} from './render.js'
import { chartCard, rowAge } from './home.js'
import { icon } from './icons.js'
import { PASS_WORDS } from './pull.js'
import { card, chip, columns, emptyList, fold, pageHead, pills, tabTrack, strip } from './parts.js'

// ---------------------------------------------------------------------------------------------
// Activity

/** The kinds of history row each filter chip stands for; a kind no chip names is a notice. */
export const ACTIVITY_CHIPS = [
  ['reviews', 'Reviews'],
  ['posts', 'Posts'],
  ['approvals', 'Approvals'],
  ['holds', 'Holds'],
  ['failures', 'Failures'],
  ['checks', 'Checks'],
  ['notices', 'Notices'],
]
const CHIP_OF_KIND = {
  review_started: 'reviews',
  review_done: 'reviews',
  review_requeued: 'reviews',
  review_usage: 'reviews',
  requested: 'reviews',
  posted_draft: 'posts',
  last_look: 'posts',
  approvals: 'approvals',
  usage_limit: 'holds',
  circuit_breaker: 'holds',
  paused: 'holds',
  request_reserve: 'holds',
  review_failed: 'failures',
  unannounced_failures: 'failures',
}
const KIND_TAG = {
  review_started: 'Started',
  review_done: 'Finished',
  review_requeued: 'Queued again',
  review_usage: 'Used Claude',
  requested: 'Requested',
  dropped: 'Dropped',
  posted_draft: 'Posted',
  last_look: 'Taken out',
  approvals: 'Approvals',
  usage_limit: 'Held',
  circuit_breaker: 'Held',
  paused: 'Paused',
  request_reserve: 'Held',
  review_failed: 'Failed',
  unannounced_failures: 'Failed',
  resumed: 'Resumed',
  dismissed: 'Dismissed',
  head_move: 'New commit',
  notification: 'Notice',
  pass: 'Check',
  config_unreadable: 'Notice',
}

/** The filter chip a history row belongs to, from its kind alone. */
export const chipOf = (kind) => CHIP_OF_KIND[kind] ?? 'notices'

/**
 * A routine check: the line written with what each check of GitHub found (`checked GitHub: 1 skipped`; `found: ...`
 * in rows of earlier versions).
 */
export const isCheck = (row) => row.kind === 'pass' && /^(checked GitHub|found): /.test(row.detail)
/** A check that found nothing new: it only skipped pull requests, queued none and held none back. */
export const isQuietCheck = (row) =>
  row.kind === 'pass' && /^(checked GitHub|found): \d+ skipped$/.test(row.detail)
/** The filter chip a history row belongs to: the routine checks have their own. */
export const chipOfRow = (row) => (isCheck(row) ? 'checks' : chipOf(row.kind))

/** What Activity remembers between refreshes: the kind chip (`all` or a chip name), the repository chip (null for all), and whether the quiet checks are shown under All. */
export const newActivityUi = () => ({ kind: 'all', repo: null, checks: false })

/** The state after a chip or the checks link is pressed; `value` is `kind:<chip>`, `repo:<owner/name>` or `checks:show` / `checks:hide`; one the page does not list changes nothing. */
export function chooseActivityChip(ui, value, doc) {
  if (typeof value !== 'string') return ui
  const [which, ...rest] = value.split(':')
  const name = rest.join(':')
  if (which === 'checks' && (name === 'show' || name === 'hide'))
    return ui.checks === (name === 'show') ? ui : { ...ui, checks: name === 'show' }
  if (which === 'kind' && (name === 'all' || ACTIVITY_CHIPS.some(([k]) => k === name)))
    return ui.kind === name ? ui : { ...ui, kind: name }
  if (which === 'repo') {
    if (name === 'all') return ui.repo === null ? ui : { ...ui, repo: null }
    if (!doc.activity.some((a) => a.repo === name)) return ui
    return { ...ui, repo: ui.repo === name ? null : name }
  }
  return ui
}

/** Whether the default view leaves the quiet checks out: under All with no repository chosen, until the owner asks for them. */
const hidesQuietChecks = (ui) => ui.kind === 'all' && ui.repo === null && ui.checks !== true

/** The rows the chips leave. */
export const filterActivity = (rows, ui) =>
  rows.filter(
    (a) =>
      (ui.kind === 'all' || chipOfRow(a) === ui.kind) &&
      (ui.repo === null || a.repo === ui.repo) &&
      !(hidesQuietChecks(ui) && isQuietCheck(a)),
  )

/** How many rows the default view is leaving out: the quiet checks. */
export const hiddenChecks = (rows, ui) =>
  hidesQuietChecks(ui) ? rows.filter(isQuietCheck).length : 0

/** A history sentence's clauses: it is cut at each `; ` that is not inside brackets. */
function clausesOf(detail) {
  const clauses = []
  let depth = 0
  let from = 0
  for (let at = 0; at < detail.length; at++) {
    if (detail[at] === '(') depth++
    else if (detail[at] === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && detail.startsWith('; ', at)) {
      clauses.push(detail.slice(from, at))
      from = at + 2
    }
  }
  clauses.push(detail.slice(from))
  return clauses
}

// Sentences of earlier versions, still in the history, whose first clause stops before what became of it.
const COUNT_ONLY = /^review done: \d+ findings?( \(dry run: nothing posted\))?$/
const OUTCOME =
  /^(posted |requested |left |would |found |nothing |stayed |needs you|could not |took back |a stop was|an earlier PRowlet draft|the (Comment|approval|request for changes|review could not|write was|pending review)|the .* may have been posted)/
const MERGED = 'the pull request was merged meanwhile'
// what was meant to be posted and was not; the draft left instead is the next clause
const DRAFT_INSTEAD = /^the (Comment|approval|request for changes) (was not|could not be) posted/
const WENT_ON = /^(given up|reviews are paused|tried again)/

/**
 * A history sentence as Activity shows it: `lead` says what happened and what became of it, `more` is every clause
 * after that. This version writes both in the first clause; an earlier one often put what became of it in the next.
 */
export function splitDetail(detail) {
  const clauses = clausesOf(detail)
  let cut = 1
  if (COUNT_ONLY.test(clauses[0]) && clauses[1] !== undefined) {
    if (clauses[1] === MERGED || DRAFT_INSTEAD.test(clauses[1])) cut = Math.min(3, clauses.length)
    else if (OUTCOME.test(clauses[1])) cut = 2
  } else if (/^(review failed|head moves): /.test(clauses[0])) {
    while (cut < clauses.length && WENT_ON.test(clauses[cut])) cut++
  }
  return { lead: clauses.slice(0, cut).join('; '), more: clauses.slice(cut) }
}

/**
 * Rows that follow each other and say the same thing (same kind, pull request and sentence) as one row with a count,
 * newest first like the rows: `{ row, count, oldest }` where `row` is the newest and `oldest` is the earliest `at`.
 * Rows with different sentences never join.
 */
export function collapseRows(rows) {
  const groups = []
  for (const row of rows) {
    const last = groups[groups.length - 1]
    if (
      last !== undefined &&
      last.row.kind === row.kind &&
      last.row.repo === row.repo &&
      last.row.number === row.number &&
      last.row.detail === row.detail
    ) {
      last.count += 1
      last.oldest = row.at
      last.key = row.id
    } else {
      // `key` is the oldest row's id: it stays when the same thing happens again, so an open "More" stays open
      groups.push({ row, count: 1, oldest: row.at, key: row.id })
    }
  }
  return groups
}

/** "6 times, 14:02 to 14:08": how many rows joined and when; a span over midnight names both dates. */
function repeatWords(group, zone) {
  const day = (iso) =>
    new Date(iso).toLocaleDateString('en-CA', zone === undefined ? {} : { timeZone: zone })
  const from = group.oldest
  const to = group.row.at
  const at = (iso) =>
    day(from) === day(to)
      ? clockWords(Date.parse(iso), zone)
      : absoluteTime(iso, zone === undefined ? {} : { zone })
  return `${group.count} times, ${at(from)} to ${at(to)}`
}

/** A row's sentence: its lead, and the rest behind "More". */
function activityWords(group) {
  const { row } = group
  const { lead, more } = splitDetail(
    row.kind === 'dropped' ? row.detail.replace(/^Dropped: /, '') : row.detail,
  )
  return [
    lead,
    group.count > 1 ? ` · ${repeatWords(group, group.zone)}` : null,
    more.length === 0
      ? null
      : fold(
          `act-${group.key}`,
          'act-more',
          'More',
          h(
            'ul',
            {},
            more.map((clause) => h('li', {}, clause)),
          ),
        ),
  ]
}

/** When a row happened: the clock (with the date once it is not today), then how long ago; the full time is the title. */
function activityTime(iso, now, zone) {
  const ago = agoWords(iso, now)
  if (ago === '') return null
  const options = zone === undefined ? {} : { zone }
  const full = absoluteTime(iso, options)
  const today = absoluteDate(iso, options) === absoluteDate(new Date(now).toISOString(), options)
  return h(
    'time',
    { datetime: iso, title: full },
    ago,
    h('span', { class: 'abs' }, today ? clockWords(Date.parse(iso), zone) : full),
  )
}

/** A filter as `tabTrack` and `pills` take it: `value` is what `chooseActivityChip` reads. */
const filterItem = (label, count, value, on) => ({
  key: `chip-${value}`,
  label,
  count,
  pressed: on,
  attrs: { 'data-chip': value },
})

/** The label colour of a history row: it only repeats what the word says. */
const tagTone = (row, chipName) => {
  if (chipName === 'holds' || row.kind === 'dropped') return 'draft'
  if (chipName === 'failures') return 'failed'
  if (chipName === 'approvals') return 'approved'
  if (chipName === 'posts') return 'commented'
  return 'queued'
}

function activityTable(doc, now, groups) {
  return h(
    'table',
    { class: 'grid act' },
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        ['Time', 'What', 'Pull request, and what happened'].map((c) =>
          h('th', { scope: 'col' }, c),
        ),
      ),
    ),
    h(
      'tbody',
      {},
      groups.map((g) => {
        const a = g.row
        const chipName = chipOfRow(a)
        const tone =
          chipName === 'holds' || a.kind === 'dropped'
            ? ' hold'
            : chipName === 'failures'
              ? ' fail'
              : ''
        return h(
          'tr',
          { class: `act-row${tone}` },
          h('td', { class: 'act-time' }, activityTime(a.at, now, doc.zone)),
          h('td', {}, chip(tagTone(a, chipName), KIND_TAG[a.kind] ?? 'Notice')),
          h(
            'td',
            { class: 'act-text' },
            a.repo === null ? null : [pullName(a.repo, a.number, `act-${a.id}`), ' '],
            activityWords({ ...g, zone: doc.zone }),
          ),
        )
      }),
    ),
  )
}

/** The figures over Activity: when the newest entry is from, and what stands out among the entries read. */
function activityStrip(all, now) {
  const held = all.filter((a) => chipOfRow(a) === 'holds').length
  const failed = all.filter((a) => chipOfRow(a) === 'failures').length
  return strip(
    [
      {
        label: 'Newest entry',
        value: all.length === 0 ? '–' : rowAge(now - Date.parse(all[0].at)),
        note: all.length === 0 ? 'nothing yet' : 'ago',
      },
      {
        label: 'Reviews finished',
        value: number(all.filter((a) => a.kind === 'review_done').length),
        note: `in the newest ${number(all.length)} entries`,
      },
      { label: 'Held up', value: number(held), note: 'waited for something', waits: held > 0 },
      { label: 'Failed', value: number(failed), note: 'did not work', waits: failed > 0 },
    ],
    'What stands out',
  )
}

/** The Activity screen from `/api/activity`: the kind and repository chips, then every row, holds and failures marked. */
export function activityView(doc, now, ui = newActivityUi(), inbox = null) {
  const all = doc.activity
  const shown = filterActivity(all, ui)
  const hidden = hiddenChecks(all, ui)
  const quiet = all.filter(isQuietCheck).length
  const newest = doc.truncated ? `These are the newest ${number(all.length)} entries. ` : ''
  const groups = collapseRows(shown)
  const repos = [...new Set(all.map((a) => a.repo).filter((r) => r !== null))].sort()
  const short = ownerless(repos)
  const inKind = (name) => all.filter((a) => name === 'all' || chipOfRow(a) === name).length
  const kinds = [
    filterItem('All', all.length, 'kind:all', ui.kind === 'all'),
    ...ACTIVITY_CHIPS.filter(([name]) => inKind(name) > 0 || ui.kind === name).map(
      ([name, label]) => filterItem(label, inKind(name), `kind:${name}`, ui.kind === name),
    ),
  ]
  const byRepo = repos.map((r) =>
    filterItem(short(r), all.filter((a) => a.repo === r).length, `repo:${r}`, ui.repo === r),
  )
  const toggles = hidden > 0 || (ui.kind === 'all' && ui.repo === null && ui.checks && quiet > 0)
  const checks = toggles
    ? h(
        'p',
        { class: 'card-line act-hidden' },
        newest,
        hidden > 0
          ? `${plural(hidden, 'check', 'checks')} that found nothing new ${hidden === 1 ? 'is' : 'are'} hidden. `
          : `${plural(quiet, 'check', 'checks')} that found nothing new ${quiet === 1 ? 'is' : 'are'} shown. `,
        h(
          'button',
          {
            type: 'button',
            class: 'linkish',
            'data-chip': hidden > 0 ? 'checks:show' : 'checks:hide',
            'data-key': 'checks-toggle',
          },
          hidden > 0 ? 'Show them' : 'Hide them',
        ),
      )
    : newest === ''
      ? null
      : h('p', { class: 'card-line' }, newest.trim())
  const history = h(
    'section',
    { class: 'card table-card scr', 'aria-label': 'History' },
    all.length === 0
      ? emptyList('Nothing has happened yet.')
      : [
          h(
            'div',
            { class: 'card-filters' },
            tabTrack('Filter by kind', kinds),
            byRepo.length === 0 ? null : pills('Filter by repository', byRepo),
          ),
          checks,
          shown.length === 0
            ? emptyList('Nothing here matches these filters.')
            : h(
                'div',
                // another filter is another list, which starts at its top
                { class: 'table-scroll', 'data-scroll': `table-${ui.kind}-${ui.repo ?? 'all'}` },
                activityTable(doc, now, groups),
              ),
        ],
  )
  return [
    pageHead('Activity', 'Everything PRowlet did, newest first.'),
    activityStrip(all, now),
    // Home's hours, from the inbox this page already reads
    columns([history], [inbox === null ? null : chartCard(inbox)], 'The hours of today'),
  ]
}

// ---------------------------------------------------------------------------------------------
// Usage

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

/**
 * The bar classes: a share of the whole, in steps of 5 percent, as a class because the page allows no inline style. A
 * share above zero is never drawn empty: it gets the smallest step.
 */
export const barClass = (share) => {
  const step = Math.min(20, Math.round(share * 20))
  return `pct-${share > 0 ? Math.max(1, step) : 0}`
}

const NOT_REPORTED = 'not reported'
const partialTotals = (t) =>
  t.attempts > 0 && (t.costUsd === null || t.partialPasses > 0 || t.unreportedPasses > 0)

/** The words for a period's figure that is null: nothing ran in it, or Claude Code gave no figure for what did. */
const missingFigure = (t) => (t.attempts === 0 ? 'none yet' : NOT_REPORTED)

/** A plus after a figure that is at least this much, because Claude Code did not report every step. */
const PARTIAL_WORDS = 'At least this much: Claude did not report every step.'

function periodCell(label, t, reviews, window) {
  const silent = t.attempts > 0 && (t.costUsd === null || t.outputTokens === null)
  const partial = !silent && partialTotals(t)
  const plus = partial ? '+' : ''
  const tokens =
    t.outputTokens === null
      ? t.attempts === 0
        ? null
        : `tokens ${NOT_REPORTED}`
      : `${compactCount(t.outputTokens)}${plus} tokens`
  const tries = t.attempts > reviews ? `${plural(t.attempts, 'try', 'tries')} in all.` : null
  return {
    label,
    value: t.costUsd === null ? missingFigure(t) : `${dollars(t.costUsd)}${plus}`,
    note: [plural(reviews, 'review', 'reviews'), tokens].filter((w) => w !== null).join(' · '),
    title: [
      window,
      tries,
      partial ? PARTIAL_WORDS : null,
      tokens === null || t.attempts === 0 ? null : 'Tokens are what Claude wrote.',
    ]
      .filter((w) => w !== null)
      .join(' '),
  }
}

/** What one review cost on average over the longest period; left out with no review or no cost to divide. */
function averagePart(totals, reviews, days) {
  if (reviews === 0 || totals.costUsd === null) return null
  const plus = partialTotals(totals) ? '+' : ''
  return {
    label: 'One review',
    value: `${dollars(totals.costUsd / reviews)}${plus}`,
    note: [
      'on average',
      totals.outputTokens === null
        ? null
        : `${compactCount(totals.outputTokens / reviews)}${plus} tokens`,
    ]
      .filter((w) => w !== null)
      .join(' · '),
    title: `The cost of the last ${days} days divided by the reviews in them.${plus === '' ? '' : ` ${PARTIAL_WORDS}`}`,
  }
}

const compactCount = (n) =>
  new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(
    Math.round(n),
  )

const dayName = (day) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })

/** What a screen reader hears for one bar of the chart. */
export function dayWords(d, today) {
  const when = d.day === today ? `${dayName(d.day)}, today so far` : dayName(d.day)
  if (d.attempts === 0) return `${when}: no review ran`
  const least = d.partial && d.day !== today ? 'at least ' : ''
  const cost =
    d.costUsd === null ? `cost ${NOT_REPORTED}` : `${least}${dollars(d.costUsd)} at API prices`
  return `${when}: ${cost}, ${plural(d.reviews, 'review', 'reviews')}, ${plural(d.attempts, 'try', 'tries')}`
}

/**
 * The top of the cost chart's scale: three equal round steps that hold the tallest day, so the labels read as whole
 * amounts.
 */
export function scaleTop(max) {
  if (!(max > 0)) return 0
  const third = max / 3
  const power = 10 ** Math.floor(Math.log10(third))
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((m) => m * power >= third * (1 - 1e-9))
  return step * power * 3
}

/** The dollar labels of the scale, top first: whole dollars when all of them are, cents otherwise. */
function scaleLabels(top) {
  const values = top === 0 ? [0] : [top, (top * 2) / 3, top / 3, 0]
  const whole = values.every((v) => Math.abs(v - Math.round(v)) < 1e-9)
  return values.map((v) => (whole ? `$${Math.round(v).toLocaleString('en-US')}` : dollars(v)))
}

const shortDay = (day) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
  })

/** The word under one bar: a date a week apart, far enough from the end not to run into "today". */
const dateUnder = (days, i) => {
  if (i === days.length - 1) return 'today'
  return i % 7 === 0 && i < days.length - 4 ? shortDay(days[i].day) : ''
}

function costChart(doc) {
  const days = doc.daily
  const today = days.length === 0 ? '' : days[days.length - 1].day
  const top = scaleTop(Math.max(0, ...days.map((d) => d.costUsd ?? 0)))
  if (days.every((d) => d.attempts === 0))
    return h('p', { class: 'card-line' }, 'No review has run in this period.')
  return [
    h(
      'div',
      { class: 'cost-plot' },
      h(
        'p',
        { class: 'y-axis', 'aria-hidden': 'true' },
        scaleLabels(top).map((words) => h('span', {}, words)),
      ),
      h(
        'ul',
        { class: 'bars', 'aria-label': `Cost per day, last ${days.length} days, at API prices` },
        days.map((d) => {
          const share = top === 0 || d.costUsd === null ? 0 : d.costUsd / top
          return h(
            'li',
            { class: 'day', title: dayWords(d, today) },
            h('span', {
              class: `bar ${barClass(share)}${d.partial ? ' partial' : ''}${d.day === today ? ' today' : ''}`,
            }),
            h('span', { class: 'sr' }, dayWords(d, today)),
          )
        }),
      ),
      h(
        'p',
        { class: 'axis', 'aria-hidden': 'true' },
        days.map((_, i) => h('span', {}, dateUnder(days, i))),
      ),
    ),
    h(
      'p',
      { class: 'card-line' },
      `${days.some((d) => d.partial && d.day !== today) ? 'A paler bar is a day whose whole cost is not known. ' : ''}The light bar is today, which is not over.`,
    ),
  ]
}

function passPanel(doc) {
  const total = doc.passes.reduce((sum, p) => sum + p.outputTokens, 0)
  return card(
    { id: 'pass-h', title: 'Where the tokens go', aside: `last ${doc.windowDays} days` },
    h('p', { class: 'card-line' }, `Output tokens by pass, last ${doc.windowDays} days.`),
    total === 0
      ? h('p', { class: 'card-line' }, 'No pass has reported output tokens in this period.')
      : h(
          'ul',
          { class: 'passbars sharebars' },
          doc.passes.map((p) => {
            const share = p.outputTokens / total
            const percent = Math.round(share * 100)
            return h(
              'li',
              { class: 'passbar sharebar' },
              h('span', { class: 'pn cut' }, PASS_WORDS[p.pass] ?? p.pass),
              h(
                'span',
                { class: 'track', 'aria-hidden': 'true' },
                h('span', { class: `fill ${barClass(share)}` }),
              ),
              h(
                'span',
                { class: 'pv' },
                percent === 0 ? '<1%' : `${percent}%`,
                h('span', { class: 'sr' }, ` of the output tokens (${number(p.outputTokens)})`),
              ),
            )
          }),
        ),
  )
}

function limitRow(label, value, note, share = null) {
  return h(
    'li',
    { class: 'limit' },
    h('p', { class: 'limit-top' }, h('span', {}, label), h('span', { class: 'mono' }, value)),
    share === null
      ? null
      : h(
          'span',
          { class: 'track', 'aria-hidden': 'true' },
          h('span', { class: `fill ${barClass(share)}` }),
        ),
    h('p', { class: 'limit-note' }, note),
  )
}

/** The limits in force: the daily cap and what is used of it, the spend limit per review and the usage-limit state. */
function limitsPanel(doc, inbox) {
  const today = inbox === null || inbox === undefined ? null : inbox.home.kpis.today
  const health = inbox === null || inbox === undefined ? null : inbox.health
  return card(
    { id: 'lim-h', title: 'Limits' },
    h(
      'ul',
      { class: 'limits' },
      today === null
        ? limitRow('Reviews per day', NOT_REPORTED, 'The lists could not be read just now.')
        : today.dailyCap === null
          ? limitRow(
              'Reviews per day',
              'No limit',
              `${plural(today.reviews, 'review', 'reviews')} started today. Set a daily cap in the terminal if you want one.`,
            )
          : limitRow(
              'Reviews per day',
              `${today.reviews} of ${today.dailyCap}`,
              today.reviews === 0
                ? `None started yet today; ${plural(today.dailyCap, 'review is', 'reviews are')} left. Counted from the start of your day.`
                : `${plural(Math.max(0, today.dailyCap - today.reviews), 'review is', 'reviews are')} left today. Counted from the start of your day.`,
              Math.min(1, today.reviews / today.dailyCap),
            ),
      limitRow(
        'Spend limit per review',
        doc.reviewBudgetUsd === null || doc.reviewBudgetUsd === undefined
          ? 'None'
          : dollars(doc.reviewBudgetUsd),
        'What one review may spend across all its passes, at API prices.',
      ),
      health === null
        ? limitRow('Claude usage limit', NOT_REPORTED, 'The lists could not be read just now.')
        : health.usageLimit === null
          ? limitRow('Claude usage limit', 'Clear', 'Reviews are not waiting for it.')
          : limitRow(
              'Claude usage limit',
              `until ${limitEndWords(health)}`,
              'Reviews wait until it ends.',
            ),
    ),
    h(
      'p',
      { class: 'card-line' },
      h('a', { href: '#/settings', 'data-key': 'limits-settings' }, 'See them in Settings'),
    ),
  )
}

/** The Usage screen from `/api/usage`; `inbox` (the frame's reply, or null) fills the limits. */
export function usageView(doc, now, inbox = null) {
  const keys = attemptKeys(doc.attempts)
  const reviews = doc.reviews ?? { today: 0, last7Days: 0, last30Days: 0 }
  const today = doc.daily?.[doc.daily.length - 1]
  return [
    pageHead('Usage', 'What reviews used of your Claude plan, at API prices. It is not a bill.'),
    strip(
      compact([
        periodCell('Today', doc.totals.today, reviews.today, 'Since the start of your day.'),
        periodCell(
          'Last 7 days',
          doc.totals.last7Days,
          reviews.last7Days,
          'The 7 × 24 hours up to now.',
        ),
        periodCell(
          `Last ${doc.windowDays} days`,
          doc.totals.last30Days,
          reviews.last30Days,
          `Today and the ${doc.windowDays - 1} days before it, each from the start of your day.`,
        ),
        averagePart(doc.totals.last30Days, reviews.last30Days, doc.windowDays),
      ]),
      'Usage in three periods',
    ),
    columns(
      [
        card(
          {
            id: 'cost-h',
            title: 'Cost per day',
            aside:
              today === undefined || today.attempts === 0 || today.costUsd === null
                ? null
                : `Today so far ${today.partial ? 'at least ' : ''}${dollars(today.costUsd)}, ${plural(today.reviews, 'review', 'reviews')}`,
            extra: 'cost-card scr',
          },
          Array.isArray(doc.daily) && doc.daily.length > 0
            ? costChart(doc)
            : h('p', { class: 'card-line' }, 'No daily figures were given.'),
        ),
        attemptsCard(doc, now, keys),
      ],
      [passPanel(doc), limitsPanel(doc, inbox)],
      'Where the tokens go, and the limits',
    ),
  ]
}

/** How long one attempt took, short: "under 1 m", "7 m", "1 h 5 m"; empty when the run was not timed. */
export function tookWords(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  const minutes = Math.round(ms / 60000)
  if (minutes < 1) return 'under 1 m'
  if (minutes < 60) return `${minutes} m`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} m`
}

/** How an attempt ended, and which one it was when it was not the first. */
const attemptWords = (a) =>
  `${ATTEMPT_WORDS[a.outcome] ?? 'Unknown'}${a.attempt > 1 ? `, try ${a.attempt}` : ''}`

function attemptsCard(doc, now, keys) {
  const timed = doc.attempts.some((a) => tookWords(a.tookMs) !== '')
  const heads = [
    ['When'],
    ['Pull request'],
    ['Result'],
    timed ? ['Took', 'num'] : null,
    ['Output tokens', 'num'],
    ['Cost', 'num'],
  ].filter((head) => head !== null)
  return card(
    { id: 'att-h', title: 'Every run', aside: 'newest first', extra: 'table-card attempts scr' },
    doc.attempts.length === 0
      ? h('p', { class: 'card-line' }, 'No review has run in this period.')
      : h(
          'div',
          { class: 'table-scroll', 'data-scroll': 'table' },
          h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              {},
              h(
                'tr',
                {},
                heads.map(([words, extra]) => h('th', { scope: 'col', class: extra ?? '' }, words)),
              ),
            ),
            h(
              'tbody',
              {},
              doc.attempts.map((a, row) =>
                h(
                  'tr',
                  {},
                  h('td', { class: 'when' }, timeNode(a.at, now, false)),
                  h(
                    'td',
                    { class: 'att-pull' },
                    pullName(a.repo, a.number, keys[row]),
                    a.title ? h('span', { class: 'att-title', title: a.title }, a.title) : null,
                  ),
                  h('td', {}, attemptWords(a)),
                  timed ? h('td', { class: 'num took' }, shortFigure(tookWords(a.tookMs))) : null,
                  h(
                    'td',
                    { class: `num tokens${a.totals.outputTokens === null ? ' unreported' : ''}` },
                    a.totals.outputTokens === null ? NOT_REPORTED : number(a.totals.outputTokens),
                  ),
                  h(
                    'td',
                    { class: `num cost${a.totals.costUsd === null ? ' unreported' : ''}` },
                    a.totals.costUsd === null ? NOT_REPORTED : dollars(a.totals.costUsd),
                  ),
                ),
              ),
            ),
          ),
        ),
    doc.truncated
      ? h(
          'p',
          { class: 'card-line' },
          `These are the newest ${number(doc.attempts.length)}. The figures above count all of them.`,
        )
      : null,
  )
}

// ---------------------------------------------------------------------------------------------
// Settings

const yesNo = (value) => (value ? 'On' : 'Off')
const orNone = (value, none) =>
  value === null || value === undefined || value === '' ? none : String(value)

/** `[notify] headline` in words. */
const HEADLINE_WORDS = {
  reason_first: 'Reason first',
  needs_you: 'Needs you',
  reason_only: 'Reason only',
}

/** One line each for the settings the window lists by key; a setting not here is shown without a meaning, never with a guessed one. */
const MEANINGS = {
  'github.account': 'The GitHub account PRowlet is pinned to.',
  'watch.allow':
    'Whether every repository where your review is requested is watched, or only the listed ones.',
  'watch.safety_net_search_minutes':
    'How often PRowlet searches GitHub for requests its notifications missed.',
  'skip.labels': 'Pull requests with one of these labels are skipped.',
  'skip.authors': 'Pull requests by one of these authors are skipped.',
  'schedule.time_zone': 'The zone that decides quiet hours and what counts as today.',
  'schedule.max_reviews_per_day': 'The most reviews started in one day; none means no limit.',
  'schedule.reviews_at_once': 'The most reviews that run at the same time.',
  'schedule.quiet_hours': 'Hours when no review starts.',
  'schedule.wait_for_interactive': 'Hold reviews while a Claude Code session is open on this Mac.',
  'schedule.interactive_unknown': 'What to do when open sessions cannot be detected.',
  'schedule.review_budget_usd': 'What one review may spend across all its passes, at API prices.',
  'schedule.review_model': 'The Claude model reviews use; none means your Claude default.',
  'notify.macos': 'A desktop notification on this Mac for what needs you.',
  'notify.webhook': 'A webhook told what needs you. Its address is never shown here.',
  'notify.headline': 'What a pull request left for you to review says first.',
  'clones.max_gib': "A new clone is refused once PRowlet's clone store is this large.",
  'window.port': "The port of this window's service, on 127.0.0.1.",
}

/** A setting's row: its label, `config.toml` key, value, whether it is the default, and what it means. */
function setting(changed, key, label, value) {
  const status =
    changed === null || key === 'github.account' ? null : changed.has(key) ? 'Changed' : 'Default'
  return h(
    'li',
    { class: 'set-row' },
    h(
      'div',
      { class: 'set-name' },
      h('span', {}, label),
      MEANINGS[key] === undefined ? null : h('span', { class: 'set-meaning' }, MEANINGS[key]),
    ),
    h(
      'div',
      { class: 'set-val' },
      h(
        'span',
        { class: 'set-value' },
        status === null
          ? null
          : h(
              'span',
              { class: `set-status ${status.toLowerCase()}`, title: status },
              h('span', { class: 'sr' }, `${status}: `),
            ),
        value,
      ),
      h('span', { class: 'mono set-key' }, key),
    ),
  )
}

const group = (id, heading, section, rows) =>
  card(
    { id, title: heading, aside: section, extra: 'set-group' },
    h('ul', { class: 'set-rows' }, rows),
  )

const onOff = (value) => (value === null ? 'Default' : yesNo(value))

/** The repositories listed in the file, each with what it sets for itself; "Default" is what it leaves to the rest. */
const repoCard = (repos) =>
  card(
    { id: 's-repos', title: 'Repositories', aside: '[repos."owner/name"]', extra: 'set-group' },
    repos.length === 0
      ? h('p', { class: 'card-line' }, 'None listed')
      : h(
          'div',
          { class: 'table-scroll', 'data-scroll': 'table' },
          h(
            'table',
            { class: 'grid set-repos' },
            h(
              'thead',
              {},
              h(
                'tr',
                {},
                ['Repository', 'Publish', 'Approve', 'Team requests'].map((c) =>
                  h('th', { scope: 'col' }, c),
                ),
              ),
            ),
            h(
              'tbody',
              {},
              repos.map((r) =>
                h(
                  'tr',
                  { class: 'set-row' },
                  h('td', { class: 'mono' }, r.pattern),
                  h('td', {}, r.publish === null ? 'Default' : r.publish),
                  h('td', {}, onOff(r.approve)),
                  h('td', {}, onOff(r.teams)),
                ),
              ),
            ),
          ),
        ),
  )

/** "key = value" as a row of the "Changed elsewhere" group; a line that is not in that form is shown whole. */
function otherRow(line) {
  const at = line.indexOf(' = ')
  return at < 0
    ? h('li', { class: 'set-row' }, h('div', { class: 'set-name' }, line))
    : h(
        'li',
        { class: 'set-row' },
        h('div', { class: 'set-name mono' }, line.slice(0, at)),
        h('div', { class: 'set-val' }, h('span', { class: 'set-value' }, line.slice(at + 3))),
      )
}

/** The "Also set in the file" group: the lines whose key the screen does not already list above; null when none is left. */
function alsoSet(lines, shown) {
  const rest = lines.filter((line) => {
    const at = line.indexOf(' = ')
    return at < 0 || !shown.has(line.slice(0, at))
  })
  return rest.length === 0
    ? null
    : group('s-changed', 'Also set in the file', 'the other tables', rest.map(otherRow))
}

/**
 * The setting groups in two columns of about the same length: the first group starts the left column, then the longest
 * group left goes to the shorter column, and each column keeps the groups in the order the file has them. A group is as
 * long as its rows plus a heading.
 */
export function twoColumns(groups) {
  const present = groups.filter((g) => g !== null)
  const rowsIn = (node) =>
    typeof node !== 'object' || node === null
      ? 0
      : String(node.attrs?.class ?? '')
            .split(' ')
            .includes('set-row')
        ? 1
        : (node.children ?? []).reduce((sum, child) => sum + rowsIn(child), 0)
  const weight = (g) => 2 + rowsIn(g)
  const columns = [
    { at: [], length: 0 },
    { at: [], length: 0 },
  ]
  const byLength = present
    .map((g, at) => ({ g, at, w: weight(g) }))
    .slice(1)
    .sort((a, b) => b.w - a.w)
  if (present.length > 0) {
    columns[0].at.push(0)
    columns[0].length = weight(present[0])
  }
  for (const { at, w } of byLength) {
    const shorter = columns[0].length <= columns[1].length ? columns[0] : columns[1]
    shorter.at.push(at)
    shorter.length += w
  }
  return columns.map((c) =>
    h(
      'div',
      { class: 'set-col' },
      c.at.sort((a, b) => a - b).map((at) => present[at]),
    ),
  )
}

/** The Settings screen from `/api/settings`: shown, never changed. A webhook's address is never in the document, and never drawn. */
export function settingsView(doc) {
  const changed = Array.isArray(doc.changed) ? new Set(doc.changed) : null
  const shown = new Set()
  const row = (key, label, value) => {
    shown.add(key)
    return setting(changed, key, label, value)
  }
  return [
    pageHead('Settings', 'How PRowlet is set up on this Mac.'),
    h(
      'div',
      { class: 'card set-how' },
      icon('lock', 17),
      h(
        'p',
        {},
        h('strong', {}, 'Change settings in the terminal.'),
        ' This window only shows them; it never changes a setting.',
        changed === null ? '' : ' A green dot marks one you changed.',
      ),
    ),
    h(
      'div',
      { class: 'set-grid' },
      ...twoColumns([
        group('s-sched', 'When it reviews', '[schedule]', [
          row('schedule.time_zone', 'Time zone', doc.schedule.timeZone),
          row(
            'schedule.max_reviews_per_day',
            'Reviews per day',
            orNone(doc.schedule.dailyCap, 'No limit'),
          ),
          row(
            'schedule.reviews_at_once',
            'Reviews at once',
            String(doc.schedule.reviewsAtOnce ?? 1),
          ),
          row('schedule.quiet_hours', 'Quiet hours', orNone(doc.schedule.quietHours, 'None')),
          row(
            'schedule.wait_for_interactive',
            'Wait while a Claude Code session is open',
            yesNo(doc.schedule.waitForInteractive),
          ),
          row(
            'schedule.interactive_unknown',
            'When open sessions cannot be detected',
            doc.schedule.whenInteractiveUnknown === 'wait' ? 'Wait' : 'Run',
          ),
          row(
            'schedule.review_budget_usd',
            'Spend limit per review',
            doc.schedule.reviewBudgetUsd === null ? 'None' : dollars(doc.schedule.reviewBudgetUsd),
          ),
          row(
            'schedule.review_model',
            'Model',
            orNone(doc.schedule.reviewModel, 'Your Claude default'),
          ),
        ]),
        group('s-watch', 'What it watches', '[watch] and [skip]', [
          row(
            'watch.allow',
            'Repositories',
            doc.watch.allow === 'all'
              ? 'Every repository where your review is requested'
              : 'Only the ones listed below',
          ),
          row(
            'watch.safety_net_search_minutes',
            'Safety-net search',
            `every ${doc.watch.safetyNetMinutes} minutes`,
          ),
          row('skip.labels', 'Skipped labels', orNone(doc.watch.skipLabels.join(', '), 'None')),
          row('skip.authors', 'Skipped authors', orNone(doc.watch.skipAuthors.join(', '), 'None')),
        ]),
        repoCard(doc.watch.repos),
        group('s-notify', 'Notifications', '[notify]', [
          row('notify.macos', 'Desktop notifications', yesNo(doc.notify.macos)),
          row('notify.webhook', 'Webhook', doc.notify.webhook ? 'Set' : 'Not set'),
          row('notify.headline', 'Headline', HEADLINE_WORDS[doc.notify.headline] ?? 'Unknown'),
        ]),
        group('s-acct', 'Account', '[github]', [
          row('github.account', 'GitHub account', doc.account),
        ]),
        group('s-other', 'Other', '[clones] and [window]', [
          row(
            'clones.max_gib',
            'Clone store size limit',
            doc.clonesMaxGib === null ? 'No limit' : `${doc.clonesMaxGib} GiB`,
          ),
          row('window.port', 'Window port', String(doc.windowPort)),
        ]),
        alsoSet(doc.other, shown),
      ]),
    ),
  ]
}

// ---------------------------------------------------------------------------------------------
// The command palette: what it lists, how it matches and what an item does

/** The views the palette can open, in the order it lists them. */
export const PALETTE_VIEWS = [
  ['Home', '#/'],
  ['Needs you', LIST_HREF.needs],
  ['Drafts ready', LIST_HREF.drafts],
  ['Blockers', LIST_HREF.blockers],
  ['Your call', LIST_HREF.call],
  ['Approved', LIST_HREF.approved],
  ['Commented', LIST_HREF.changes],
  ['Changes asked', LIST_HREF.requested],
  ['No findings', LIST_HREF.none],
  ['Failed', LIST_HREF.failed],
  ['Backlog', LIST_HREF.backlog],
  ['Activity', '#/activity'],
  ['Usage', '#/usage'],
  ['Memory', '#/memory'],
  ['Settings', '#/settings'],
]

/** The most pull requests the palette lists at once. */
export const PALETTE_PULLS = 8

/**
 * How well a query matches some text: null when any word of the query is missing from it, else a score (a word at the
 * start of the text or of a word in it scores more than one in the middle). Plain, case-insensitive substrings: there is
 * no fuzzy matching, so a result is always one the typed letters spell out.
 */
export function matchScore(query, text) {
  const words = String(query)
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== '')
  const haystack = String(text).toLowerCase()
  let score = 0
  for (const word of words) {
    const at = haystack.indexOf(word)
    if (at < 0) return null
    score += at === 0 ? 3 : /[\s/#_.-]/.test(haystack.charAt(at - 1)) ? 2 : 1
  }
  return score
}

const refOf = (repo, num) => `${repo}#${num}`

/** The pull requests the palette knows: what waits on you, what finished recently, then the open tabs (first, when the tab strip's "more" button opened it); each once. */
export function palettePulls(inbox, tabs, tabsFirst = false) {
  const seen = new Map()
  const add = (repo, num, titleText, item) => {
    if (typeof repo !== 'string' || githubUrl(repo, num) === null) return
    const key = refOf(repo, num)
    const known = seen.get(key)
    if (known === undefined)
      seen.set(key, { repo, number: num, title: titleText, item, waiting: false })
  }
  const waitingKeys = new Set()
  for (const i of inbox?.needsYou ?? []) {
    add(i.repo, i.number, i.title, i)
    if (i.repo !== null) waitingKeys.add(refOf(i.repo, i.number))
  }
  for (const i of inbox?.recent ?? []) add(i.repo, i.number, i.title, i)
  for (const i of inbox?.own ?? []) add(i.repo, i.number, i.title, i)
  for (const t of tabs) add(t.repo, t.number, null, null)
  const all = [...seen.values()].map((p) => ({
    ...p,
    waiting: waitingKeys.has(refOf(p.repo, p.number)),
  }))
  if (!tabsFirst) return all
  // opened from the tab strip's "more" button: the open tabs lead, in the strip's order
  const place = (p) => tabs.findIndex((t) => t.repo === p.repo && t.number === p.number)
  const open = all.filter((p) => place(p) >= 0).sort((a, b) => place(a) - place(b))
  return [...open, ...all.filter((p) => place(p) < 0)]
}

/** The palette's item for the finding that has focus on the pull request page: dismiss it, or undo its dismissal. Null when none has focus there. */
function findingItem(finding, target) {
  if (finding === null || finding === undefined) return null
  if (finding.repo !== target.repo || Number(finding.number) !== target.number) return null
  const kind = finding.dismissed ? 'undismiss-finding' : 'dismiss-finding'
  const action = parseAction({
    action: kind,
    repo: finding.repo,
    number: String(finding.number),
    finding: finding.id,
    head: finding.head,
    ref: finding.ref,
  })
  if (action === null) return null
  return {
    id: `action:${kind}`,
    kind: 'action',
    label: finding.dismissed ? `Undo dismissal of ${finding.id}` : `Dismiss finding ${finding.id}`,
    run: { kind: 'confirm', action },
  }
}

/**
 * The palette's results for a query, in sections: pull requests, then (for the target) the actions that exist, then
 * the views. `context` is `{ inbox, tabs, route, pull, selected }`: the frame's inbox reply, the open tabs, the route
 * on screen, the pull request page's document when it is on screen, the finding card that has focus there (`finding`), and the selected row on a group's page. The target
 * of the actions is the pull request on screen, else the selected row, else (when something was typed) the first match.
 * Each item says what choosing it does (`run`); an action's run is only ever a request to confirm it.
 */
export function paletteResults(context, query) {
  const pulls = palettePulls(context.inbox, context.tabs, context.tabsFirst === true)
  const q = String(query).trim()
  const ranked = pulls
    .map((p, order) => ({
      p,
      order,
      score: q === '' ? 0 : matchScore(q, `${refOf(p.repo, p.number)} ${p.title ?? ''}`),
    }))
    .filter((r) => r.score !== null)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, PALETTE_PULLS)
    .map(({ p }) => ({
      id: `pull:${refOf(p.repo, p.number)}`,
      kind: 'pull',
      repo: p.repo,
      number: p.number,
      label: p.title,
      item: p.item,
      run: { kind: 'go', hash: pullHref(p.repo, p.number) },
    }))
  const on = context.route?.name === 'pull' ? context.route : null
  let target = null
  let fromMatch = false
  if (on !== null) {
    const known = pulls.find((p) => p.repo === on.repo && p.number === on.number)
    const waiting =
      context.pull?.notifications?.some((n) => n.waiting === true) ?? known?.waiting ?? false
    target = { repo: on.repo, number: on.number, waiting, draft: context.pull?.draft != null }
  } else if (context.selected != null) {
    const known = pulls.find(
      (p) => p.repo === context.selected.repo && p.number === context.selected.number,
    )
    target = {
      repo: context.selected.repo,
      number: context.selected.number,
      waiting: context.selected.waiting ?? known?.waiting ?? false,
      draft: false,
    }
  } else if (q !== '' && ranked.length > 0) {
    const first = ranked[0]
    fromMatch = true
    const known = pulls.find((p) => p.repo === first.repo && p.number === first.number)
    target = {
      repo: first.repo,
      number: first.number,
      waiting: known?.waiting === true,
      draft: false,
    }
  }
  const actions = []
  let actionTitle = 'Actions'
  if (target !== null && githubUrl(target.repo, target.number) !== null) {
    const ref = refOf(target.repo, target.number)
    const pullData = { repo: target.repo, number: String(target.number) }
    const act = (kind, label) => {
      const action = parseAction({ action: kind, ...pullData })
      return action === null
        ? null
        : { id: `action:${kind}`, kind: 'action', label, run: { kind: 'confirm', action } }
    }
    actions.push(
      {
        id: 'action:open',
        kind: 'action',
        label: 'Open in GitHub',
        run: { kind: 'open', url: githubUrl(target.repo, target.number) },
      },
      act('review-again', 'Review again'),
      target.waiting ? act('dismiss', 'Dismiss from my inbox') : null,
      target.draft ? act('post-draft', 'Post the draft') : null,
      findingItem(context.finding, target),
    )
    actionTitle = `For ${ref}`
  }
  const sections = [
    { title: 'Pull requests', items: ranked },
    {
      title: actionTitle,
      items: actions.filter(
        (a) => a !== null && (q === '' || fromMatch || matchScore(q, a.label) !== null),
      ),
    },
    {
      title: 'Go to',
      items: PALETTE_VIEWS.filter(([label]) => q === '' || matchScore(q, label) !== null).map(
        ([label, hash]) => ({
          id: `view:${hash}`,
          kind: 'view',
          label,
          run: { kind: 'go', hash },
        }),
      ),
    },
  ].filter((s) => s.items.length > 0)
  return { sections, items: sections.flatMap((s) => s.items) }
}

/**
 * What choosing an item does, as data for the page: `go` (change the address), `open` (a pull request on GitHub, in a
 * new tab) or `confirm` (the page asks the same confirmation as the button of that action; nothing is requested until
 * the owner confirms). The palette never makes a request of its own.
 */
export function runItem(item) {
  if (item.run.kind === 'confirm') return { kind: 'confirm', action: item.run.action }
  return item.run
}

/** The selected index after a key: arrows wrap, Home and End jump; any other key leaves it (null). */
export function movePalette(index, key, count) {
  if (count < 1) return null
  switch (key) {
    case 'ArrowDown':
      return (index + 1) % count
    case 'ArrowUp':
      return (index - 1 + count) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}

/** The palette's list drawn from its results; the item at `index` is the selected option. */
export function paletteView(results, index) {
  let at = 0
  if (results.items.length === 0) return [h('p', { class: 'palette-none' }, 'Nothing matches.')]
  return results.sections.map((section) =>
    h(
      'div',
      { class: 'palette-section', role: 'group', 'aria-label': section.title },
      h('h3', {}, section.title),
      section.items.map((item) => {
        const mine = at++
        return h(
          'div',
          {
            id: `palette-opt-${mine}`,
            class: mine === index ? 'palette-item on' : 'palette-item',
            role: 'option',
            'aria-selected': mine === index ? 'true' : 'false',
            'data-palette': item.id,
          },
          item.kind === 'pull'
            ? [
                pullTag(item.repo, item.number),
                h('span', { class: 'palette-title' }, item.label ?? ''),
                item.item === null
                  ? null
                  : kindTag(item.item.kind, item.item.counts, item.item.why, item.item.headline),
              ]
            : h('span', { class: 'palette-title' }, item.label),
        )
      }),
    ),
  )
}

/** The key hints at the bottom of the palette. */
export const PALETTE_HINTS = '↑ ↓ move · Enter run · Esc close'

/** What the live region says as the results change. */
export const paletteWords = (count) =>
  count === 0 ? 'No results.' : `${plural(count, 'result', 'results')}.`
