// The list screens: Needs you, one group of it with a preview of the selected pull request, and the lists of what
// ended in the last 24 hours (Commented, Approved, No findings, Failed). Every row comes from the list endpoints
// (`/api/lists/...`), which read PRowlet's own records; a column the records cannot fill is left out. The shared helpers
// and the frame are in render.js, the row menu and the age words in home.js.
import {
  againTag,
  BACKLOG_LATER_ORIGIN,
  BACKLOG_ORIGIN,
  compact,
  absoluteTime,
  dollars,
  FINISHED_ROUTES,
  findingWords,
  githubLink,
  GROUP_TITLES,
  h,
  HOME_GROUPS,
  kindTag,
  LIST_HREF,
  marker,
  number,
  plural,
  pullActions,
  pullHref,
  pullLabel,
  pullName,
  SEVERITY_MARKER,
  severityParts,
  shownKind,
  holdWords,
  shortFigure,
  shortWhy,
  ownerless,
  outsideSentence,
} from './render.js'
import { icon } from './icons.js'
import { banner, columns, findingsMark, pageHead, strip, valueBar, emptyList } from './parts.js'
import { compactDuration, rowAge, rowMenu, titleOf } from './home.js'

const SEVERITY_WORDS = {
  blocker: 'Blocker',
  major: 'Major',
  minor: 'Minor',
  nit: 'Nit',
  question: 'Question',
}

/** The words of the keys the group page answers to. */
export const GROUP_KEYS_HINT =
  'Press j and k, or the arrows, to move. Enter opens the pull request.'

export { severityParts }

const severityMarker = (severity) =>
  Object.hasOwn(SEVERITY_MARKER, severity) ? SEVERITY_MARKER[severity] : 'grey'
const severityWord = (severity) =>
  Object.hasOwn(SEVERITY_WORDS, severity) ? SEVERITY_WORDS[severity] : severity

/**
 * What a list screen remembers between refreshes: the group chip (`all`, `draft`, `call` or a group's key), the
 * repository chip (null for all), the selected row on a group's page (its id, null for the first) and the row menu
 * open, and the groups of Needs you folded to their heading (`folded`). Needs you starts on the part its address names.
 */
export function newListsUi(route) {
  const onNeeds = route !== undefined && route !== null && route.name === 'needs'
  const preset = onNeeds ? route.preset : null
  // a repository the address names (a sidebar row) stays chosen even when nothing waits in it
  const repo = onNeeds && typeof route.repo === 'string' ? route.repo : null
  return {
    group: preset ?? 'all',
    repo,
    pinned: repo !== null,
    selected: null,
    menu: null,
    folded: [],
  }
}

/** The repositories a list can be narrowed to, with their counts: the document's own, else those of its rows. */
const reposIn = (doc) =>
  doc.repos ?? tally(doc.rows ?? [], (r) => r.repo).map(([repo, count]) => ({ repo, count }))

const isGroupChip = (value) =>
  value === 'all' || value === 'draft' || value === 'call' || HOME_GROUPS.includes(value)

/**
 * The state after a chip is pressed. `value` is `group:<chip>` or `repo:<owner/name>`; a repository the page does not
 * list, or anything else, changes nothing. Pressing the one already chosen chooses all again.
 */
export function chooseChip(ui, value, doc) {
  if (typeof value !== 'string') return ui
  const at = value.indexOf(':')
  const kind = value.slice(0, at)
  const name = value.slice(at + 1)
  if (kind === 'group' && isGroupChip(name)) return ui.group === name ? ui : { ...ui, group: name }
  if (kind === 'repo' && name === '') return ui.repo === null ? ui : { ...ui, repo: null }
  if (kind === 'repo' && reposIn(doc).some((r) => r.repo === name))
    return { ...ui, repo: ui.repo === name ? null : name }
  return ui
}

/**
 * The state with a chosen repository or group dropped when the document no longer lists it (its last item left): the
 * chip would otherwise be gone and the list empty with no way to see why.
 */
export function settleUi(ui, doc) {
  const repo =
    ui.repo !== null && ui.pinned !== true && !reposIn(doc).some((r) => r.repo === ui.repo)
      ? null
      : ui.repo
  const group = Array.isArray(doc.groups) && !groupListed(ui.group, doc) ? 'all' : ui.group
  return repo === ui.repo && group === ui.group ? ui : { ...ui, repo, group }
}

const groupListed = (chip, doc) =>
  chip === 'all' ||
  (chip === 'draft' && doc.drafts > 0) ||
  (chip === 'call' && doc.yourCall > 0) ||
  doc.groups.some((g) => g.key === chip)

const inGroup = (row, chip) =>
  chip === 'all' || (chip === 'draft' || chip === 'call' ? row.part === chip : row.group === chip)

/** The rows the chips leave: the chosen group (or part) and the chosen repository. */
export function filterRows(rows, ui) {
  return rows.filter((row) => inGroup(row, ui.group) && (ui.repo === null || row.repo === ui.repo))
}

/** The rows a group's page lists: all of them, or the chosen repository's. */
export const visibleRows = (doc, ui) =>
  ui.repo === null ? doc.rows : doc.rows.filter((r) => r.repo === ui.repo)

const isFolded = (ui, key) => Array.isArray(ui.folded) && ui.folded.includes(key)

/** The state after a group of Needs you is folded to its heading or opened again; a name that is not a group changes nothing. */
export function toggleFold(ui, key) {
  if (!HOME_GROUPS.includes(key)) return ui
  const folded = Array.isArray(ui.folded) ? ui.folded : []
  return {
    ...ui,
    folded: folded.includes(key) ? folded.filter((k) => k !== key) : [...folded, key],
  }
}

/** The state after a row is chosen (clicked); unchanged when the page has no such row. */
export function selectRow(ui, rows, id) {
  return rows.some((r) => r.id === id) && ui.selected !== id ? { ...ui, selected: id } : ui
}

/** The row on show in the preview: the one chosen if it is still listed, else the first. */
export function selectedRow(rows, selected) {
  return rows.find((r) => r.id === selected) ?? rows[0] ?? null
}

/**
 * What a key does on a group's page: j or Down moves to the next row, k or Up to the one before (neither goes past an
 * end), Enter opens the selected pull request's page. `ui` is returned as it was for any other key or when nothing
 * changes; `open` is the address Enter goes to, else null.
 */
export function pressKey(ui, rows, key) {
  const current = selectedRow(rows, ui.selected)
  if (current === null) return { ui, open: null }
  if (key === 'Enter') return { ui, open: pullHref(current.repo, current.number) }
  const step = key === 'j' || key === 'ArrowDown' ? 1 : key === 'k' || key === 'ArrowUp' ? -1 : 0
  if (step === 0) return { ui, open: null }
  const at = rows.indexOf(current) + step
  const next = rows[at]
  return {
    ui: next === undefined || next.id === current.id ? ui : { ...ui, selected: next.id },
    open: null,
  }
}

const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'
const CONTROL = 'a, button, summary'
const MOVE_KEYS = ['j', 'k', 'ArrowDown', 'ArrowUp']

const within = (target, selector) =>
  target !== null &&
  target !== undefined &&
  typeof target.closest === 'function' &&
  target.closest(selector) !== null

/**
 * What a key does on a group's page, given the event (`key`, the modifier flags, `target`), the state, the rows on show
 * and whether the confirmation dialog is open. Nothing happens, and the browser keeps the key, while a field has focus,
 * the dialog is open, a modifier is held, or (for Enter) a link, button or summary has focus and keeps its own meaning.
 * `handled` says the key was ours, so the page must stop the browser acting on it (scrolling on j or Down).
 */
export function keyAction(event, ui, rows, { dialogOpen }) {
  const ignored = { ui, open: null, handled: false }
  if (dialogOpen || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return ignored
  if (within(event.target, TYPING)) return ignored
  if (event.key === 'Enter' && within(event.target, CONTROL)) return ignored
  const result = pressKey(ui, rows, event.key)
  return {
    ...result,
    handled: result.open !== null || result.ui !== ui || MOVE_KEYS.includes(event.key),
  }
}

/** The row a click chose: the id on its `data-row`, unless the click was on a link, button, summary or menu in it. */
export function clickedRowId(target) {
  if (target === null || target === undefined || typeof target.closest !== 'function') return null
  if (target.closest('a, button, summary, details') !== null) return null
  const row = target.closest('[data-row]')
  const id = row === null ? Number.NaN : Number(row.dataset.row)
  return Number.isInteger(id) ? id : null
}

/** What the page's live region says when the selection moves: which pull request, where it stands, and that Enter opens it. */
export function selectionWords(rows, selected) {
  const row = selectedRow(rows, selected)
  if (row === null) return null
  return `${pullLabel(row.repo, row.number)}, ${titleOf(row)}, ${rows.indexOf(row) + 1} of ${rows.length}. Press Enter to open it.`
}

/** A screen's title and one sentence on what it holds; the counts are on the tabs and in the side menu. */
const heading = (text, says = null, back = null) =>
  pageHead(text, says, { back, extra: 'lists-head' })

function chip(label, count, value, on, kind = null, track = false) {
  return h(
    'button',
    {
      type: 'button',
      class: ['chip', track ? 'track-tab' : null, kind, on ? 'on' : null]
        .filter((c) => c !== null)
        .join(' '),
      title: kind === null ? null : label,
      'data-chip': value,
      'data-key': `chip-${value}`,
      'aria-pressed': on ? 'true' : 'false',
    },
    h('span', { class: 'chip-l' }, label),
    h('span', { class: 'chip-n' }, String(count)),
  )
}

/** A row of chips that wraps. */
const chipRow = (label, ...chips) =>
  h('div', { class: 'chips pills', role: 'group', 'aria-label': label }, ...chips)

/** The repository chips, owner left out when every repository shares one. */
function repoChips(doc, ui) {
  const listed =
    ui.repo !== null && !doc.repos.some((r) => r.repo === ui.repo)
      ? [...doc.repos, { repo: ui.repo, count: 0 }]
      : doc.repos
  const short = ownerless(listed.map((r) => r.repo))
  return listed.map((r) => chip(short(r.repo), r.count, `repo:${r.repo}`, ui.repo === r.repo))
}

const OUTSIDE_CLEARS =
  'It clears when the file is changed and a review sees it fixed, or when the maintainer dismisses it.'

/** "file:line" of a finding, or its file; a sentence for a file the review's diff did not change. A row has one line. */
const where = (finding) => {
  if (finding.line !== null) return `${finding.file}:${finding.line}`
  return finding.outside === undefined
    ? finding.file
    : outsideSentence(finding.outside, finding.file)
}

/** What a draft's worst finding is (severity, title and where), or the reason the item needs you. */
function subLine(row) {
  if (row.top !== null)
    return h(
      'span',
      { class: 'sub', title: `${row.top.title} ${where(row.top)}` },
      marker(severityMarker(row.top.severity)),
      h('span', { class: 'sub-l cut' }, `${row.top.title} `),
      h('span', { class: 'mono sub-at cut' }, where(row.top)),
    )
  const text = row.why ?? findingWords(row.counts)
  return text === null
    ? null
    : h('span', { class: 'sub', title: text }, h('span', { class: 'sub-l cut' }, text))
}

/** A cell's name for a screen reader, and on screen where the rows are stacked under no column heading. */
const named = (words) => h('span', { class: 'sr' }, words)

/** How long ago, with the whole time behind it. */
const ageOf = (row, now, label, title = absoluteTime(row.at)) =>
  h(
    'time',
    { class: 'when', datetime: row.at, title },
    label === null ? null : named(label),
    rowAge(now - Date.parse(row.at)),
  )

/** The title, and under it the pull request and who wrote it. */
const nameColumn = () => ({
  key: 'pr',
  head: 'Pull request',
  of: (row) => [
    h('span', { class: 'ttl cut', title: titleOf(row) }, titleOf(row)),
    h(
      'span',
      { class: 'row-sub' },
      pullName(row.repo, row.number, `ref-${row.id}`),
      typeof row.author === 'string'
        ? h('span', { class: 'who cut' }, named('Author: '), row.author)
        : null,
    ),
  ],
})

/**
 * The table every list is. `columns` are `{ key, head, of(row) }`; `bodies` are `{ rows, head, attrs }`, where `head`
 * is what stands in a heading row over its rows. `rowAttrs(row)` adds to a row.
 */
function listTable(label, columns, bodies, { rowClass = '', rowAttrs = () => ({}) } = {}) {
  return h(
    'table',
    { class: 'ltable', 'aria-label': label },
    h(
      'thead',
      {},
      h(
        'tr',
        { class: `lhead ${rowClass}`.trim() },
        columns.map((c) =>
          h(
            'th',
            { scope: 'col', class: `c-${c.key}` },
            c.hidden === true ? named(c.head) : c.head,
          ),
        ),
      ),
    ),
    bodies.map((body) =>
      h(
        'tbody',
        body.attrs ?? {},
        body.head === undefined
          ? null
          : h(
              'tr',
              { class: 'lgroup-h' },
              h(
                'th',
                { colspan: String(columns.length), scope: 'colgroup' },
                h('div', { class: 'lgroup-bar' }, body.head),
              ),
            ),
        body.rows.map((row) => {
          const extra = rowAttrs(row)
          return h(
            'tr',
            { ...extra, class: `lrow ${rowClass} ${extra.class ?? ''}`.trim() },
            columns.map((c) => h('td', { class: `c-${c.key}` }, c.of(row))),
          )
        }),
      ),
    ),
  )
}

/**
 * The card a list stands in: its tools, the rows (which scroll under their column headings) and the notes under them.
 * `scroll` names the rows' scroller with what it is filtered by: a redraw keeps its place, another filter starts at the
 * top.
 */
const listCard = (label, scroll, tools, body, notes = []) =>
  h(
    'section',
    { class: 'card lcard', 'aria-label': label },
    tools,
    h('div', { class: 'lscroll' }, body),
    notes,
  )

const note = (...words) => h('p', { class: 'lnote quiet' }, ...words)

/** A card of the side column with words in it. */
const wordsCard = (title, ...body) =>
  h('section', { class: 'card lwords' }, h('h2', {}, title), ...body)

/** A card of named amounts, each with its bar. Null with nothing to show. */
function barsCard(title, aside, items, foot = null) {
  if (items.length === 0) return null
  const max = Math.max(...items.map((i) => i.value))
  return h(
    'section',
    { class: 'card lbars' },
    h('h2', {}, title, aside === null ? null : h('span', { class: 'card-aside' }, aside)),
    h(
      'ul',
      {},
      items.map((i) =>
        h(
          'li',
          {},
          h('span', { class: 'lbar-l cut', title: i.title ?? i.label }, i.label),
          valueBar(i.value, max, i.tone ?? 'grey'),
          h('span', { class: 'lbar-v' }, i.words ?? number(i.value)),
        ),
      ),
    ),
    foot === null ? null : note(foot),
  )
}

/** The most lines a side card holds. */
const SIDE_LINES = 7

/** `[key, how many]` for the values `of` gives over the rows, the most first. */
function tally(rows, of) {
  const counts = new Map()
  for (const row of rows) {
    const key = of(row)
    if (key === null || key === undefined) continue
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])
}

/** What a side card counted, when the list holds fewer rows than there are. */
const countedOver = (shown, total) =>
  shown < total ? `Of the ${number(shown)} listed here, not all ${number(total)}.` : null

/** The first lines of a count, saying how many more there are. */
function topBars(title, entries, foot = null, tone = 'grey') {
  const more = entries.length - SIDE_LINES
  return barsCard(
    title,
    null,
    entries
      .slice(0, SIDE_LINES)
      .map(([label, value, title = label]) => ({ label, value, tone, title })),
    [more > 0 ? `and ${number(more)} more.` : null, foot].filter((w) => w !== null).join(' ') ||
      null,
  )
}

function byRepository(rows, total) {
  const entries = tally(rows, (r) => r.repo)
  const short = ownerless(entries.map(([repo]) => repo))
  return topBars(
    'By repository',
    entries.map(([repo, n]) => [short(repo), n, repo]),
    countedOver(rows.length, total),
  )
}

const distinct = (rows, of) =>
  new Set(rows.map(of).filter((v) => v !== null && v !== undefined)).size

/** A figure counted over the listed rows: a plus when there are more than the list holds. */
const atLeast = (count, cut) => `${number(count)}${cut ? '+' : ''}`

/** How long the one waiting longest has waited; a dash when nothing waits. */
const longestWait = (rows, now) =>
  rows.length === 0 ? '–' : rowAge(Math.max(...rows.map((r) => now - Date.parse(r.at))))

/** The one link into a waiting pull request: its draft, or why it was left to the owner. */
function openLink(row) {
  const href = pullHref(row.repo, row.number)
  if (href === null) return null
  return h(
    'a',
    { class: 'pbtn', href, 'data-key': `go-${row.id}` },
    row.part === 'draft' ? 'Read the draft' : 'See why',
    named(`: ${pullLabel(row.repo, row.number)}`),
  )
}

/** The columns of what waits on the owner. */
const waitingColumns = (now, ui) => [
  nameColumn(),
  {
    key: 'what',
    head: 'Worst finding, or the reason',
    of: (row) => h('span', { class: 'lmain' }, subLine(row), againTag(row.review)),
  },
  { key: 'wait', head: 'Waiting', of: (row) => ageOf(row, now, 'Waiting ') },
  {
    key: 'go',
    head: 'Actions',
    hidden: true,
    of: (row) => [
      openLink(row),
      rowMenu(row.repo, row.number, row.id, { dismiss: true, menu: ui.menu }),
    ],
  },
]

const cutLine = (shown, total, which = 'first') =>
  shown < total ? note(`These are the ${which} ${number(shown)} of ${number(total)}.`) : null

const OLDEST_LOOKED = 'Only the newest 1,000 that wait on you are read, so older ones are not here.'

/** One group of Needs you as a body of the table: its heading row, and its rows unless folded. */
function groupBody(key, rows, count, now, ui) {
  const name = GROUP_TITLES[key]
  const folded = isFolded(ui, key)
  const first = rows[0]
  const oldest = first === undefined ? null : compactDuration(now - Date.parse(first.at))
  return {
    attrs: { class: 'lgroup', 'aria-labelledby': `lg-${key}` },
    head: [
      h('h2', { id: `lg-${key}`, class: 'lgroup-name' }, name),
      h('span', { class: 'grp-n' }, String(count)),
      oldest === null ? null : h('span', { class: 'grp-meta cut' }, `oldest ${oldest}`),
      h(
        'button',
        {
          type: 'button',
          class: 'lquiet',
          'data-fold': key,
          'data-key': `fold-${key}`,
          'aria-expanded': folded ? 'false' : 'true',
        },
        folded ? 'Show' : 'Hide',
        h('span', { class: 'sr' }, `: ${name}`),
      ),
      h(
        'a',
        { class: 'lquiet', href: `#/needs-you/${key}`, 'data-key': `open-${key}` },
        'Open the group',
        h('span', { class: 'sr' }, `: ${name}`),
        icon('chevron', 12),
      ),
    ],
    rows: folded ? [] : rows,
  }
}

/** The groups of Needs you that have rows to show, the drafts before the calls. */
function groupBodies(doc, rows, now, ui) {
  return ['draft', 'call'].flatMap((part) =>
    HOME_GROUPS.filter((key) => doc.groups.some((g) => g.key === key && g.part === part)).flatMap(
      (key) => {
        const mine = rows.filter((r) => r.group === key)
        if (mine.length === 0) return []
        // With a repository chosen the count is of that repository's rows, so it agrees with the rows under it; a plus
        // says the page holds fewer rows than there are items.
        const count =
          ui.repo === null
            ? doc.groups.find((g) => g.key === key).count
            : `${number(mine.length)}${doc.rows.length < doc.total ? '+' : ''}`
        return [groupBody(key, mine, count, now, ui)]
      },
    ),
  )
}

/** The sentence beside the title; with a repository chosen its numbers are that repository's. */
function introWords(doc, ui) {
  let drafts = number(doc.drafts)
  let call = number(doc.yourCall)
  if (ui.repo !== null) {
    const cut = doc.rows.length < doc.total ? '+' : ''
    const own = doc.rows.filter((r) => r.repo === ui.repo)
    const part = (name) =>
      own.filter((r) => doc.groups.some((g) => g.key === r.group && g.part === name)).length
    drafts = `${number(part('draft'))}${cut}`
    call = `${number(part('call'))}${cut}`
  }
  const where = ui.repo === null ? 'PRowlet' : `In ${ui.repo}, PRowlet`
  return `${where} wrote a private draft for ${drafts} and left ${call} for you to decide.`
}

/** "Showing acme/api · Show all": said over the rows while one repository is chosen, with the way back. */
function showingLine(ui) {
  if (ui.repo === null) return null
  return h(
    'p',
    { class: 'showing' },
    `Showing ${ui.repo} · `,
    h(
      'button',
      { type: 'button', class: 'lquiet', 'data-chip': 'repo:', 'data-key': 'show-all' },
      'Show all',
    ),
  )
}

/** The two kinds of thing that wait on the owner. */
const twoKinds = () =>
  wordsCard(
    'What waits here',
    h(
      'p',
      {},
      h('strong', {}, 'Draft ready. '),
      'PRowlet wrote a review and kept it private. Read it, then post it or drop it.',
    ),
    h(
      'p',
      {},
      h('strong', {}, 'Your call. '),
      'PRowlet left this one to you, and posted no review.',
    ),
    h('p', { class: 'quiet' }, 'Nobody else can see any of it yet.'),
  )

/** The longest waiting of the rows, each with a bar for how long. */
function waitingCard(rows, total, now) {
  const oldest = [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return barsCard(
    'Waiting longest',
    null,
    oldest.slice(0, SIDE_LINES).map((row) => ({
      label: row.repo === null ? titleOf(row) : `${row.repo.split('/')[1]} #${row.number}`,
      value: Math.max(1, now - Date.parse(row.at)),
      words: rowAge(now - Date.parse(row.at)),
      tone: 'amber',
    })),
    countedOver(rows.length, total),
  )
}

/**
 * What each kind chip counts: every repository's items, or with a repository chosen that repository's, from the rows
 * the page holds (a plus when the document holds fewer rows than items), as the group counts under it are.
 */
function groupChipCounts(doc, ui) {
  if (ui.repo === null) {
    return {
      all: doc.total,
      draft: doc.drafts,
      call: doc.yourCall,
      groups: Object.fromEntries(doc.groups.map((g) => [g.key, g.count])),
    }
  }
  const own = doc.rows.filter((r) => r.repo === ui.repo)
  const partOf = (name) =>
    own.filter((r) => doc.groups.some((g) => g.key === r.group && g.part === name)).length
  const repo = doc.repos.find((r) => r.repo === ui.repo)
  // a count is exact when every row of this repository is on the page, however many other rows were cut
  const cut = own.length < (repo?.count ?? 0) ? '+' : ''
  return {
    all: repo === undefined ? 0 : repo.count,
    draft: `${number(partOf('draft'))}${cut}`,
    call: `${number(partOf('call'))}${cut}`,
    groups: Object.fromEntries(
      doc.groups.map((g) => [
        g.key,
        `${number(own.filter((r) => r.group === g.key).length)}${cut}`,
      ]),
    ),
  }
}

/** The figures over Needs you; with a repository chosen they are that repository's. */
const needsStrip = (counts, rows, now) =>
  strip(
    [
      {
        label: 'Needs you',
        value: String(counts.all),
        note: 'waiting now',
        waits: counts.all !== 0,
      },
      {
        label: 'Drafts ready',
        value: String(counts.draft),
        note: 'for you to post or drop',
      },
      { label: 'Your call', value: String(counts.call), note: 'nothing was posted' },
      {
        label: 'Waiting longest',
        value: longestWait(rows, now),
        note: 'since it was left to you',
      },
    ],
    'What waits on you',
  )

/** The Needs you screen from `/api/lists/needs-you`: chips, then the drafts and the calls, each by group. */
export function needsYouView(doc, now, ui = newListsUi(null)) {
  const rows = filterRows(doc.rows, ui)
  const counts = groupChipCounts(doc, ui)
  const title = heading(
    'Needs you',
    doc.total === 0 ? 'What PRowlet leaves to you is listed here.' : introWords(doc, ui),
  )
  const figures = needsStrip(
    counts,
    ui.repo === null ? doc.rows : doc.rows.filter((r) => r.repo === ui.repo),
    now,
  )
  if (doc.total === 0)
    return [
      title,
      figures,
      columns(
        listCard(
          'Waiting on you',
          'needs-empty',
          showingLine(ui),
          emptyList(
            ui.repo === null
              ? 'Nothing needs you right now.'
              : `Nothing needs you in ${ui.repo} right now.`,
          ),
        ),
        twoKinds(),
      ),
    ]
  const tabs = [
    ['All', counts.all, 'all'],
    ['Drafts ready', counts.draft, 'draft'],
    ['Your call', counts.call, 'call'],
  ]
  const tools = h(
    'div',
    { class: 'ltools' },
    h(
      'div',
      { class: 'track-tabs', role: 'group', 'aria-label': 'Filter by kind' },
      tabs.map(([label, count, key]) =>
        chip(label, count, `group:${key}`, ui.group === key, null, true),
      ),
    ),
    chipRow(
      'Filter by repository',
      doc.repos.length > 0 ? chip('All repositories', doc.total, 'repo:', ui.repo === null) : null,
      repoChips(doc, ui),
    ),
    showingLine(ui),
  )
  const body =
    rows.length === 0
      ? note(
          ui.repo !== null && ui.group === 'all'
            ? `Nothing needs you in ${ui.repo} right now.`
            : 'Nothing matches these filters.',
        )
      : listTable('Waiting on you', waitingColumns(now, ui), groupBodies(doc, rows, now, ui))
  return [
    title,
    figures,
    columns(
      listCard(
        'Waiting on you',
        `needs-${ui.group}-${ui.repo ?? 'all'}`,
        tools,
        body,
        compact([cutLine(doc.rows.length, doc.total), doc.truncated ? note(OLDEST_LOOKED) : null]),
      ),
      compact([
        twoKinds(),
        waitingCard(rows, ui.repo === null && ui.group === 'all' ? doc.total : rows.length, now),
        topBars(
          'By author',
          (doc.authors ?? []).flatMap((a) => (a.author === null ? [] : [[a.author, a.count]])),
          ui.repo === null && ui.group === 'all'
            ? null
            : 'Everything that waits, not only what is listed.',
        ),
      ]),
    ),
  ]
}

function findingBlock(finding) {
  return h(
    'li',
    { class: 'pfinding' },
    h(
      'p',
      { class: 'pf-h' },
      marker(severityMarker(finding.severity)),
      h('span', { class: 'pf-sev' }, severityWord(finding.severity)),
      finding.outside !== undefined && finding.line === null
        ? null
        : h('span', { class: 'mono pf-where' }, where(finding)),
    ),
    h('p', { class: 'pf-title' }, finding.title),
    finding.outside === undefined || finding.line !== null
      ? null
      : h('p', { class: 'pf-by' }, where(finding)),
    finding.lens === '' ? null : h('p', { class: 'pf-by' }, `Found by ${finding.lens}`),
    finding.outside === undefined ? null : h('p', { class: 'pf-by' }, OUTSIDE_CLEARS),
  )
}

const PREVIEW_HEAD = {
  review: 'Findings from this review',
  newest: 'Findings from the newest review',
}

/** The preview of one pull request: the findings of its newest review record (and whose review that is), the reason, and its links. */
function previewPanel(row, now) {
  if (row === null) return null
  const name = row.repo === null ? 'PRowlet' : `${row.repo}#${row.number}`
  const p = row.preview
  return h(
    'aside',
    { class: 'card preview', 'aria-labelledby': 'pv-h' },
    h(
      'div',
      { class: 'pv-body' },
      h(
        'div',
        { class: 'pv-top' },
        kindTag(
          row.part === 'draft' ? 'draft_ready' : 'needs_you',
          row.counts,
          row.why,
          row.headline,
        ),
        h('span', { class: 'pv-name cut' }, name),
        row.author === null ? null : h('span', { class: 'pv-meta cut' }, row.author),
        h(
          'span',
          { class: 'pv-meta pv-age' },
          `waiting ${compactDuration(now - Date.parse(row.at))}`,
        ),
      ),
      h('h2', { id: 'pv-h', class: 'pv-title' }, titleOf(row)),
      row.why === null ? null : h('p', { class: 'pv-why' }, row.why),
      p.from === 'none'
        ? h('p', { class: 'quiet' }, 'No record kept of a review of this pull request.')
        : [
            h('p', { class: 'pv-meta' }, PREVIEW_HEAD[p.from]),
            p.findings.length === 0
              ? h('p', { class: 'quiet' }, 'That review recorded no findings.')
              : h(
                  'ul',
                  { class: 'pfindings', 'aria-label': 'Findings' },
                  p.findings.map(findingBlock),
                ),
          ],
      p.more > 0
        ? h('p', { class: 'quiet' }, `${plural(p.more, 'more finding', 'more findings')} not shown`)
        : null,
    ),
    h('p', { class: 'pv-rest' }, 'The rest is on the pull request page.'),
    h(
      'div',
      { class: 'pv-links' },
      pullHref(row.repo, row.number) === null
        ? null
        : h(
            'a',
            { class: 'pbtn primary', href: pullHref(row.repo, row.number), 'data-key': 'pv-open' },
            'Open pull request',
          ),
      row.repo === null ? null : githubLink(row.repo, row.number, 'pv-gh'),
      row.repo === null
        ? null
        : pullActions(
            row.repo,
            row.number,
            { review: 'pv-review', dismiss: 'pv-dismiss' },
            { dismiss: true },
          ),
    ),
  )
}

/** One pull request of a group's list: a card the keys and a click select. */
function groupCard(row, now, selected, ui) {
  return h(
    'li',
    {
      class: selected ? 'lrow grow-row sel' : 'lrow grow-row',
      'data-row': String(row.id),
      'aria-current': selected ? 'true' : null,
    },
    h(
      'span',
      { class: 'gtop' },
      pullName(row.repo, row.number, `ref-${row.id}`),
      ageOf(row, now, 'Waiting '),
      rowMenu(row.repo, row.number, row.id, { dismiss: true, menu: ui.menu }),
    ),
    h('span', { class: 'ttl cut', title: titleOf(row) }, titleOf(row)),
    h(
      'span',
      { class: 'gline' },
      h('span', { class: 'sevs' }, findingsMark(row.counts)),
      h('span', { class: 'who cut' }, row.author ?? ''),
    ),
    h('span', { class: 'lmain' }, subLine(row), againTag(row.review)),
  )
}

/** A group's page from `/api/lists/needs-you/<group>`: its pull requests with a preview of the selected one. */
export function groupPageView(doc, now, ui = newListsUi(null)) {
  const name = GROUP_TITLES[doc.group]
  const rows = visibleRows(doc, ui)
  const on = selectedRow(rows, ui.selected)
  const title = heading(name, null, { href: LIST_HREF.needs, words: 'Needs you' })
  const chosen = ui.repo === null ? undefined : doc.repos.find((r) => r.repo === ui.repo)
  const waiting = ui.repo === null ? doc.total : (chosen?.count ?? rows.length)
  const figures = strip(
    [
      { label: 'In this group', value: number(waiting), note: 'waiting on you now' },
      {
        label: 'Repositories',
        value: number(ui.repo === null ? doc.repos.length : 1),
        note: 'with at least one',
      },
      {
        label: 'Authors',
        value: atLeast(
          distinct(rows, (r) => r.author),
          rows.length < waiting,
        ),
        note: 'who asked for your review',
      },
      {
        label: 'Waiting longest',
        value: longestWait(rows, now),
        note: 'since it was left to you',
      },
    ],
    name,
  )
  if (doc.total === 0)
    return [
      title,
      figures,
      columns(
        listCard(name, 'group-empty', null, emptyList('Nothing in this group right now.')),
        twoKinds(),
      ),
    ]
  const list = h(
    'section',
    { class: 'gcol', 'aria-label': name },
    note(
      doc.part === 'draft'
        ? 'Oldest first. A draft is grouped by its worst finding.'
        : 'Oldest first.',
    ),
    h(
      'div',
      { class: 'lscroll' },
      rows.length === 0
        ? note('Nothing matches this filter.')
        : h(
            'ul',
            { class: 'gcards' },
            rows.map((r) => groupCard(r, now, on !== null && r.id === on.id, ui)),
          ),
    ),
    cutLine(doc.rows.length, doc.total),
    h('p', { class: 'lnote quiet keys' }, GROUP_KEYS_HINT),
  )
  // the same two columns as every list: the rows and the preview share the main card
  return [
    title,
    figures,
    columns(
      h(
        'section',
        { class: 'card lcard', 'aria-label': name },
        h(
          'div',
          { class: 'ltools' },
          chipRow(
            'Filter by repository',
            chip('All repositories', doc.total, 'repo:', ui.repo === null),
            repoChips(doc, ui),
          ),
        ),
        h('div', { class: 'split' }, list, previewPanel(on, now)),
      ),
      twoKinds(),
    ),
  ]
}

/** The results a day often has none of: each has a tab only while it holds something or is on show. */
const RARE_LISTS = new Set(['requested', 'noFindings', 'failed'])

function finishedTabs(current, outcomes) {
  return h(
    'nav',
    { class: 'ftabs track-tabs', 'aria-label': 'Lists of the last 24 hours' },
    Object.entries(FINISHED_ROUTES)
      .filter(
        ([name, list]) =>
          name === current || !RARE_LISTS.has(list.outcome) || outcomes[list.outcome] > 0,
      )
      .map(([name, list]) =>
        h(
          'a',
          {
            class: name === current ? 'ftab track-tab on' : 'ftab track-tab',
            href: `#/posted/${name}`,
            'data-key': `ftab-${name}`,
            'aria-current': name === current ? 'page' : null,
          },
          h('span', { class: 'ltab-name' }, list.title),
          h('span', { class: 'ltab-n' }, String(outcomes[list.outcome])),
        ),
      ),
  )
}

const OWN_POSTED = 'PRowlet posted its review of your own pull request.'

/** The first sentence of a row's reason, whole: the rest is behind it, on hover and on the pull request's page. */
const firstWhy = (why) => {
  const words = why === OWN_POSTED ? 'Your own pull request.' : why.replace(`${OWN_POSTED} `, '')
  return shortWhy(words).split(/(?<=\.)\s/)[0]
}

/** What PRowlet posted for a row, in words: the findings of a Comment, whether an approval carried comments, or the failure. */
function postedCell(row) {
  const severities = severityParts(row.counts)
  const lead =
    row.kind === 'approved'
      ? row.withComments
        ? 'Approved with comments'
        : 'Approved'
      : row.kind === 'posted'
        ? shownKind(row.kind, row.why) === 'requested'
          ? severities.length === 0
            ? 'Changes asked'
            : null
          : severities.length === 0
            ? 'Comment posted'
            : null
        : row.kind === 'no_findings'
          ? 'Nothing found, nothing posted'
          : 'Review did not finish'
  return h(
    'span',
    { class: 'lmain' },
    h(
      'span',
      { class: `did did-${row.kind.replace('_', '-')}` },
      lead,
      lead === null || severities.length === 0 ? null : ' ',
      severities.length === 0 ? null : h('span', { class: 'sevs' }, severities),
    ),
    // an approval's sentence only counts again what the squares beside it say
    row.why === null || (row.withComments && severities.length > 0)
      ? null
      : h('span', { class: 'sub cut', title: row.why }, firstWhy(row.why)),
    row.request === undefined || row.request === null
      ? null
      : h('span', { class: 'sub cut', title: row.request.detail }, row.request.label),
    againTag(row.review),
  )
}

/** What happened since, in the words of this window. The service's own words name how PRowlet knows it. */
const SINCE_WORDS = {
  'approved after the fix': 'approved since',
  'approval withdrawn': 'taken back',
  'follow-up reviewed': 'reviewed again',
  'follow-up queued': 'in line again',
  'new commits since': 'new commits',
  'no change': 'still open',
}
const sinceWord = (since) => SINCE_WORDS[since.word] ?? since.word

/** What happened to the pull request since PRowlet spoke, as the head-move pass last read it; a dash when it never has. */
function nowCell(row) {
  const since = row.since
  if (since === null || since === undefined) {
    return h(
      'span',
      { class: 'now cut quiet', title: 'PRowlet has not looked at this pull request again since.' },
      h('span', { class: 'sr' }, 'Now: '),
      '–',
    )
  }
  const title =
    since.asOf === null
      ? "From PRowlet's own record of its reviews."
      : `When PRowlet last looked, ${absoluteTime(since.asOf)}`
  return h(
    'span',
    {
      class: `now cut now-${since.word.replaceAll(' ', '-')}`,
      title,
    },
    h('span', { class: 'sr' }, 'Now: '),
    sinceWord(since),
  )
}

/** What a review cost; a plus and the words say that a run reported none, so it is at least this much. */
function costCell(row) {
  if (typeof row.costUsd !== 'number') return null
  const partial = row.costPartial === true
  return h(
    'span',
    { title: partial ? 'At least this much: Claude did not report the cost of every step.' : null },
    named('Cost '),
    `${dollars(row.costUsd)}${partial ? '+' : ''}`,
  )
}

/** The columns of a list of what ended; "Now", "Took" and "Cost" are there only when a row has one. */
function finishedColumns(rows, now, ui) {
  const has = (key) => rows.some((r) => typeof r[key] === 'number')
  return compact([
    nameColumn(),
    { key: 'did', head: 'What PRowlet did', of: postedCell },
    rows.some((r) => r.since !== undefined) && { key: 'now', head: 'Now', of: nowCell },
    has('tookMs') && {
      key: 'took',
      head: 'Took',
      of: (row) =>
        typeof row.tookMs === 'number'
          ? h('span', {}, named('Took '), shortFigure(compactDuration(row.tookMs)))
          : null,
    },
    has('costUsd') && { key: 'cost', head: 'Cost', of: costCell },
    { key: 'wait', head: 'When', of: (row) => ageOf(row, now, null) },
    {
      key: 'go',
      head: 'Actions',
      hidden: true,
      of: (row) => rowMenu(row.repo, row.number, row.id, { dismiss: false, menu: ui.menu }),
    },
  ])
}

/** A pull request in a side card: the name of its repository and its number, to its page. */
function shortPull(ref, reason) {
  const [repo, num] = ref.split('#')
  return h(
    'a',
    {
      class: 'held-pull',
      href: pullHref(repo, Number(num)),
      'data-key': `held-${reason}-${ref}`,
      title: ref,
    },
    `${repo.split('/')[1]} #${num}`,
  )
}

/** What the Approved list says about pull requests that got comments and no approval. */
function heldPanel(held) {
  if (held === undefined || held.count === 0) return null
  const max = Math.max(0, ...held.reasons.map((r) => r.count))
  const more = held.reasonCount - held.reasons.length
  return h(
    'section',
    { class: 'card lbars lheld', 'aria-labelledby': 'held-h' },
    h(
      'h2',
      { id: 'held-h' },
      'Why not approved',
      h('span', { class: 'card-aside' }, plural(held.count, 'pull request', 'pull requests')),
    ),
    h(
      'ul',
      { class: 'held-rows' },
      held.reasons.map((r, at) =>
        h(
          'li',
          { class: 'held-row' },
          h('span', { class: 'held-s' }, r.sentence),
          h('span', { class: 'held-n' }, String(r.count)),
          valueBar(r.count, max, 'amber'),
          r.pulls.length === 0
            ? null
            : h(
                'span',
                { class: 'held-pulls quiet' },
                r.pulls.map((ref) => shortPull(ref, at)),
                r.count > r.pulls.length ? `and ${number(r.count - r.pulls.length)} more` : null,
              ),
        ),
      ),
    ),
    more > 0 || held.cut
      ? note(
          [
            more > 0 ? `and ${plural(more, 'more reason', 'more reasons')}.` : null,
            held.cut ? 'From the newest comments only.' : null,
          ]
            .filter((w) => w !== null)
            .join(' '),
        )
      : null,
  )
}

/** The newest row of each pull request: rows come newest first, and one reviewed twice counts once. */
function newestOfEach(rows) {
  const seen = new Set()
  return rows.filter((r) => {
    if (r.repo === null || r.number === null) return true
    const key = `${r.repo}#${r.number}`.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** What ends a pull request's place among the open ones, on the lists of what PRowlet did. */
const OVER = new Set(['merged', 'closed'])
const mustFix = (counts) => (counts?.blocker ?? 0) + (counts?.major ?? 0)
/** The ledger's words for a request that was taken back; one not confirmed or not found is not that. */
const TAKEN_BACK = 'Request taken back'

/**
 * The four figures over each list of what ended: first what is still going on, then what is over. They count the listed
 * pull requests, each once by its newest row. One PRowlet has not looked at again is open as far as anything says.
 */
const FINISHED_FIGURES = {
  approved: (doc, each, figure) => {
    const is = (word) => each.filter((r) => r.since?.word === word).length
    const back = is('approval withdrawn')
    const open = each.filter((r) => !OVER.has(r.since?.word)).length - back
    return [
      {
        label: 'Still open',
        value: figure(open),
        note: 'not seen merged or closed',
        good: open > 0,
      },
      { label: 'Merged', value: figure(is('merged')), note: 'since the approval' },
      { label: 'Taken back', value: figure(back), note: 'by PRowlet' },
      {
        label: 'Not approved',
        value: atLeast(doc.held?.count ?? 0, doc.held?.cut === true),
        note: 'got comments instead',
      },
    ]
  },
  comments: (doc, each, figure) => {
    const is = (word) => each.filter((r) => r.since?.word === word).length
    const approved = is('approved after the fix')
    const open = each.filter(
      (r) => !OVER.has(r.since?.word) && r.since?.word !== 'approved after the fix',
    )
    const fix = open.filter((r) => mustFix(r.counts) > 0).length
    return [
      { label: 'Still open', value: figure(open.length), note: 'not seen merged or closed' },
      { label: 'Merged', value: figure(is('merged')), note: 'since the comments' },
      {
        label: 'Approved since',
        value: figure(approved),
        note: 'after a fix',
        good: approved > 0,
      },
      {
        label: 'To fix first',
        value: figure(fix),
        note: 'with a blocker or a major',
        waits: fix > 0,
      },
    ]
  },
  requested: (doc, each, figure) => {
    const stands = each.filter((r) => r.request?.stands === true).length
    return [
      {
        label: 'Still asked',
        value: figure(stands),
        note: 'the request stands',
        waits: stands > 0,
      },
      {
        label: 'Merged',
        value: figure(each.filter((r) => r.since?.word === 'merged').length),
        note: 'since the request',
      },
      {
        label: 'Taken back',
        value: figure(each.filter((r) => r.request?.label === TAKEN_BACK).length),
        note: 'by PRowlet',
      },
      {
        label: 'Serious findings',
        value: figure(each.reduce((sum, r) => sum + mustFix(r.counts), 0)),
        note: 'blockers and majors',
      },
    ]
  },
}

/** The figures of a list that says nothing of what happened since: how much there is and what it took. */
function plainFigures(doc, each, figure) {
  return [
    { label: 'Reviews', value: number(doc.total), note: 'in the last 24 hours' },
    { label: 'Pull requests', value: figure(each.length), note: 'each counted once' },
    {
      label: 'Repositories',
      value: figure(distinct(doc.rows, (r) => r.repo)),
      note: 'with at least one',
    },
    usedFigure(doc),
  ]
}

/** What the listed reviews cost: a plus when it is at least that much, and a dash when no cost is known at all. */
function usedFigure(doc) {
  const costs = doc.rows.flatMap((r) => (typeof r.costUsd === 'number' ? [r.costUsd] : []))
  if (doc.rows.length > 0 && costs.length === 0)
    return { label: 'Used', value: '–', note: 'no cost was reported' }
  const unreported = costs.length < doc.rows.length || doc.rows.some((r) => r.costPartial === true)
  const why = unreported
    ? 'Claude did not report the cost of every step.'
    : doc.truncated
      ? 'only the listed reviews are counted.'
      : null
  return {
    label: 'Used',
    value: `${dollars(costs.reduce((sum, c) => sum + c, 0))}${why === null ? '' : '+'}`,
    note: 'at API prices, not a bill',
    title: why === null ? null : `At least this much: ${why}`,
  }
}

const finishedStrip = (list, doc) =>
  strip(
    (FINISHED_FIGURES[list] ?? plainFigures)(doc, newestOfEach(doc.rows), (count) =>
      atLeast(count, doc.truncated === true),
    ),
    'What became of these',
  )

/** The words of the Now column, the tone of each. */
const SINCE_TONE = {
  merged: 'violet',
  'approved since': 'green',
  'new commits': 'amber',
  'taken back': 'pink',
}

/** How far the ring of "What happened since" goes round: a circle of radius 40. */
const RING = 2 * Math.PI * 40

/** What the pull requests of the list did after PRowlet spoke, as a ring and its numbers. Null when no row says. */
function sinceCard(rows, total) {
  const entries = tally(rows, (r) => (r.since ? sinceWord(r.since) : null))
  if (entries.length === 0) return null
  const known = entries.reduce((sum, [, n]) => sum + n, 0)
  let from = 0
  const arcs = entries.map(([word, n]) => {
    const length = (n / known) * RING
    const arc = h('circle', {
      class: `arc tone-${SINCE_TONE[word] ?? 'grey'}`,
      cx: '50',
      cy: '50',
      r: '40',
      'stroke-dasharray': `${length.toFixed(1)} ${(RING - length).toFixed(1)}`,
      'stroke-dashoffset': (-from).toFixed(1),
    })
    from += length
    return arc
  })
  const foot = [
    known < rows.length ? `${number(rows.length - known)} not looked at again yet.` : null,
    countedOver(rows.length, total),
  ].filter((w) => w !== null)
  return h(
    'section',
    { class: 'card lsince' },
    h('h2', {}, 'What happened since'),
    h(
      'div',
      { class: 'lsince-row' },
      h(
        'svg',
        { class: 'ring', viewBox: '0 0 100 100', 'aria-hidden': 'true' },
        arcs,
        h('text', { x: '50', y: '57', 'text-anchor': 'middle' }, String(known)),
      ),
      h(
        'ul',
        {},
        entries.map(([word, n]) =>
          h(
            'li',
            {},
            h('span', { class: `dot tone-${SINCE_TONE[word] ?? 'grey'}`, 'aria-hidden': 'true' }),
            h('span', { class: 'lbar-l' }, word),
            h('span', { class: 'lbar-v' }, number(n)),
          ),
        ),
      ),
    ),
    foot.length === 0 ? null : note(foot.join(' ')),
  )
}

const FOUND_TONE = { blocker: 'pink', major: 'amber' }

/** The findings of the listed rows, counted by severity. */
function foundCard(rows, total) {
  const items = Object.keys(SEVERITY_WORDS).flatMap((severity) => {
    const value = rows.reduce((sum, r) => sum + (r.counts?.[severity] ?? 0), 0)
    return value > 0
      ? [{ label: SEVERITY_WORDS[severity], value, tone: FOUND_TONE[severity] ?? 'grey' }]
      : []
  })
  const all = items.reduce((sum, i) => sum + i.value, 0)
  return barsCard('Findings', number(all), items, countedOver(rows.length, total))
}

/** Of each list of what ended: the sentence beside its title, what an empty one says, and what it is. */
const FINISHED_TEXT = {
  approved: {
    says: 'Pull requests PRowlet approved in the last 24 hours.',
    empty: 'Nothing was approved in the last 24 hours.',
    about:
      'PRowlet approves on GitHub in your name, in the repositories where you turned approving on.',
  },
  comments: {
    says: 'Reviews PRowlet posted as comments in the last 24 hours.',
    empty: 'No review was posted in the last 24 hours.',
    about: 'A review posted as comments neither approves nor blocks the pull request.',
  },
  requested: {
    says: 'Pull requests PRowlet asked changes on in the last 24 hours.',
    empty: 'No changes were asked for in the last 24 hours.',
    about:
      'PRowlet asks for changes on GitHub in your name, in the repositories where you turned that on. It takes the request back once the author has fixed it.',
  },
  'no-findings': {
    says: 'Reviews of the last 24 hours that had nothing to say.',
    empty: 'No review came back empty in the last 24 hours.',
    about: 'When a review has nothing to say, PRowlet writes no draft and posts nothing.',
  },
  failed: {
    says: 'Reviews that did not finish in the last 24 hours.',
    empty: 'No review failed in the last 24 hours.',
    about: 'PRowlet tried these several times and gave up. Review again starts one over.',
  },
}

/** One of the lists of what ended in the last 24 hours, from `/api/lists/<name>`; `route.list` says which. */
export function finishedView(doc, now, ui = newListsUi(null), route = { list: 'comments' }) {
  const { title } = FINISHED_ROUTES[route.list]
  const words = FINISHED_TEXT[route.list]
  const rows = doc.rows
  return [
    heading(title, words.says),
    finishedStrip(route.list, doc),
    columns(
      listCard(
        title,
        `finished-${route.list}-${ui.repo ?? 'all'}`,
        h('div', { class: 'ltools' }, finishedTabs(route.list, doc.outcomes)),
        rows.length === 0
          ? emptyList(words.empty)
          : listTable(title, finishedColumns(rows, now, ui), [{ rows }], { rowClass: 'frow' }),
        compact([doc.truncated ? cutLine(rows.length, doc.total, 'newest') : null]),
      ),
      compact([
        rows.length === 0 ? wordsCard('About this list', h('p', {}, words.about)) : null,
        sinceCard(rows, doc.total),
        foundCard(rows, doc.total),
        route.list === 'approved' ? heldPanel(doc.held) : null,
        byRepository(rows, doc.total),
      ]),
    ),
  ]
}

const BACKLOG_INTRO =
  'These pull requests were open before PRowlet first started, so it did not start on them by itself. Review now puts one in line.'

/** How long the backlog's rows have waited, in weeks. */
const WEEKS = [
  ['Under a week', 7],
  ['1 to 2 weeks', 14],
  ['2 to 3 weeks', 21],
  ['3 to 4 weeks', 28],
  ['Older', Infinity],
]
const DAY_MS = 24 * 60 * 60 * 1000

function waitedCard(rows, total, now) {
  const weekOf = (row) =>
    WEEKS.find(([, days]) => now - Date.parse(row.at) < days * DAY_MS)?.[0] ?? 'Older'
  const counts = new Map(tally(rows, weekOf))
  return barsCard(
    'How long they have been here',
    null,
    WEEKS.flatMap(([label]) =>
      counts.has(label)
        ? [{ label, value: counts.get(label), tone: label === 'Older' ? 'amber' : 'grey' }]
        : [],
    ),
    countedOver(rows.length, total),
  )
}

const backlogColumns = (now, ui) => [
  nameColumn(),
  {
    key: 'why',
    head: 'Why it is here',
    of: (row) => h('span', { class: 'bwhy quiet', title: row.why }, named('Why: '), row.why),
  },
  {
    key: 'wait',
    head: 'Here for',
    of: (row) => ageOf(row, now, 'Here for ', `In the backlog since ${absoluteTime(row.at)}`),
  },
  {
    key: 'go',
    head: 'Actions',
    hidden: true,
    of: (row) => [
      pullActions(
        row.repo,
        row.number,
        { review: `review-${row.id}` },
        {
          dismiss: false,
          backlog: row.why.startsWith('Found later') ? BACKLOG_LATER_ORIGIN : BACKLOG_ORIGIN,
        },
      ),
      rowMenu(row.repo, row.number, row.id, { menu: ui.menu, linkOnly: true }),
    ],
  },
]

/** The Backlog list, from `/api/lists/backlog`: what PRowlet held back at the first start, oldest first. */
export function backlogView(doc, now, ui = newListsUi(null), health = null) {
  const hold = health === null ? null : holdWords(health)
  const rows = visibleRows(doc, ui)
  const repos = reposIn(doc)
  return compact([
    heading('Backlog', 'Not reviewed yet. PRowlet starts one when you ask.'),
    strip(
      [
        { label: 'In the backlog', value: number(doc.total), note: 'not reviewed' },
        {
          label: 'Repositories',
          value: atLeast(repos.length, doc.rows.length < doc.total),
          note: 'with at least one',
        },
        {
          label: 'Authors',
          value: atLeast(
            distinct(doc.rows, (r) => r.author),
            doc.rows.length < doc.total,
          ),
          note: 'who asked for your review',
        },
        { label: 'Here longest', value: longestWait(doc.rows, now), note: 'in the backlog' },
      ],
      'The backlog',
    ),
    hold === null ? null : banner({ title: hold, text: 'Nothing starts until that changes.' }),
    columns(
      listCard(
        'Backlog',
        `backlog-${ui.repo ?? 'all'}`,
        repos.length === 0
          ? null
          : h(
              'div',
              { class: 'ltools' },
              chipRow(
                'Filter by repository',
                chip('All repositories', doc.total, 'repo:', ui.repo === null),
                repoChips({ repos }, ui),
              ),
            ),
        rows.length === 0
          ? emptyList('Nothing is in the backlog.')
          : listTable('Backlog', backlogColumns(now, ui), [{ rows }], { rowClass: 'brow' }),
        compact([cutLine(doc.rows.length, doc.total, 'oldest')]),
      ),
      compact([
        wordsCard('What the backlog is', h('p', {}, BACKLOG_INTRO)),
        waitedCard(doc.rows, doc.total, now),
        byRepository(doc.rows, doc.total),
      ]),
    ),
  ])
}
