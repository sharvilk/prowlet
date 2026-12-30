// Home: the strip of numbers, the one banner, one table of pull requests (what needs you first, then what is being
// reviewed, what is in line and what finished) and, beside it, the owl with the line, the hours of the chart and what
// ended today. Every number comes from `inbox.home` and `inbox.health`; a number the service could not compute honestly
// is not drawn. The shared helpers and the frame around the screen are in render.js, the shared parts in parts.js.
//
//   pageHead   Home, one sentence
//   strip      Needs you, Queue, Reviewed, Median wait, Started today, cost
//   banner     only when something is off
//   columns    [ table card                                  ] [ owl, arrived and reviewed, ended today ]
import { icon } from './icons.js'
import { OWL_STATES, owl, owlState } from './owl.js'
import {
  banner,
  chip,
  columns,
  emptyList,
  findingsMark,
  pageHead,
  strip,
  tabTrack,
  twoLines,
} from './parts.js'
import {
  absoluteTime,
  actionButton,
  checkNowButton,
  clockTime,
  commandButton,
  runningWords,
  START_SERVICE,
  againTag,
  compact,
  dollars,
  findingWords,
  githubLink,
  h,
  GROUP_TITLES,
  HOME_GROUPS,
  HOME_LISTS,
  holdWords,
  isConnectionLost,
  kindTag,
  LIST_HREF,
  OWN_WAITS_WORDS,
  waitsWords,
  number,
  plural,
  pullActions,
  pullHref,
  pullLabel,
  pullName,
  pullTag,
  replacedLine,
  shownKind,
  shortFigure,
  shortWhy,
} from './render.js'

/** The key of the Resume button in the alert, so focus stays on it across a redraw. */
export const ALERT_BUTTON_KEY = 'action-alert'

/** More than this many waiting on the owner, and Today folds them by reason. */
export const FOLD_ABOVE = 10

const LIST_WORDS = {
  today: 'Today',
  needs: 'Needs you',
  changes: 'Commented',
  requested: 'Changes asked',
  approved: 'Approved',
  none: 'No findings',
  failed: 'Failed',
  own: 'Your own',
}
/** Where each finished list's rows are in `home.finished`. */
const LIST_ROWS = {
  changes: 'commented',
  requested: 'requested',
  approved: 'approved',
  none: 'noFindings',
  failed: 'failed',
}
/** A group's name on Home: its page's title, the same words the sidebar and the list use. */
const GROUP_WORDS = GROUP_TITLES
/** What a group holds when its name does not say it. */
const GROUP_HINT = {
  unrated:
    'Drafts whose findings carry no recorded severity, so PRowlet cannot say how serious they are.',
  disagreed: 'A review whose verdict contradicts its own findings, so the verdict was not trusted.',
  other:
    'Every other reason PRowlet needs your call: facts it could not read, an author or viewer it could not identify or trust, a head that moved, or a gate that stopped the review.',
}
/** The few words a folded group says in the column of its reasons. */
const GROUP_WHY = {
  blockers: 'A blocker in each',
  majors: 'A major finding in each',
  minors: 'Nothing above minor',
  unrated: 'No severity recorded',
  sensitive: 'Always need your own review',
  too_big: 'Not read in full',
  disagreed: 'The verdict was not trusted',
  forks: 'Read these yourself',
  other: 'Heads that moved, gates that stopped',
}

/** What the page remembers of Home between refreshes: the list on show, the groups opened (`null`: the first one) and the row menu open (its key, or null). */
export function newHomeUi() {
  return { list: 'today', open: null, menu: null }
}

/** The state after a row menu opens (`open` true) or closes; a menu that is not the open one closing changes nothing. */
export function setMenu(ui, key, open) {
  if (typeof key !== 'string' || !key.startsWith('menu-')) return ui
  if (open) return ui.menu === key ? ui : { ...ui, menu: key }
  return ui.menu === key ? { ...ui, menu: null } : ui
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
export function rowAge(ms) {
  const minutes = Math.floor(Math.max(0, ms) / 60000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} m`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h`
  return `${Math.floor(minutes / (24 * 60))} d`
}

/** Why today has no cost: no review has run yet, or Claude Code did not report a cost for the passes that did. */
function noCostLine(inbox) {
  return inbox.health.today.attempts === 0
    ? 'no cost recorded yet today'
    : 'cost not reported: Claude Code did not say what today’s passes cost'
}

/** The numbers above the table; one that cannot be computed honestly (a median with no review, a cost nobody reported) is left out. */
export function kpiStrip(inbox, now) {
  const k = inbox.home.kpis
  const cut = inbox.truncated ? '+' : ''
  const oldest = k.queue.oldestQueuedAt
  const today = k.today
  const places = inbox.health.places ?? 1
  const cells = [
    {
      label: 'Needs you',
      value: `${number(k.needsYou.total)}${cut}`,
      waits: k.needsYou.total > 0,
      note:
        k.needsYou.total === 0
          ? 'nothing waits on you'
          : `${plural(k.needsYou.drafts, 'draft', 'drafts')}, ${number(k.needsYou.yourCall)} your call`,
    },
    {
      label: 'In line',
      value: number(k.queue.queued),
      note:
        oldest !== null
          ? `longest waits ${compactDuration(now - Date.parse(oldest))}`
          : k.queue.backlog > 0
            ? `${number(k.queue.backlog)} in the backlog`
            : 'nothing waits',
      ...(k.queue.backlog > 0 ? { href: LIST_HREF.backlog, key: 'kpi-backlog' } : {}),
    },
    {
      label: 'Reviewed, last hour',
      value: number(k.reviewed.lastHour),
      note: `${number(k.reviewed.arrivedLastHour)} asked, ${places > 1 ? `up to ${places} at once` : 'one at a time'}`,
    },
    k.wait.medianMs === null
      ? null
      : {
          label: 'Usual wait',
          value: compactDuration(k.wait.medianMs),
          note: 'before a review starts',
          title: `Half of the ${plural(k.wait.reviews, 'review', 'reviews')} of the last 24 hours started sooner, half later.`,
        },
    {
      label: 'Started today',
      value: number(today.reviews),
      note: [
        today.dailyCap === null ? 'no daily limit' : `of ${number(today.dailyCap)} a day`,
        today.costUsd === null ? `, ${noCostLine(inbox)}` : null,
      ].join(''),
    },
    today.costUsd === null
      ? null
      : {
          label: 'Used today',
          value: `${dollars(today.costUsd)}${today.partial ? '+' : ''}`,
          note: 'at API prices, not a bill',
          title: today.partial
            ? 'At least this much: Claude did not report the cost of every step.'
            : null,
        },
  ]
  return strip(compact(cells))
}

const alertLink = (href, words, key) => h('a', { class: 'btn small', href, 'data-key': key }, words)

/**
 * The one banner, or null when nothing is off. In order: PRowlet not running, an administrator's switch-off, reviews
 * held after failing in a row, the usage limit, a pause, a rate limit, background checks held for GitHub requests, the
 * daily limit, quiet hours, then requests arriving much faster than reviews finish. Each says what and why, with at most
 * two actions that exist.
 */
export function homeAlert(inbox) {
  const health = inbox.health
  let title = null
  let text = ''
  let actions = []
  let iconName = 'warning'
  const resume = () => actionButton('resume', ALERT_BUTTON_KEY)
  const activity = () => alertLink('#/activity', 'Open Activity', 'alert-activity')
  const usage = () => alertLink('#/usage', 'Open Usage', 'alert-usage')
  const held = holdWords(health)
  if (!health.service.running) {
    text = `Nothing is being found or reviewed. ${START_SERVICE}`
    actions = [commandButton('status'), activity()]
  } else if (health.adminSwitchedOff) {
    text = 'An administrator switched it off, so each review fails until it is switched back on.'
    actions = [activity()]
  } else if (health.breaker !== null) {
    text = 'Reviews failed several times in a row, so PRowlet stopped starting new ones.'
    actions = [activity()]
  } else if (health.usageLimit !== null) {
    // paused, PRowlet does not ask Claude in between, and the end of the limit starts nothing by itself
    const keepsChecking =
      (health.quietHours ?? null) === null
        ? 'PRowlet keeps checking whether Claude answers again, for example after you switch accounts.'
        : 'When quiet hours end, PRowlet checks again whether Claude answers.'
    iconName = 'clock'
    text = health.paused === null ? keepsChecking : 'No review starts after that until you resume.'
    actions = [health.paused === null ? checkNowButton(ALERT_BUTTON_KEY) : resume(), usage()]
  } else if (health.paused !== null) {
    iconName = 'pause'
    text =
      health.paused.by === 'you'
        ? 'No review starts until you resume; requests are still found and queued.'
        : 'PRowlet paused reviewing because the usage limit kept coming back; requests are still found and queued.'
    actions = [resume(), health.paused.by === 'you' ? activity() : usage()]
  } else if (health.throttle !== null) {
    iconName = 'clock'
    text = 'Claude is limiting requests; reviews start again when the limit ends.'
    actions = [activity()]
  } else if (health.reserve !== null) {
    iconName = 'clock'
    text = 'PRowlet keeps some of its GitHub requests back; checks start again when they return.'
    actions = [activity()]
  } else if ((health.dailyCap ?? null) !== null) {
    iconName = 'clock'
    text = 'Requests are still found and queued; reviews start again after midnight.'
    actions = [usage(), activity()]
  } else if ((health.quietHours ?? null) !== null) {
    iconName = 'clock'
    text = 'Requests are still found and queued; reviews start again when the quiet hours end.'
    actions = [activity()]
  } else if (inbox.home.growing !== null) {
    const g = inbox.home.growing
    title = 'Requests arrive faster than reviews run.'
    text = `${plural(g.arrived, 'request', 'requests')} arrived and ${plural(g.reviewed, 'review', 'reviews')} ran in the last ${plural(g.hours, 'hour', 'hours')}; ${inbox.home.kpis.queue.queued} wait in the queue.`
    actions = [usage(), activity()]
  }
  title ??= held
  if (title === null) return null
  return banner({ iconName, title, text, buttons: compact(actions), extra: 'hm-banner' })
}

/** The row's own menu: Open in GitHub, Review again and (for an item that waits on you) Dismiss; null when the row has no pull request. */
export function rowMenu(repo, num, id, { dismiss, menu, backlog = null, own, linkOnly = false }) {
  const link = githubLink(repo, num, `gh-${id}`)
  if (link === null) return null
  return h(
    'details',
    { class: 'row-menu', open: menu === `menu-${id}` ? 'open' : null },
    h(
      'summary',
      { 'data-key': `menu-${id}`, class: 'row-more', title: 'Actions' },
      icon('more'),
      h('span', { class: 'sr' }, 'Actions'),
      h('span', { class: 'sr' }, ` for ${repo} number ${num}`),
    ),
    h(
      'div',
      { class: 'menu-pop' },
      link,
      linkOnly
        ? null
        : pullActions(
            repo,
            num,
            { review: `review-${id}`, dismiss: `dismiss-${id}` },
            { dismiss, backlog, own },
          ),
    ),
  )
}

/** A row's title; its repository and number when the pull request has none. */
export const titleOf = (row) => (row.title === '' ? pullLabel(row.repo, row.number) : row.title)

/** The owner every repository on Home shares, or null when they differ (or there are none): the meta lines then leave the owner out. */
export function sharedOwner(groups) {
  const owners = new Set()
  for (const g of groups) {
    for (const r of g.repos) owners.add(r.repo.split('/')[0])
    for (const r of g.rows) if (r.repo !== null) owners.add(r.repo.split('/')[0])
  }
  return owners.size === 1 ? [...owners][0] : null
}

/** A chart hour as the service labels it ("14:00", on the owner's clock) in the window's form of a time: "2:00 PM". */
export function hourWords(label) {
  const [hour, minute] = label.split(':').map(Number)
  return clockTime(Date.UTC(2000, 0, 1, hour, minute), { zone: 'UTC' })
}

/** The words a screen reader gets for one hour of the chart. */
export function chartWords(bucket) {
  const words = `Asked ${bucket.arrived}, reviewed ${bucket.reviewed} at ${hourWords(bucket.label)}`
  return bucket.partial ? `${words}, hour still in progress` : words
}

const known = (ms) => (Number.isFinite(ms) ? compactDuration(ms) : null)

/** The figures of a row as words; null for one that is not known. */
function figuresOf({ waitedMs, tookMs, costUsd, costPartial }) {
  return {
    waited: known(waitedMs),
    took: known(tookMs),
    cost: Number.isFinite(costUsd) ? `${dollars(costUsd)}${costPartial ? '+' : ''}` : null,
    partial: costPartial === true,
  }
}

/** The words of an own row: green says nothing was found; a row with findings, or one that does not say, is neutral. */
export function ownTag(item) {
  const found = item.why === null ? null : item.why.toLowerCase()
  const words = found === null ? 'Not posted' : `Not posted · ${found}`
  return found === 'no findings'
    ? kindTag(item.kind, null, null, words)
    : h('span', { class: 'tag t-neu' }, words)
}

/** The repository, number and author under a title. The reference is the row's link to the pull request. */
const subLine = (repo, num, author, key) => [
  pullName(repo, num, key),
  author ? h('span', { class: 'hm-who' }, `, ${author}`) : null,
]

const titleCell = (row, key, author) => {
  const href = pullHref(row.repo, row.number)
  const words = titleOf(row)
  return twoLines(
    href === null
      ? h('span', { title: words }, words)
      : // the title opens the pull request too; the reference under it is the link a keyboard reaches
        h(
          'a',
          {
            class: 'hm-title-link',
            href,
            tabindex: '-1',
            title: words,
            'data-key': `title-${key}`,
          },
          words,
        ),
    subLine(row.repo, row.number, author, key),
  )
}

const cell = (name, ...children) => h('td', { class: `hm-c-${name}`, role: 'cell' }, ...children)

/** One row of the table; `view` holds what each column shows, a figure that is not known leaving its cell empty. */
function tableRow(view) {
  const { figures, age } = view
  return h(
    'tr',
    { class: `hm-row ${view.tone ?? ''}`.trim(), role: 'row' },
    cell('res', view.label),
    cell('pr', view.name),
    cell('why', view.why),
    cell('wait', shortFigure(figures.waited)),
    cell('took', shortFigure(figures.took)),
    cell(
      'cost',
      figures.cost === null
        ? null
        : h('span', { title: figures.partial ? 'Some figures missing' : null }, figures.cost),
    ),
    cell('age', age),
    cell('menu', view.menu),
    view.note ? h('td', { class: 'hm-c-note', role: 'cell' }, view.note) : null,
  )
}

const ageCell = (iso, now) =>
  h('time', { datetime: iso, title: absoluteTime(iso) }, rowAge(now - Date.parse(iso)))

/** Why a row is there, cut to its column; `full` is what the pointer shows. */
const reason = (words, tone = '', full = words) =>
  words === null || words === undefined || words === ''
    ? null
    : h('span', { class: `hm-reason cut ${tone}`.trim(), title: full ?? words }, shortWhy(words))

/** The findings as bars and words, else why. */
const findingsOr = (counts, why, tone) =>
  findingWords(counts) === null ? reason(why, tone) : findingsMark(counts)

const WAITING_KINDS = {
  draft_ready: ['draft', 'Draft ready'],
  needs_you: ['draft', 'Your call'],
  reminder: ['draft', 'Reminder'],
}

/** A row of something that waits on the owner. */
function needsView(item, author, now, menu) {
  const [kind, words] = WAITING_KINDS[item.kind] ?? ['draft', 'Needs you']
  return {
    tone: 'waits',
    label: chip(kind, words),
    name: titleCell(item, `ref-${item.id}`, author),
    why: findingsOr(item.counts, item.headline ?? item.why, 'waits'),
    figures: figuresOf(item),
    age: ageCell(item.at, now),
    menu: rowMenu(item.repo, item.number, item.id, { dismiss: true, menu }),
  }
}

const SEVERITY_RANK = ['blocker', 'major', 'minor', 'question', 'nit']
const worstOf = (counts) => {
  const at = SEVERITY_RANK.findIndex((s) => (counts?.[s] ?? 0) > 0)
  return at === -1 ? SEVERITY_RANK.length : at
}
/** Drafts before your call, the most serious first, and among equals the one that has waited longest. */
const byUrgency = (a, b) =>
  Number(a.kind !== 'draft_ready') - Number(b.kind !== 'draft_ready') ||
  worstOf(a.counts) - worstOf(b.counts) ||
  Date.parse(a.at) - Date.parse(b.at)

const RESULT_CHIPS = {
  posted: ['commented', 'Commented'],
  requested: ['changes', 'Changes asked'],
  approved: ['approved', 'Approved'],
  no_findings: ['commented', 'No findings'],
  failed: ['failed', 'Failed'],
}

/** A row of a review that ended. */
function finishedView(item, now, menu) {
  const kind = shownKind(item.kind, item.why)
  const [tone, words] = RESULT_CHIPS[kind] ?? ['queued', 'Update']
  const again = againTag(item.review)
  const why =
    kind === 'failed'
      ? reason(item.why ?? 'did not finish', 'bad')
      : findingWords(item.counts) === null && (kind === 'approved' || kind === 'no_findings')
        ? reason('No findings', 'good')
        : findingsOr(item.counts, item.why, '')
  return {
    label: chip(tone, words),
    name: titleCell(item, `ref-${item.id}`, null),
    why,
    figures: figuresOf(item),
    age: ageCell(item.at, now),
    menu: rowMenu(item.repo, item.number, item.id, { dismiss: false, menu }),
    note: again,
  }
}

/** A row of the owner's own pull request that was reviewed and not posted. */
function ownView(item, now, menu) {
  return {
    label: chip('queued', 'Your own'),
    name: titleCell(item, `ref-${item.id}`, null),
    why: ownTag(item),
    figures: figuresOf(item),
    age: ageCell(item.at, now),
    menu: rowMenu(item.repo, item.number, item.id, {
      dismiss: false,
      menu,
      own: item.own,
    }),
    note: againTag(item.review),
  }
}

/** A figure of a job still going is exact as of the reply; the page adds the time since it was read. */
const goingOn = (job, field, read) =>
  Number.isFinite(job[field]) ? { ...job, [field]: job[field] + read } : job

/** A job being reviewed; a stopped or lost service's job is neither timed nor said to be under way. */
function reviewingView(job, index, now, state) {
  const since = `since ${clockTime(Date.parse(job.at))}`
  const timed = !state.cut && !state.lost
  const figures = figuresOf(goingOn(job, 'tookMs', state.read))
  if (!timed) figures.took = null
  else figures.took ??= compactDuration(now - Date.parse(job.at))
  return {
    tone: 'running',
    label: chip(
      state.cut || state.lost ? 'queued' : 'reviewing',
      state.cut ? 'Interrupted' : state.lost ? 'When last read' : 'Reviewing',
    ),
    name: titleCell(job, `run-${index}`, null),
    why: reason(state.cut || state.lost ? null : since),
    figures,
    age: state.cut || state.lost ? null : 'now',
    menu: null,
  }
}

const jobWords = (job) =>
  [job.own === true ? OWN_WAITS_WORDS : null, waitsWords(job)].filter((w) => w !== null)

/** A job in line. */
function lineView(job, index, now, state) {
  const figures = figuresOf(state.lost ? job : goingOn(job, 'waitedMs', state.read))
  if (!state.lost) figures.waited ??= compactDuration(now - Date.parse(job.at))
  const words = jobWords(job)
  return {
    label: chip('queued', `In line, ${index + 1}`),
    name: titleCell(job, `line-${index}`, null),
    why: reason(words.length > 0 ? words.join(', ') : 'not started'),
    figures,
    age: null,
    menu: null,
  }
}

/** A heading across the table, over the rows of one kind. */
const sectionRow = (title, words, link = null) =>
  h(
    'tr',
    { class: 'hm-sec', role: 'row' },
    h(
      'th',
      { scope: 'colgroup', role: 'columnheader', class: 'hm-sec-h' },
      h('strong', {}, title),
      words ? h('span', { class: 'hm-sec-w' }, words) : null,
      link,
    ),
  )

/** A line of words across the table. */
const wordsRow = (words, extra = '') =>
  h('tr', { class: `hm-words ${extra}`.trim(), role: 'row' }, h('td', { role: 'cell' }, words))

/** The rows Home leaves out of a group, as a link to the group's own page, which lists them. */
const moreInGroup = (group, name) =>
  h(
    'a',
    { href: `#/needs-you/${group.key}`, 'data-key': `more-${group.key}` },
    `${group.more} more in this group`,
    h('span', { class: 'sr' }, `, ${name}`),
  )

/** A group folded into one row, and under it, when open, its oldest rows. */
function groupBlock(group, now, isOpen, owner, menu, itemOf) {
  const name = GROUP_WORDS[group.key]
  const first = group.rows[0]
  const firstHref = first === undefined ? null : pullHref(first.repo, first.number)
  const named = (repo) =>
    owner !== null && repo.startsWith(`${owner}/`) ? repo.slice(owner.length + 1) : repo
  const repos = group.repos.map((r) => `${named(r.repo)} ${r.count}`).join(', ')
  const header = h(
    'tbody',
    { role: 'rowgroup' },
    h(
      'tr',
      { class: isOpen ? 'hm-row hm-grp waits open' : 'hm-row hm-grp waits', role: 'row' },
      cell('res', chip('draft', `${number(group.count)} waiting`)),
      cell(
        'pr',
        h(
          'button',
          {
            type: 'button',
            class: 'hm-toggle',
            'data-group': group.key,
            'data-key': `group-${group.key}`,
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-controls': `grp-${group.key}`,
          },
          h(
            'span',
            { class: 'row-title cut' },
            icon('chevron', 12),
            h('span', { class: 'hm-grp-name' }, name),
          ),
          h('span', { class: 'row-sub cut hm-grp-repos' }, repos === '' ? 'About PRowlet' : repos),
        ),
      ),
      cell(
        'why',
        h(
          'span',
          { class: 'hm-reason cut', title: GROUP_HINT[group.key] ?? GROUP_WHY[group.key] },
          GROUP_WHY[group.key],
        ),
      ),
      cell('wait'),
      cell('took'),
      cell('cost'),
      cell(
        'age',
        h(
          'span',
          { title: `oldest ${absoluteTime(group.oldestAt)}` },
          rowAge(now - Date.parse(group.oldestAt)),
        ),
      ),
      cell(
        'menu',
        firstHref === null
          ? null
          : h(
              'a',
              {
                class: 'hm-first',
                href: firstHref,
                'data-key': `first-${group.key}`,
                title: 'Open first',
              },
              icon('pull', 14),
              h('span', { class: 'sr' }, `Open first in ${name}`),
            ),
      ),
    ),
  )
  if (!isOpen) return [header]
  return [
    header,
    h(
      'tbody',
      { id: `grp-${group.key}`, class: 'hm-grp-body', role: 'rowgroup', 'aria-label': name },
      GROUP_HINT[group.key] === undefined ? null : wordsRow(GROUP_HINT[group.key], 'hm-hint'),
      group.rows.map((r) =>
        tableRow(
          needsView(
            { kind: 'needs_you', counts: null, why: null, ...r, ...itemOf.get(r.id) },
            r.author,
            now,
            menu,
          ),
        ),
      ),
      group.more > 0 ? wordsRow(moreInGroup(group, name), 'grp-more') : null,
    ),
  ]
}

const openGroups = (inbox, ui) =>
  ui.open ?? (inbox.home.groups.length === 0 ? [] : [inbox.home.groups[0].key])

/** What needs the owner, folded by reason. */
function foldedNeeds(inbox, now, ui) {
  const open = openGroups(inbox, ui)
  const owner = sharedOwner(inbox.home.groups)
  const itemOf = new Map((inbox.needsYou ?? []).map((i) => [i.id, i]))
  return inbox.home.groups.flatMap((g) =>
    groupBlock(g, now, open.includes(g.key), owner, ui.menu, itemOf),
  )
}

/** The rows of everything that waits, one each: who wrote it, its figures and its group are on the group's row. */
function flatNeeds(inbox, now, menu) {
  const rows = new Map(
    inbox.home.groups.flatMap((g) =>
      g.rows.map((r) => [r.id, { ...r, group: g.key, part: g.part }]),
    ),
  )
  return [...inbox.needsYou].sort(byUrgency).map((item) => {
    const row = rows.get(item.id)
    const view = needsView({ ...row, ...item }, row?.author ?? null, now, menu)
    // the group's name is the reason in few words, except "Other"
    const short = row?.part === 'call' && row.group !== 'other' ? GROUP_WORDS[row.group] : null
    if (findingWords(item.counts) === null && short) view.why = reason(short, 'waits', item.why)
    return tableRow(view)
  })
}

const body = (rows, extra = {}) => h('tbody', { role: 'rowgroup', ...extra }, rows)

/** What the service says is under review and in line, and whether it can still be said. */
function running(inbox, now) {
  const jobs = inbox.home.reviewing
  return {
    jobs,
    // how long ago the reply was made
    read: Math.max(0, now - Date.parse(inbox.generatedAt)) || 0,
    // a stopped service reviews nothing: the job it was on is cut off
    cut: !inbox.health.service.running && jobs.length > 0,
    // with the service out of reach, what was running may have ended since
    lost: isConnectionLost(),
  }
}

/** The finished rows of every kind, newest first. */
const finishedRows = (inbox) =>
  Object.values(LIST_ROWS)
    .flatMap((key) => inbox.home.finished[key] ?? [])
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))

/** Today: what needs the owner first, then what is being reviewed, what is in line, and what ended. */
function todayBodies(inbox, now, ui) {
  const home = inbox.home
  const state = running(inbox, now)
  const total = home.kpis.needsYou.total
  const folded = total > FOLD_ABOVE
  const finished = finishedRows(inbox)
  const lineRows = home.next.map((j, i) => tableRow(lineView(j, i, now, state)))
  const bodies = []
  if (folded) {
    bodies.push(
      body([
        sectionRow(
          'Needs you',
          'grouped by reason',
          h(
            'a',
            { class: 'hm-sec-all', href: LIST_HREF.needs, 'data-key': 'all-needs' },
            `All ${listCount(inbox, 'needs')}`,
            icon('chevron', 12),
          ),
        ),
      ]),
      ...foldedNeeds(inbox, now, ui),
    )
  } else if ((inbox.needsYou ?? []).length > 0) {
    bodies.push(body(flatNeeds(inbox, now, ui.menu)))
  }
  if (state.jobs.length > 0)
    bodies.push(
      body([
        folded
          ? sectionRow(runningWords('Under review', !state.cut), placesTaken(inbox, state))
          : null,
        state.jobs.map((j, i) => tableRow(reviewingView(j, i, now, state))),
      ]),
    )
  if (lineRows.length > 0)
    bodies.push(
      body([
        lineRows,
        home.nextMore > 0
          ? wordsRow(`and ${number(home.nextMore)} more in line`, 'hm-more-line')
          : null,
      ]),
    )
  if (finished.length > 0)
    bodies.push(body(finished.map((i) => tableRow(finishedView(i, now, ui.menu)))))
  return bodies
}

function listCount(inbox, name) {
  if (name === 'own') return `${inbox.own?.length ?? 0}${inbox.ownTruncated === true ? '+' : ''}`
  const c = inbox.home.outcomes24h
  const n = {
    needs: inbox.home.kpis.needsYou.total,
    changes: c.commented,
    requested: c.requested,
    approved: c.approved,
    none: c.noFindings,
    failed: c.failed,
  }[name]
  return name === 'needs' && inbox.truncated ? `${n}+` : String(n)
}

const note = (words) => h('p', { class: 'hm-note' }, words)

/** The rows of the list on show, and the quiet words under the table. */
function listContent(inbox, now, ui, list) {
  const truncated = [
    inbox.truncated
      ? note('Only the newest 1,000 that wait on you are read, so older ones are not here.')
      : null,
    replacedLine(inbox.counts.replaced),
  ]
  if (list === 'today') return { bodies: todayBodies(inbox, now, ui), notes: truncated }
  if (list === 'needs')
    return {
      bodies: foldedNeeds(inbox, now, ui),
      notes: truncated,
      empty: 'Nothing needs you right now.',
    }
  if (list === 'own')
    return {
      bodies: [body((inbox.own ?? []).map((i) => tableRow(ownView(i, now, ui.menu))))],
      notes: [
        inbox.ownTruncated === true
          ? note(`These are the newest ${number(inbox.own.length)}.`)
          : null,
      ],
    }
  const rows = inbox.home.finished[LIST_ROWS[list]]
  const total = Number(listCount(inbox, list))
  return {
    bodies:
      rows.length === 0 ? [] : [body(rows.map((i) => tableRow(finishedView(i, now, ui.menu))))],
    empty: 'Nothing here in the last 24 hours.',
    notes: [
      total > rows.length
        ? h(
            'p',
            { class: 'hm-note' },
            `These are the newest ${number(rows.length)}. `,
            h('a', { href: LIST_HREF[list], 'data-key': 'see-all' }, `See all ${number(total)}`),
          )
        : null,
    ],
  }
}

/** The figure columns that have something in at least one row of the bodies drawn. */
function filledColumns(bodies) {
  const filled = new Set()
  const visit = (node) => {
    if (node === null || typeof node === 'string') return
    const match = /^hm-c-(wait|took|cost)$/.exec(node.attrs['class'] ?? '')
    if (match && node.children.length > 0) filled.add(match[1])
    node.children.forEach(visit)
  }
  bodies.forEach(visit)
  return filled
}

function tableOf(list, bodies) {
  const filled = filledColumns(bodies)
  const head = (name, words) =>
    h('th', { scope: 'col', role: 'columnheader', class: `hm-c-${name}` }, words)
  const classes = [...filled].map((name) => `has-${name}`)
  return h(
    'table',
    {
      class: ['hm-table', ...classes].join(' '),
      role: 'table',
      'aria-label': `${LIST_WORDS[list]}: pull requests`,
    },
    h(
      'thead',
      { role: 'rowgroup' },
      h(
        'tr',
        { role: 'row' },
        head('res', 'Result'),
        head('pr', 'Pull request'),
        head('why', 'Findings, or the reason'),
        head('wait', 'Waited'),
        head('took', 'Took'),
        head('cost', 'Cost'),
        head('age', list === 'needs' ? 'Waiting' : 'Ended'),
        head('menu', h('span', { class: 'sr' }, 'Actions')),
      ),
    ),
    bodies,
  )
}

/** The lists that always have a tab. Any other has one only while it holds something or is on show. */
const STEADY_LISTS = new Set(['today', 'needs', 'changes', 'approved'])
const shownLists = (inbox, ui) =>
  HOME_LISTS.filter(
    (name) =>
      STEADY_LISTS.has(name) ||
      (name === ui.list && name !== 'own') ||
      Number.parseInt(listCount(inbox, name), 10) > 0,
  )

const TAB_TITLES = {
  today: () => 'What needs you, what is being reviewed and what ended in the last 24 hours',
  own: () => 'Your own pull requests PRowlet reviewed and did not post',
  needs: () => 'What waits on you now',
}
const tabTitle = (name, count) =>
  TAB_TITLES[name]?.(count) ??
  `${count} of the last 24 hours. A pull request reviewed twice counts twice.`

/** The one table of Home, with the tabs that choose which rows it holds. */
function tableCard(inbox, now, ui) {
  const shown = shownLists(inbox, ui)
  const list = shown.includes(ui.list) ? ui.list : 'today'
  const tabs = shown.map((name) => {
    const count = name === 'today' ? null : listCount(inbox, name)
    return {
      key: `list-${name}`,
      label: LIST_WORDS[name],
      count,
      pressed: name === list,
      attrs: { 'data-list': name, title: tabTitle(name, count) },
    }
  })
  const { bodies, notes, empty } = listContent(inbox, now, ui, list)
  const rows = bodies.some((b) => b.children.length > 0)
  return h(
    'section',
    { class: 'card hm-card', 'aria-labelledby': 'lists-h' },
    h('h2', { id: 'lists-h', class: 'sr' }, 'Lists'),
    h(
      'div',
      { class: 'hm-tabs' },
      tabTrack(
        'Lists. Needs you counts what waits on you now; the others count reviews that finished in the last 24 hours',
        tabs,
      ),
      list === 'today' || list === 'own'
        ? null
        : h(
            'a',
            { class: 'hm-view-all', href: LIST_HREF[list], 'data-key': 'view-all' },
            h('span', { class: 'hm-view-word' }, 'View '),
            `all ${listCount(inbox, list)}`,
            h('span', { class: 'sr' }, ` in ${LIST_WORDS[list]}`),
            icon('chevron', 12),
          ),
    ),
    h(
      'div',
      { class: 'hm-scroll', 'data-scroll': `home-${list}` },
      rows ? tableOf(list, bodies) : emptyList(empty ?? 'Nothing needs you right now.'),
      compact(notes),
    ),
  )
}

/** The share of an hour a review has run, for the ring. */
export const reviewShare = (job, now) =>
  Math.min(1, Math.max(0, (now - Date.parse(job.at)) / 3_600_000))

/** The line under the owl: what is next, why it waits, and how many more. */
function nextInLine(inbox, now, state) {
  const home = inbox.home
  if (home.next.length === 0) return null
  const held = holdWords(inbox.health)
  return h(
    'div',
    { class: 'hm-next' },
    held === null ? null : h('p', { class: 'hm-next-h' }, `Next in line. ${held}`),
    h(
      'ul',
      { 'aria-label': 'Next in line' },
      home.next.map((j, i) =>
        h(
          'li',
          {},
          h('span', { class: 'hm-next-w', 'aria-hidden': 'true' }, 'Next'),
          h(
            'a',
            {
              class: 'cut',
              href: pullHref(j.repo, j.number),
              'data-key': `next-${i}`,
              title: `${pullLabel(j.repo, j.number)} ${j.title}`,
            },
            j.title === '' ? pullLabel(j.repo, j.number) : j.title,
          ),
          jobWords(j).map((words) => h('span', { class: 'hm-next-why' }, words)),
          state.lost
            ? null
            : h(
                'span',
                { class: 'hm-next-t', title: `found ${absoluteTime(j.at)}` },
                h('span', { class: 'sr' }, 'found '),
                compactDuration(now - Date.parse(j.at)),
                h('span', { class: 'sr' }, ' ago'),
              ),
        ),
      ),
    ),
    home.nextMore > 0
      ? h('p', { class: 'hm-next-more' }, `and ${number(home.nextMore)} more queued`)
      : null,
  )
}

/**
 * How many places are taken. Null when there is only one, when the number was lowered while more run, and for
 * reviews that were cut off, which hold none.
 */
function placesTaken(inbox, state) {
  const places = inbox.health.places ?? 1
  const taken = state.jobs.length
  return places > 1 && taken <= places && !state.cut ? `${taken} of ${places} places` : null
}

/** What is said when a review cannot be followed further than this. */
function reviewNote(inbox, state) {
  if (state.jobs.length === 0) return null
  const several = state.jobs.length > 1
  const words = state.cut
    ? several
      ? `PRowlet stopped during these reviews. ${START_SERVICE} They run again.`
      : `PRowlet stopped during this review. ${START_SERVICE} The review runs again.`
    : several
      ? 'PRowlet records each pass when its review ends, so the passes in progress are not shown.'
      : 'PRowlet records each pass when its review ends, so the pass in progress is not shown.'
  return h('p', { class: 'hm-pass-note' }, words)
}

/**
 * The one large figure beside the owl: minutes of the review, the wait for Claude, or how many are in line. None
 * beside a review that was cut off or last read a while ago: a count of others would read as its own.
 */
function owlFigure(inbox, now, state) {
  const limit = inbox.health.usageLimit
  if (state.jobs.length > 0)
    return state.cut || state.lost
      ? null
      : [compactDuration(now - Date.parse(state.jobs[0].at)), 'so far']
  if (limit !== null && Date.parse(limit.until) > now)
    return [compactDuration(Date.parse(limit.until) - now), 'to go']
  return [number(inbox.home.kpis.queue.queued), 'in line']
}

function oneReview(inbox, now, state, owlIs) {
  const figure = owlFigure(inbox, now, state)
  const job = state.jobs[0]
  const value = job !== undefined && !state.cut && !state.lost ? reviewShare(job, now) : null
  const word =
    job !== undefined
      ? runningWords('Reviewing now', !state.cut)
      : (OWL_STATES[owlIs]?.[0] ?? 'Checking')
  const empty = state.lost
    ? 'Nothing was being reviewed when last read.'
    : (holdWords(inbox.health) ?? 'Nothing is being reviewed right now.')
  return [
    h(
      'div',
      { class: 'hm-owl-top' },
      owl(owlIs, { size: 'side', value }),
      h(
        'div',
        { class: 'hm-owl-say' },
        h('h2', { id: 'now-h' }, word),
        figure === null ? null : h('p', { class: 'hm-big' }, figure[0]),
        figure === null ? null : h('p', { class: 'hm-after' }, figure[1]),
      ),
    ),
    job === undefined
      ? h('p', { class: 'hm-quiet' }, empty)
      : h(
          'div',
          { class: 'hm-job' },
          h(
            'a',
            {
              class: 'hm-job-t cut',
              href: pullHref(job.repo, job.number),
              'data-key': 'now-0',
              title: job.title,
            },
            job.title || pullLabel(job.repo, job.number),
          ),
          h(
            'p',
            { class: 'hm-job-s' },
            pullTag(job.repo, job.number),
            state.cut || state.lost
              ? null
              : h('span', { class: 'hm-since' }, `, since ${clockTime(Date.parse(job.at))}`),
          ),
        ),
  ]
}

function severalReviews(inbox, now, state, owlIs) {
  const taken = placesTaken(inbox, state)
  return [
    h(
      'div',
      { class: 'hm-head' },
      h('h2', { id: 'now-h' }, runningWords('Reviewing now', !state.cut)),
      taken === null ? null : h('span', { class: 'card-aside' }, taken),
    ),
    h(
      'ul',
      { class: 'hm-several' },
      state.jobs.map((j, i) =>
        h(
          'li',
          {},
          owl(owlIs, {
            size: 'small',
            value: state.cut || state.lost ? null : reviewShare(j, now),
          }),
          h(
            'span',
            {},
            h(
              'a',
              {
                class: 'hm-job-t cut',
                href: pullHref(j.repo, j.number),
                'data-key': `now-${i}`,
                title: j.title,
              },
              j.title || pullLabel(j.repo, j.number),
            ),
            h(
              'span',
              { class: 'hm-job-s' },
              pullTag(j.repo, j.number),
              state.cut || state.lost
                ? null
                : h('span', { class: 'hm-since' }, `, ${compactDuration(now - Date.parse(j.at))}`),
            ),
          ),
        ),
      ),
    ),
  ]
}

/** The owl with what it is doing and what is next. */
function owlCard(inbox, now) {
  const state = running(inbox, now)
  const owlIs = state.lost ? 'unknown' : owlState(inbox)
  return h(
    'section',
    { class: `card hm-owl s-${owlIs}`, 'aria-labelledby': 'now-h' },
    state.jobs.length > 1
      ? severalReviews(inbox, now, state, owlIs)
      : oneReview(inbox, now, state, owlIs),
    nextInLine(inbox, now, state),
    reviewNote(inbox, state),
  )
}

const CHART = { width: 258, height: 134, left: 22, top: 6, bottom: 18 }

/** The smallest round number at or above the largest count, so the scale's middle is a whole number too. */
export function chartTop(max) {
  for (let step = 1; ; step *= 10)
    for (const nice of [2, 4, 6, 10]) if (nice * step >= max) return nice * step
}

/** A smooth line through the points that never goes above or below the two it joins. */
function smoothLine(points) {
  return points
    .map(([x, y], i) => {
      if (i === 0) return `M ${x} ${y}`
      const [px, py] = points[i - 1]
      const mid = (px + x) / 2
      return `C ${mid} ${py} ${mid} ${y} ${x} ${y}`
    })
    .join(' ')
}

function chartDrawing(chart, top) {
  const { width, height, left, bottom } = CHART
  const floor = height - bottom
  // the last hour's label is centred under it, so it needs room on the right
  const slot = (width - left - 7) / chart.length
  const x = (i) => Math.round((left + slot * (i + 0.5)) * 10) / 10
  const y = (n) => Math.round((floor - (n / top) * (floor - CHART.top)) * 10) / 10
  const barWidth = Math.min(14, Math.round(slot * 0.55))
  const last = chart.length - 1
  return h(
    'svg',
    {
      class: 'hm-chart',
      viewBox: `0 0 ${width} ${height}`,
      'aria-hidden': 'true',
      focusable: 'false',
    },
    [0, top / 2, top].map((n) => [
      h('line', { class: 'hm-grid', x1: left, x2: width, y1: y(n), y2: y(n) }),
      h('text', { class: 'hm-axis', x: 0, y: y(n) + 3 }, String(n)),
    ]),
    chart.map((b, i) =>
      b.arrived === 0
        ? null
        : h('rect', {
            class: i === last ? 'hm-bar current' : 'hm-bar',
            x: x(i) - barWidth / 2,
            // a count above zero is always seen, however small beside the largest
            y: Math.min(y(b.arrived), floor - 2),
            width: barWidth,
            height: Math.round((floor - Math.min(y(b.arrived), floor - 2)) * 10) / 10,
            rx: 3,
          }),
    ),
    h('path', { class: 'hm-line', d: smoothLine(chart.map((b, i) => [x(i), y(b.reviewed)])) }),
    h('circle', { class: 'hm-dot', cx: x(last), cy: y(chart[last].reviewed), r: 3 }),
    chart.map((b, i) =>
      (last - i) % 2 === 0
        ? h(
            'text',
            { class: 'hm-axis', x: x(i), y: height - 4, 'text-anchor': 'middle' },
            hourWords(b.label).replace(':00', ''),
          )
        : null,
    ),
  )
}

/** Requests found against reviews finished, hour by hour; the last hour is the one still in progress. */
export function chartCard(inbox) {
  const chart = inbox.home.chart
  const max = Math.max(0, ...chart.flatMap((b) => [b.arrived, b.reviewed]))
  const last = chart[chart.length - 1]
  return h(
    'section',
    { class: 'card hm-chart-card', 'aria-labelledby': 'chart-h' },
    h(
      'div',
      { class: 'hm-head' },
      h(
        'h2',
        { id: 'chart-h' },
        max === 0 ? 'Asked and reviewed' : `Since ${hourWords(last.label).replace(':00', '')}`,
      ),
      max === 0
        ? null
        : h(
            'p',
            { class: 'hm-legend' },
            h('span', { class: 'hm-key arr' }, `${number(last.arrived)} asked`),
            h('span', { class: 'hm-key rev' }, `${number(last.reviewed)} reviewed`),
          ),
    ),
    max === 0
      ? h(
          'p',
          { class: 'hm-quiet' },
          `Nobody asked and no review finished in the last ${chart.length} hours.`,
        )
      : [
          chartDrawing(chart, chartTop(max)),
          h(
            'ul',
            {
              class: 'sr',
              'aria-label': `Asked and reviewed in each of the last ${chart.length} hours`,
            },
            chart.map((b) => h('li', {}, chartWords(b))),
          ),
        ],
  )
}

const DONE_ROWS = [
  ['commented', 'Commented', 'light'],
  ['left', 'Left to you', 'amber'],
  ['approved', 'Approved', 'green'],
  ['requested', 'Changes asked', 'violet'],
  ['noFindings', 'No findings', 'grey'],
  ['failed', 'Failed', 'pink'],
]

/** The ring of how today ended: one arc for each way, as long as its share. Lengths are SVG attributes, which the page's policy allows. */
function donut(rows, total) {
  const parts = rows.filter(([, , n]) => n > 0)
  const gap = parts.length > 1 ? 2.6 : 0
  let at = 0
  return h(
    'svg',
    { class: 'hm-donut', viewBox: '0 0 84 84', 'aria-hidden': 'true', focusable: 'false' },
    parts.map(([, tone, n]) => {
      const length = (n / total) * 100
      const arc = h('circle', {
        class: `hm-arc ${tone}`,
        cx: 42,
        cy: 42,
        r: 36,
        pathLength: 100,
        'stroke-dasharray': `${Math.max(0.01, length - gap).toFixed(2)} 100`,
        'stroke-dashoffset': (-at).toFixed(2),
        transform: 'rotate(-90 42 42)',
      })
      at += length
      return arc
    }),
    h('text', { class: 'hm-total', x: 42, y: 48, 'text-anchor': 'middle' }, number(total)),
  )
}

/**
 * Every review that ended since the owner's day began, by how it ended, so the rows add up to the total. It counts
 * reviews (`home.endedToday`), not notices. Apart from it, what waits on the owner now.
 */
function endedCard(inbox) {
  const done = inbox.home.endedToday
  const left = done.draftsLeft + done.yourCall
  const waiting = inbox.home.kpis.needsYou
  const rows = DONE_ROWS.map(([key, words, tone]) => [
    words,
    tone,
    key === 'left' ? left : done[key],
  ])
  const total = rows.reduce((sum, [, , n]) => sum + n, 0)
  // a review that failed was not finished without its owner: nobody finished it
  const without = total - left - done.failed
  return h(
    'section',
    {
      class: 'card hm-ended',
      'aria-labelledby': 'done-h',
      title:
        'The reviews that ended since your day began, each counted once. Left to you: a draft to post, or a call for you to make.',
    },
    h(
      'div',
      { class: 'hm-head' },
      h('h2', { id: 'done-h' }, 'Finished today'),
      total === 0 ? null : h('span', { class: 'card-aside' }, `${number(without)} without you`),
    ),
    total === 0
      ? h('p', { class: 'hm-quiet' }, 'No review has finished today.')
      : h(
          'div',
          { class: 'hm-done' },
          donut(rows, total),
          h(
            'ul',
            { class: 'hm-done-rows' },
            rows
              .filter(([, , n]) => n > 0)
              .map(([words, tone, n]) =>
                h(
                  'li',
                  {},
                  h('span', { class: `hm-square ${tone}`, 'aria-hidden': 'true' }),
                  h('span', { class: 'hm-done-l' }, words),
                  h('span', { class: 'hm-done-n' }, number(n)),
                ),
              ),
          ),
        ),
    waiting.total === 0
      ? null
      : h(
          'p',
          { class: 'hm-waiting' },
          `Waiting on you now: ${plural(waiting.drafts, 'draft', 'drafts')}, ${number(waiting.yourCall)} your call.`,
        ),
  )
}

const WORDS_TO_TEN = [
  'No',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
]
const spelled = (n) => WORDS_TO_TEN[n] ?? number(n)

/** One true sentence about now, for the title bar. */
export function homeSays(inbox) {
  const held = holdWords(inbox.health)
  if (held !== null && inbox.health.paused === null) return held
  const k = inbox.home.kpis
  const lost = isConnectionLost()
  const total = k.needsYou.total
  const what = (inbox.needsYou ?? []).some((i) => i.repo === null)
    ? ['item', 'items']
    : ['pull request', 'pull requests']
  const need =
    total === 0
      ? `Nothing ${lost ? 'needed' : 'needs'} you`
      : `${spelled(total)}${inbox.truncated ? '+' : ''} ${total === 1 ? what[0] : what[1]} ${lost ? 'needed' : total === 1 ? 'needs' : 'need'} you`
  const reviews = inbox.home.reviewing.length
  const queued = k.queue.queued
  const runs =
    reviews === 0
      ? null
      : `${spelled(reviews)} ${reviews === 1 ? `review ${lost ? 'was' : 'is'}` : `reviews ${lost ? 'were' : 'are'}`} running`
  const line =
    queued === 0
      ? `nothing ${lost ? 'was' : 'is'} in line`
      : `${spelled(queued).toLowerCase()} ${queued === 1 ? (lost ? 'was' : 'is') : lost ? 'were' : 'are'} in line`
  const work =
    held !== null
      ? held
      : `${runs === null ? line.replace(/^./, (c) => c.toUpperCase()) : `${runs} and ${line}`}.`
  return `${lost ? 'When last read: ' : ''}${need}. ${work}`
}

/** The Home screen from `/api/inbox`; `ui` is what the page remembers (the list on show, the groups opened). */
export function homeView(inbox, now, ui = newHomeUi()) {
  return [
    pageHead('Home', homeSays(inbox), { extra: 'hm-head-title' }),
    h(
      'div',
      { class: 'home' },
      kpiStrip(inbox, now),
      homeAlert(inbox),
      columns(
        tableCard(inbox, now, ui),
        [owlCard(inbox, now), chartCard(inbox), endedCard(inbox)],
        'Now, and how today went',
      ),
    ),
  ]
}
