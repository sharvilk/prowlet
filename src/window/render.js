// What the PRowlet window shows, as plain functions: data from the local API in, a small tree of nodes out. Nothing here
// touches the page. `toDom` is the only place a node becomes an element, and it sets text with text nodes only, so a
// pull request title or a repository name from outside can never be read as markup. Links are only ever the ones this
// file builds (a screen of this page, or a pull request on GitHub made from a repository name and a number).

const REPO = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/
const SAFE_HREF =
  /^(#\/[A-Za-z0-9._/-]*|https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]{0,8})$/
const ATTRIBUTES = new Set([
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
    if (name === 'href' && !SAFE_HREF.test(text)) continue
    if (name === 'target' && text !== '_blank') continue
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
export function absoluteTime(iso, zone) {
  if (typeof iso !== 'string' || !ISO.test(iso)) return ''
  const options = {
    dateStyle: 'medium',
    timeStyle: 'short',
    ...(zone === undefined ? {} : { timeZone: zone }),
  }
  return new Date(iso).toLocaleString('en-US', options)
}

/** A time as an element: its words (and, when asked, the date and time too), with the exact time for programs. */
export function timeNode(iso, now, zone, withDate) {
  const words = agoWords(iso, now)
  if (words === '') return null
  const text = withDate ? `${words} (${absoluteTime(iso, zone)})` : words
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
const ATTEMPT_WORDS = { done: 'Finished', failed: 'Failed', stopped: 'Stopped' }

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 7) : '')

/** A pull request's name as a link to its screen here; plain text when it cannot be a link. */
function pullName(repo, num) {
  const label = repo === null || repo === undefined ? 'PRowlet' : `${repo}#${num}`
  const href = pullHref(repo, num)
  return href === null
    ? h('span', { class: 'repo' }, label)
    : h('a', { class: 'repo', href }, label)
}

function githubLink(repo, num, key) {
  const href = githubUrl(repo, num)
  if (href === null) return null
  return h(
    'a',
    { class: 'btn small', href, target: '_blank', 'data-key': key },
    'Open on GitHub',
    h('span', { class: 'sr' }, ` (${repo} number ${num}, opens in a new window)`),
  )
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

/** The status strip: whether PRowlet is running, what holds reviewing back, the queue and today's work. */
export function statusStrip(health, now) {
  const state = stateLine(health)
  const holds = []
  if (health.adminSwitchedOff) holds.push('An administrator switched Claude off for this account.')
  if (health.breaker !== null) holds.push('Reviews are held after failing several times in a row.')
  if (health.usageLimit !== null)
    holds.push(
      `Reviews wait for the Claude usage limit to end (${absoluteTime(health.usageLimit.until)}).`,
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
  return h(
    'section',
    { class: `strip ${state.class}`, 'aria-label': 'Status' },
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
  )
}

function card(item, now) {
  const reason = [
    kindTag(item.kind, item.counts),
    item.why === null ? null : h('span', { class: 'why-text' }, item.why),
  ]
  return h(
    'li',
    { class: 'card' },
    h(
      'div',
      { class: 'c-main' },
      pullName(item.repo, item.number),
      h('span', { class: 'title' }, item.title),
      h('span', { class: 'reason' }, reason),
    ),
    h(
      'div',
      { class: 'c-side' },
      h('span', { class: 'wait' }, 'Waiting ', timeNode(item.at, now)),
      githubLink(item.repo, item.number, `gh-${item.id}`),
    ),
  )
}

function recentRow(item, now) {
  return h(
    'li',
    {},
    h('span', { class: 'when' }, timeNode(item.at, now, undefined, true)),
    h(
      'span',
      { class: 'rr' },
      pullName(item.repo, item.number),
      ' ',
      h('span', { class: 'title' }, item.title),
    ),
    kindTag(item.kind, item.counts),
  )
}

/** The Home screen from `/api/inbox`. */
export function homeView(inbox, now) {
  const waiting = inbox.needsYou
  return [
    h('h1', { id: 'title', tabindex: '-1' }, 'Home'),
    statusStrip(inbox.health, now),
    h(
      'section',
      { 'aria-labelledby': 'needs-h' },
      h('h2', { id: 'needs-h' }, `Needs you (${waiting.length})`),
      waiting.length === 0
        ? h('p', { class: 'quiet' }, 'Nothing needs you right now.')
        : h(
            'ul',
            { class: 'cards' },
            waiting.map((i) => card(i, now)),
          ),
      inbox.truncated
        ? h(
            'p',
            { class: 'quiet' },
            'Older items are not shown: only the newest 1000 are looked at.',
          )
        : null,
    ),
    h(
      'section',
      { 'aria-labelledby': 'recent-h' },
      h('h2', { id: 'recent-h' }, 'Recent'),
      inbox.recent.length === 0
        ? h('p', { class: 'quiet' }, 'Nothing finished in the last 24 hours.')
        : h(
            'ul',
            { class: 'recent' },
            inbox.recent.map((i) => recentRow(i, now)),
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
// one pull request

/** The pull request screen from `/api/pull/<owner>/<name>/<number>`. */
export function pullView(doc, now) {
  const name = `${doc.repo} #${doc.number}`
  const empty =
    doc.jobs.length === 0 &&
    doc.outcomes.length === 0 &&
    doc.notifications.length === 0 &&
    doc.activity.length === 0
  const waiting = doc.notifications.filter((n) => n.waiting)
  return compact([
    h('p', { class: 'crumb' }, h('a', { href: '#/' }, 'Back to Home')),
    h('h1', { id: 'title', tabindex: '-1' }, name),
    doc.title === null ? null : h('p', { class: 'big' }, doc.title),
    githubLink(doc.repo, doc.number, 'gh-pull'),
    empty ? h('p', { class: 'quiet' }, 'PRowlet has no record of this pull request.') : null,
    empty
      ? null
      : h(
          'section',
          { 'aria-labelledby': 'why-h' },
          h('h2', { id: 'why-h' }, 'Why it needs you'),
          waiting.length === 0
            ? h('p', { class: 'quiet' }, 'Nothing is waiting on you here.')
            : waiting.map((n) =>
                h(
                  'div',
                  { class: 'why' },
                  kindTag(n.kind, n.counts),
                  ' ',
                  n.why === null ? null : h('span', {}, n.why),
                  ' ',
                  h('span', { class: 'wait' }, 'Waiting ', timeNode(n.at, now)),
                ),
              ),
        ),
    doc.jobs.length === 0
      ? null
      : h(
          'section',
          { 'aria-labelledby': 'jobs-h' },
          h('h2', { id: 'jobs-h' }, 'Reviews'),
          h(
            'ul',
            { class: 'rows' },
            doc.jobs.map((j) =>
              h(
                'li',
                {},
                `${JOB_WORDS[j.state] ?? 'Unknown'} · commit ${short(j.headSha)} · `,
                timeNode(j.at, now, undefined, true),
              ),
            ),
          ),
        ),
    doc.outcomes.length === 0
      ? null
      : h(
          'section',
          { 'aria-labelledby': 'out-h' },
          h('h2', { id: 'out-h' }, 'What PRowlet did'),
          h(
            'ul',
            { class: 'rows' },
            doc.outcomes.map((o) =>
              h(
                'li',
                {},
                `${OUTCOME_WORDS[o.kind] ?? 'Did something'} · commit ${short(o.headSha)} · `,
                timeNode(o.at, now, undefined, true),
              ),
            ),
          ),
        ),
    doc.notifications.length === 0
      ? null
      : h(
          'section',
          { 'aria-labelledby': 'notes-h' },
          h('h2', { id: 'notes-h' }, 'Notices'),
          h(
            'ul',
            { class: 'rows' },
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
        ),
    doc.activity.length === 0
      ? null
      : h(
          'section',
          { 'aria-labelledby': 'hist-h' },
          h('h2', { id: 'hist-h' }, 'History'),
          h(
            'ul',
            { class: 'rows' },
            doc.activity.map((a) =>
              h('li', {}, timeNode(a.at, now, undefined, true), ' ', a.detail),
            ),
          ),
        ),
    doc.truncated ? h('p', { class: 'quiet' }, 'Older records are not shown.') : null,
  ])
}

// ---------------------------------------------------------------------------------------------
// activity, usage, settings

/** The Activity screen from `/api/activity`. */
export function activityView(doc, now) {
  return [
    h('h1', { id: 'title', tabindex: '-1' }, 'Activity'),
    doc.activity.length === 0
      ? h('p', { class: 'quiet' }, 'Nothing has happened yet.')
      : h(
          'ul',
          { class: 'recent' },
          doc.activity.map((a) =>
            h(
              'li',
              {},
              h('span', { class: 'when' }, timeNode(a.at, now, undefined, true)),
              h(
                'span',
                { class: 'rr' },
                a.repo === null ? null : [pullName(a.repo, a.number), ' '],
                a.detail,
              ),
            ),
          ),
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
    h('td', {}, `${t.attempts} attempts`),
    h('td', {}, tokens),
    h('td', {}, cost),
  )
}

/** The Usage screen from `/api/usage`. */
export function usageView(doc, now) {
  return [
    h('h1', { id: 'title', tabindex: '-1' }, 'Usage'),
    h(
      'p',
      { class: 'quiet' },
      'What reviews used of your Claude. Dollars are what the same use would cost at API prices, not a bill.',
    ),
    h(
      'section',
      { 'aria-labelledby': 'tot-h' },
      h('h2', { id: 'tot-h' }, 'Totals'),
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
    h(
      'section',
      { 'aria-labelledby': 'att-h' },
      h('h2', { id: 'att-h' }, 'Attempts'),
      doc.attempts.length === 0
        ? h('p', { class: 'quiet' }, 'No review has run in this period.')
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
                doc.attempts.map((a) =>
                  h(
                    'tr',
                    {},
                    h('td', {}, timeNode(a.at, now, undefined, true)),
                    h('td', {}, pullName(a.repo, a.number)),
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
    ),
  ]
}

const yesNo = (value) => (value ? 'On' : 'Off')
const orNone = (value, none) =>
  value === null || value === undefined || value === '' ? none : String(value)

function group(id, title, rows) {
  return h(
    'section',
    { 'aria-labelledby': id },
    h('h2', { id }, title),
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
    h('h1', { id: 'title', tabindex: '-1' }, 'Settings'),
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
  return [h('h1', { id: 'title', tabindex: '-1' }, title), h('p', { class: 'big' }, text)]
}
