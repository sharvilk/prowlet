// Home: five numbers, the one alert, the lists with Needs you grouped by reason, and what PRowlet is doing. Every number
// comes from `inbox.home` and `inbox.health`; a number the service could not compute honestly is not drawn. The shared
// helpers and the frame around the screen are in render.js.
import {
  mascot,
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
  githubLink,
  h,
  GROUP_TITLES,
  HOME_GROUPS,
  HOME_LISTS,
  holdWords,
  isConnectionLost,
  kindTag,
  LIST_HREF,
  marker,
  OWN_WAITS_WORDS,
  waitsWords,
  severityParts,
  number,
  plural,
  pullActions,
  pullHref,
  pullLabel,
  pullName,
  pullTag,
  replacedLine,
  timeNode,
} from './render.js'

/** The key of the Resume button in the alert, so focus stays on it across a redraw. */
export const ALERT_BUTTON_KEY = 'action-alert'

const LIST_WORDS = {
  needs: 'Needs you',
  changes: 'Commented',
  requested: 'Requested changes',
  approved: 'Approved',
  none: 'No findings',
  failed: 'Failed',
  own: 'Your own',
}
const LIST_MARKER = {
  needs: 'amber',
  changes: 'blue',
  requested: 'purple',
  approved: 'green',
  none: 'grey',
  failed: 'coral',
  own: 'grey',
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
export const GROUP_MARKER = {
  blockers: 'coral',
  majors: 'amber',
  minors: 'green',
  unrated: 'grey',
  sensitive: 'amber',
  too_big: 'amber2',
  disagreed: 'amber3',
  forks: 'coral',
  other: 'grey',
}
/** What a group holds when its name does not say it. */
const GROUP_HINT = {
  unrated:
    'Drafts whose findings carry no recorded severity, so PRowlet cannot say how serious they are.',
  disagreed: 'A review whose verdict contradicts its own findings, so the verdict was not trusted.',
  other:
    'Every other reason PRowlet needs your call: facts it could not read, an author or viewer it could not identify or trust, a head that moved, or a gate that stopped the review.',
}

/** What the page remembers of Home between refreshes: the list on show, the groups opened (`null`: the first one) and the row menu open (its key, or null). */
export function newHomeUi() {
  return { list: 'needs', open: null, menu: null }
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

/** What today's reviews cost, or why that is not known: no review has run yet, or Claude Code did not report a cost for the passes that did. */
function costLine(inbox, today) {
  if (today.costUsd !== null)
    return `${dollars(today.costUsd)} at API prices${today.partial ? ' (some figures missing)' : ''}`
  return inbox.health.today.attempts === 0
    ? 'no cost recorded yet today'
    : 'cost not reported: Claude Code did not say what today’s passes cost'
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
      k.queue.backlog > 0
        ? h(
            'a',
            { class: 'kpi-link', href: LIST_HREF.backlog, 'data-key': 'kpi-backlog' },
            `${number(k.queue.backlog)} in the backlog`,
          )
        : null,
      oldest === null
        ? 'nothing is waiting'
        : `oldest waiting ${compactDuration(now - Date.parse(oldest))}`,
    ),
    kpi(
      'Reviews run in the last hour',
      number(k.reviewed.lastHour),
      null,
      `${number(k.reviewed.arrivedLastHour)} arrived`,
      (inbox.health.places ?? 1) > 1
        ? `up to ${inbox.health.places} reviews at once`
        : 'one review at a time',
    ),
    k.wait.medianMs === null
      ? null
      : kpi(
          'Median wait',
          compactDuration(k.wait.medianMs),
          null,
          'last 24 hours',
          `request to review, ${plural(k.wait.reviews, 'review', 'reviews')} run`,
        ),
    kpi(
      'Started today',
      number(today.reviews),
      null,
      today.dailyCap === null ? 'no daily cap' : `of ${number(today.dailyCap)} allowed`,
      costLine(inbox, today),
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
    text = health.paused === null ? keepsChecking : 'No review starts after that until you resume.'
    actions = [health.paused === null ? checkNowButton(ALERT_BUTTON_KEY) : resume(), usage()]
  } else if (health.paused !== null) {
    text =
      health.paused.by === 'you'
        ? 'No review starts until you resume; requests are still found and queued.'
        : 'PRowlet paused reviewing because the usage limit kept coming back; requests are still found and queued.'
    actions = [resume(), health.paused.by === 'you' ? activity() : usage()]
  } else if (health.throttle !== null) {
    text = 'Claude is limiting requests; reviews start again when the limit ends.'
    actions = [activity()]
  } else if (health.reserve !== null) {
    text = 'PRowlet keeps some of its GitHub requests back; checks start again when they return.'
    actions = [activity()]
  } else if ((health.dailyCap ?? null) !== null) {
    text = 'Requests are still found and queued; reviews start again after midnight.'
    actions = [usage(), activity()]
  } else if ((health.quietHours ?? null) !== null) {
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
  return h(
    'section',
    { class: 'alert', 'aria-labelledby': 'alert-h' },
    h('p', { class: 'alert-text' }, h('strong', { id: 'alert-h' }, `${title} `), text),
    h('div', { class: 'alert-acts' }, compact(actions)),
  )
}

/** The row's own menu: Open in GitHub, Review again and (for an item that waits on you) Dismiss; null when the row has no pull request. */
export function rowMenu(repo, num, id, { dismiss, menu, backlog = null, own }) {
  const link = githubLink(repo, num, `gh-${id}`)
  if (link === null) return null
  return h(
    'details',
    { class: 'row-menu', open: menu === `menu-${id}` ? 'open' : null },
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
      pullActions(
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

function groupRow(row, now, menu) {
  const age = Date.parse(row.at)
  return h(
    'li',
    { class: 'grp-row' },
    pullName(row.repo, row.number, `ref-${row.id}`),
    h('span', { class: 'cut ttl', title: titleOf(row) }, titleOf(row)),
    h('span', { class: 'who cut' }, row.author ?? ''),
    h('time', { class: 'when', datetime: row.at, title: absoluteTime(row.at) }, rowAge(now - age)),
    rowMenu(row.repo, row.number, row.id, { dismiss: true, menu }),
  )
}

/** The owner every repository on Home shares, or null when they differ (or there are none): the meta lines then leave the owner out. */
export function sharedOwner(groups) {
  const owners = new Set()
  for (const g of groups) {
    for (const r of g.repos) owners.add(r.repo.split('/')[0])
    for (const r of g.rows) if (r.repo !== null) owners.add(r.repo.split('/')[0])
  }
  return owners.size === 1 ? [...owners][0] : null
}

function groupMeta(group, now, owner) {
  const named = (repo) =>
    owner !== null && repo.startsWith(`${owner}/`) ? repo.slice(owner.length + 1) : repo
  const repos = group.repos.map((r) => `${named(r.repo)} ${r.count}`).join(' · ')
  const oldest = `oldest ${compactDuration(now - Date.parse(group.oldestAt))}`
  return repos === '' ? oldest : `${repos} · ${oldest}`
}

/** The rows Home leaves out of a group, as a link to the group's own page, which lists them. */
function moreInGroup(group, name) {
  return h(
    'p',
    { class: 'grp-more' },
    h(
      'a',
      { href: `#/needs-you/${group.key}`, 'data-key': `more-${group.key}` },
      `${group.more} more in this group`,
      h('span', { class: 'sr' }, `, ${name}`),
    ),
  )
}

function groupBlock(group, now, isOpen, owner, menu) {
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
        h('span', { class: 'grp-meta cut' }, groupMeta(group, now, owner)),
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
          GROUP_HINT[group.key] === undefined
            ? null
            : h('p', { class: 'grp-hint' }, GROUP_HINT[group.key]),
          h(
            'ul',
            { class: 'grp-rows', 'aria-label': name },
            group.rows.map((r) => groupRow(r, now, menu)),
          ),
          group.more > 0 ? moreInGroup(group, name) : null,
        )
      : null,
  )
}

function needsBody(inbox, now, ui) {
  const groups = inbox.home.groups
  const open = ui.open ?? (groups.length === 0 ? [] : [groups[0].key])
  const owner = sharedOwner(groups)
  return [
    groups.length === 0
      ? [mascot('watching'), h('p', { class: 'panel-text quiet' }, 'Nothing needs you right now.')]
      : h(
          'ul',
          { class: 'groups' },
          groups.map((g) => groupBlock(g, now, open.includes(g.key), owner, ui.menu)),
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

function finishedRow(item, now, menu) {
  const severities = item.kind === 'draft_ready' ? [] : severityParts(item.counts)
  const again = againTag(item.review)
  const when = timeNode(item.at, now)
  if (when !== null) when.attrs.title = absoluteTime(item.at)
  return h(
    'li',
    { class: 'recent-row' },
    pullTag(item.repo, item.number),
    h('span', { class: 'cut ttl', title: titleOf(item) }, titleOf(item)),
    h('span', { class: 'kind-cell' }, kindTag(item.kind, item.counts, item.why), severities),
    h('span', { class: 'when' }, when),
    rowMenu(item.repo, item.number, item.id, { dismiss: false, menu }),
    again === null ? null : h('span', { class: 'again-line' }, again),
  )
}

/** A finished tab's rows come from the same notifications its count does, so a tab that says 37 never lists nothing. */
function finishedBody(inbox, now, list, menu) {
  const rows = inbox.home.finished[LIST_ROWS[list]]
  const total = Number(listCount(inbox, list))
  return [
    rows.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'Nothing finished here in the last 24 hours.')
      : h(
          'ul',
          { class: 'list recent' },
          rows.map((i) => finishedRow(i, now, menu)),
        ),
    total > rows.length
      ? h(
          'p',
          { class: 'panel-text quiet' },
          `Showing the newest ${number(rows.length)} of ${number(total)}. View all lists the rest.`,
        )
      : null,
  ]
}

/**
 * The tag of an own row, short enough for a narrow window. Green says nothing was found; a row with findings, or one
 * that does not say, is neutral.
 */
export function ownTag(item) {
  const found = item.why === null ? null : item.why.toLowerCase()
  const words = found === null ? 'Not posted' : `Not posted · ${found}`
  return found === 'no findings'
    ? kindTag(item.kind, null, null, words)
    : h('span', { class: 'tag t-neu' }, words)
}

/** A row of the owner's own pull requests that were reviewed and not posted. */
function ownRow(item, now, menu) {
  const when = timeNode(item.at, now)
  if (when !== null) when.attrs.title = absoluteTime(item.at)
  const again = againTag(item.review)
  return h(
    'li',
    { class: 'recent-row' },
    pullTag(item.repo, item.number),
    h('span', { class: 'cut ttl', title: titleOf(item) }, titleOf(item)),
    h('span', { class: 'kind-cell' }, ownTag(item)),
    h('span', { class: 'when' }, when),
    rowMenu(item.repo, item.number, item.id, { dismiss: false, menu, own: item.own }),
    again === null ? null : h('span', { class: 'again-line' }, again),
  )
}

/** The reviews of the owner's own pull requests that sent nothing to GitHub, newest first. */
function ownBody(inbox, now, menu) {
  return [
    h(
      'ul',
      { class: 'list recent' },
      inbox.own.map((i) => ownRow(i, now, menu)),
    ),
    inbox.ownTruncated === true
      ? h('p', { class: 'panel-text quiet' }, 'Older ones are not shown.')
      : null,
  ]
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

function listsPanel(inbox, now, ui) {
  const shown = HOME_LISTS.filter(
    (name) =>
      (name !== 'requested' || name === ui.list || inbox.home.outcomes24h.requested > 0) &&
      (name !== 'own' || (inbox.own?.length ?? 0) > 0),
  )
  const list = shown.includes(ui.list) ? ui.list : 'needs'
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
          'aria-label':
            'Lists. Needs you counts what waits on you now; the others count reviews that finished in the last 24 hours',
        },
        shown.map((name) =>
          h(
            'button',
            {
              type: 'button',
              class: name === list ? 'ltab on' : 'ltab',
              'data-list': name,
              'data-key': `list-${name}`,
              'aria-pressed': name === list ? 'true' : 'false',
              title:
                name === 'own'
                  ? 'Your own pull requests PRowlet reviewed and did not post'
                  : name === 'needs'
                    ? `${listCount(inbox, name)} pull requests or notices waiting on you now`
                    : `${listCount(inbox, name)} reviews finished in the last 24 hours (a pull request reviewed twice counts twice)`,
            },
            marker(LIST_MARKER[name]),
            h('span', { class: 'ltab-name' }, LIST_WORDS[name]),
            h('span', { class: 'ltab-n' }, listCount(inbox, name)),
          ),
        ),
      ),
      list === 'own'
        ? null
        : h(
            'a',
            { class: 'view-all', href: LIST_HREF[list], 'data-key': 'view-all' },
            h('span', { class: 'view-all-view' }, 'View '),
            h('span', { class: 'view-all-all' }, 'all'),
            ` ${listCount(inbox, list)}`,
            h('span', { class: 'sr' }, ` in ${LIST_WORDS[list]}`),
          ),
    ),
    list === 'needs'
      ? needsBody(inbox, now, ui)
      : list === 'own'
        ? ownBody(inbox, now, ui.menu)
        : finishedBody(inbox, now, list, ui.menu),
  )
}

/** How long ago a job started or was found: short on screen, in words for a screen reader, the time itself on hover. */
function elapsed(verb, iso, now) {
  return h(
    'span',
    { class: 'when', title: `${verb} ${absoluteTime(iso)}` },
    h('span', { class: 'sr' }, `${verb} `),
    compactDuration(now - Date.parse(iso)),
    h('span', { class: 'sr' }, ' ago'),
  )
}

function reviewingPanel(inbox, now) {
  const home = inbox.home
  const running = home.reviewing
  const held = holdWords(inbox.health)
  // a stopped service reviews nothing: the job it was on is cut off, so it is not timed and not called "now"
  const cut = !inbox.health.service.running && running.length > 0
  // with the service out of reach, what was running may have ended since
  const lost = isConnectionLost()
  // with several places more than one may be under review
  const several = (inbox.health.places ?? 1) > 1 && running.length > 1
  return h(
    'section',
    { class: 'panel', 'aria-labelledby': 'now-h' },
    h('h2', { id: 'now-h', class: 'ph' }, runningWords('Reviewing now', !cut)),
    running.length === 0
      ? h(
          'p',
          { class: 'panel-text quiet' },
          lost
            ? 'Nothing was being reviewed when last read.'
            : 'Nothing is being reviewed right now.',
        )
      : h(
          'ul',
          { class: 'now-rows' },
          running.map((j, i) =>
            h(
              'li',
              { class: 'now-row' },
              pullName(j.repo, j.number, `now-${i}`),
              cut || lost ? null : elapsed('started', j.at, now),
              h('span', { class: 'cut ttl', title: j.title }, j.title),
            ),
          ),
        ),
    running.length === 0
      ? null
      : h(
          'p',
          { class: 'panel-text quiet' },
          cut
            ? several
              ? `PRowlet stopped during these reviews. ${START_SERVICE} They run again.`
              : `PRowlet stopped during this review. ${START_SERVICE} The review runs again.`
            : several
              ? 'PRowlet records each pass when its review ends, so the passes in progress are not shown.'
              : 'PRowlet records each pass when its review ends, so the pass in progress is not shown.',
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
                elapsed('found', j.at, now),
                h('span', { class: 'cut ttl', title: j.title }, j.title),
                j.own === true ? h('span', { class: 'quiet own-waits' }, OWN_WAITS_WORDS) : null,
                waitsWords(j) === null
                  ? null
                  : h('span', { class: 'quiet own-waits' }, waitsWords(j)),
              ),
            ),
          ),
          home.nextMore > 0
            ? h('p', { class: 'grp-more' }, `and ${home.nextMore} more queued`)
            : null,
        ),
  )
}

/** A chart hour as the service labels it ("14:00", on the owner's clock) in the window's form of a time: "2:00 PM". */
export function hourWords(label) {
  const [hour, minute] = label.split(':').map(Number)
  return clockTime(Date.UTC(2000, 0, 1, hour, minute), { zone: 'UTC' })
}

/** The words a screen reader gets for one hour of the chart. */
export function chartWords(bucket) {
  const words = `Arrived ${bucket.arrived}, reviewed ${bucket.reviewed} at ${hourWords(bucket.label)}`
  return bucket.partial ? `${words}, hour still in progress` : words
}

const STEPS = 20
/** How many of the `STEPS` a figure fills: a figure above zero fills at least one, so a small one is still seen. */
export const step = (n, max) =>
  n <= 0 || max <= 0 ? 0 : Math.max(1, Math.round((n / max) * STEPS))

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
            chart.map((b, i) =>
              h(
                'li',
                { class: b.partial ? 'col partial' : 'col' },
                h('span', { class: 'sr' }, chartWords(b)),
                h(
                  'span',
                  { class: 'bars', 'aria-hidden': 'true' },
                  h('span', { class: `bar arr h${step(b.arrived, max)}` }),
                  h('span', { class: `bar rev h${step(b.reviewed, max)}` }),
                ),
                h(
                  'span',
                  { class: 'hr', 'aria-hidden': 'true' },
                  i % 2 === 0 ? hourWords(b.label).replace(':00', '') : '',
                ),
              ),
            ),
          ),
          h('p', { class: 'legend' }, marker('grey'), 'Arrived', marker('green'), 'Reviewed'),
        ],
  )
}

const DONE_ROWS = [
  ['commented', 'Commented', 'blue'],
  ['requested', 'Requested changes', 'purple'],
  ['approved', 'Approved', 'green'],
  ['noFindings', 'No findings', 'grey'],
  ['failed', 'Failed', 'coral'],
]

/**
 * Every review that ended since the owner's day began: the four results (commented, approved, no findings, failed) and
 * the ones that left the draft or the call to the owner, so the rows add up to the number in the title. It counts
 * reviews (`home.endedToday`), not notices. Apart from it,
 * what waits on the owner now.
 */
function donePanel(inbox) {
  const done = inbox.home.endedToday
  const waiting = inbox.home.kpis.needsYou
  const rows = [
    ...DONE_ROWS.filter(([key]) => key !== 'requested' || done.requested > 0).map(
      ([key, words, tone]) => [words, tone, done[key]],
    ),
    ['Left to you', 'amber', done.draftsLeft + done.yourCall],
  ]
  const total = rows.reduce((sum, [, , n]) => sum + n, 0)
  const max = Math.max(...rows.map(([, , n]) => n))
  return h(
    'section',
    {
      class: 'panel',
      'aria-labelledby': 'done-h',
      title:
        'Reviews that ended since your day began, one each, by how it ended. Left to you: a private draft for you or the call left to you. A later notice about the same review (an approval held, a push) is not counted again.',
    },
    h('h2', { id: 'done-h', class: 'ph' }, `Ended today · ${number(total)}`),
    total === 0
      ? h('p', { class: 'panel-text quiet' }, 'No review has ended today.')
      : h(
          'ul',
          { class: 'done-rows' },
          rows.map(([words, tone, n]) =>
            h(
              'li',
              { class: 'done-row' },
              h('span', { class: 'done-l' }, words),
              h(
                'span',
                { class: 'track', 'aria-hidden': 'true' },
                h('span', { class: `fill ${tone} w${step(n, max)}` }),
              ),
              h('span', { class: 'done-n' }, number(n)),
            ),
          ),
        ),
    h(
      'p',
      { class: 'panel-text quiet' },
      `Waiting on you now: ${plural(waiting.drafts, 'draft', 'drafts')}, ${number(waiting.yourCall)} your call.`,
    ),
  )
}

/** The Home screen from `/api/inbox`; `ui` is what the page remembers (the list on show, the groups opened). */
export function homeView(inbox, now, ui = newHomeUi()) {
  const alert = homeAlert(inbox)
  return [
    h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'sr' }, 'Home'),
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
