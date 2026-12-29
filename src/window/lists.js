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
  githubUrl,
  GROUP_TITLES,
  h,
  HOME_GROUPS,
  kindTag,
  LIST_HREF,
  marker,
  number,
  OLDER_NOT_SHOWN,
  plural,
  pullActions,
  pullHref,
  pullLabel,
  pullName,
  repoName,
  SEVERITY_MARKER,
  severityParts,
  shownKind,
  holdWords,
} from './render.js'
import { icon } from './icons.js'
import { banner, columns, findingsMark, pageHead, valueBar, emptyList } from './parts.js'
import { compactDuration, GROUP_MARKER, rowAge, rowMenu, titleOf } from './home.js'

const SEVERITY_WORDS = {
  blocker: 'Blocker',
  major: 'Major',
  minor: 'Minor',
  nit: 'Nit',
  question: 'Question',
}

const FINISHED_INTRO = {
  approved:
    'PRowlet approved these on GitHub, on the repositories where you turned approving on. Nothing here waits on you.',
  comments: 'PRowlet posted a Comment review on each of these. Nothing here waits on you.',
  requested:
    'PRowlet requested changes on each of these, on the repositories where you turned requesting on. Each row says whether its request stands or was taken back. Nothing here waits on you.',
  'no-findings':
    'These reviews found nothing to say, so PRowlet wrote no draft and posted nothing. Nothing here waits on you.',
  failed: 'These reviews did not finish: PRowlet gave up after its attempts ran out.',
}

/** The words of the keys the group page answers to. */
export const GROUP_KEYS_HINT =
  'Keys: j and k (or the arrows) move the selection, Enter opens the selected pull request.'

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
    // the author chosen on People; null for all
    author: null,
    pinned: repo !== null,
    selected: null,
    menu: null,
    folded: [],
  }
}

const isGroupChip = (value) =>
  value === 'all' || value === 'draft' || value === 'call' || HOME_GROUPS.includes(value)

/**
 * The state after a chip is pressed. `value` is `group:<chip>`, `repo:<owner/name>` or `author:<login>`; a repository or
 * author the page does not list, or anything else, changes nothing. Pressing the one already chosen chooses all again.
 */
export function chooseChip(ui, value, doc) {
  if (typeof value !== 'string') return ui
  const at = value.indexOf(':')
  const kind = value.slice(0, at)
  const name = value.slice(at + 1)
  if (kind === 'group' && isGroupChip(name)) return ui.group === name ? ui : { ...ui, group: name }
  if (kind === 'repo' && name === '') return ui.repo === null ? ui : { ...ui, repo: null }
  if (kind === 'author') {
    if (name !== '' && !doc.authors.some((a) => a.author === name)) return ui
    const author = name === '' || ui.author === name ? null : name
    return author === ui.author ? ui : { ...ui, author }
  }
  if (kind === 'repo' && doc.repos.some((r) => r.repo === name))
    return { ...ui, repo: ui.repo === name ? null : name }
  return ui
}

/**
 * The state with a chosen repository or group dropped when the document no longer lists it (its last item left): the
 * chip would otherwise be gone and the list empty with no way to see why. Finished lists have no chips; `ui` stays.
 */
export function settleUi(ui, doc) {
  if (Array.isArray(doc.authors))
    return ui.author !== null && !doc.authors.some((a) => a.author === ui.author)
      ? { ...ui, author: null }
      : ui
  if (!Array.isArray(doc.repos)) return ui
  const repo =
    ui.repo !== null && ui.pinned !== true && !doc.repos.some((r) => r.repo === ui.repo)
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

/** A screen's title with its count, and one sentence on what it holds. */
const heading = (text, count, tone, says = null, back = null) =>
  pageHead([text, ' ', h('span', { class: `lh-n ${tone}` }, count)], says, {
    back,
    extra: 'lists-head',
  })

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
  const owners = new Set(listed.map((r) => r.repo.split('/')[0]))
  const owner = owners.size === 1 ? [...owners][0] : null
  return listed.map((r) =>
    chip(
      owner === null ? r.repo : r.repo.slice(owner.length + 1),
      r.count,
      `repo:${r.repo}`,
      ui.repo === r.repo,
    ),
  )
}

const OUTSIDE_CLEARS =
  'It clears when the file is changed and a review sees it fixed, or when the maintainer dismisses it.'

const where = (finding) => {
  if (finding.line !== null) return `${finding.file}:${finding.line}`
  if (finding.outside === undefined) return finding.file
  if (finding.outside.exists) return `Not in the changed files: ${finding.file}`
  return finding.outside.folder
    ? `A folder, not a file: ${finding.file}`
    : `No such file at this commit: ${finding.file}`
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
const nameColumn = ({ author = true } = {}) => ({
  key: 'pr',
  head: 'Pull request',
  of: (row) => [
    h('span', { class: 'ttl cut', title: titleOf(row) }, titleOf(row)),
    h(
      'span',
      { class: 'row-sub' },
      pullName(row.repo, row.number, `ref-${row.id}`),
      author && typeof row.author === 'string'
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
 * `scroll` names the rows' scroller, so a redraw keeps its place.
 */
const listCard = (label, scroll, tools, body, notes = []) =>
  h(
    'section',
    { class: 'card lcard', 'aria-label': label },
    tools,
    h('div', { class: 'lscroll', 'data-scroll': scroll }, body),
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
          h('span', { class: 'lbar-l cut', title: i.label }, i.label),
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

/** What a side card counted over, when the list holds fewer rows than there are. */
const countedOver = (shown, total) =>
  shown < total ? `Counted over the ${number(shown)} listed, of ${number(total)}.` : null

/** The first lines of a count, saying how many more there are. */
function topBars(title, entries, foot = null, tone = 'grey') {
  const more = entries.length - SIDE_LINES
  return barsCard(
    title,
    null,
    entries.slice(0, SIDE_LINES).map(([label, value]) => ({ label, value, tone })),
    [more > 0 ? `and ${number(more)} more.` : null, foot].filter((w) => w !== null).join(' ') ||
      null,
  )
}

const byRepository = (rows, total) =>
  topBars(
    'By repository',
    tally(rows, (r) => r.repo),
    countedOver(rows.length, total),
  )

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

/** The columns of what waits on the owner; `author` is left out where the rows stand under their author. */
const waitingColumns = (now, ui, { author = true } = {}) => [
  nameColumn({ author }),
  {
    key: 'what',
    head: 'The worst finding, or why',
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

const cutLine = (shown, total) => (shown < total ? note(`Showing ${shown} of ${total}.`) : null)

const OLDEST_LOOKED = 'Older items are not shown: only the newest 1000 are looked at.'

/** One group of Needs you as a body of the table: its heading row, and its rows unless folded. */
function groupBody(key, rows, count, now, ui) {
  const name = GROUP_TITLES[key]
  const folded = isFolded(ui, key)
  const first = rows[0]
  const oldest = first === undefined ? null : compactDuration(now - Date.parse(first.at))
  return {
    attrs: { class: 'lgroup', 'aria-labelledby': `lg-${key}` },
    head: [
      marker(GROUP_MARKER[key]),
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
        'Open group',
        h('span', { class: 'sr' }, `: ${name}`),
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

/**
 * The number in the heading: what the chosen chips leave. The count of a chosen repository or group is the true one;
 * both together are counted from the rows the page holds (a plus when the document holds fewer rows than items).
 */
function filteredTotal(doc, ui, rows) {
  const cut = doc.truncated ? '+' : ''
  if (ui.repo === null && ui.group === 'all') return `${number(doc.total)}${cut}`
  if (ui.repo !== null && ui.group === 'all') {
    const own = doc.repos.find((r) => r.repo === ui.repo)
    return number(own === undefined ? 0 : own.count)
  }
  if (ui.repo === null) {
    if (ui.group === 'draft') return number(doc.drafts)
    if (ui.group === 'call') return number(doc.yourCall)
    const own = doc.groups.find((g) => g.key === ui.group)
    return number(own === undefined ? 0 : own.count)
  }
  return `${number(rows.length)}${doc.rows.length < doc.total ? '+' : ''}`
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
    'Two kinds',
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
    h('p', { class: 'quiet' }, 'Nothing here was posted or approved.'),
  )

/** The longest waiting of the rows, each with a bar for how long. */
function waitingCard(rows, total, now) {
  const oldest = [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return barsCard(
    'Waiting',
    'oldest first',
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

/** The Needs you screen from `/api/lists/needs-you`: chips, then the drafts and the calls, each by group. */
export function needsYouView(doc, now, ui = newListsUi(null)) {
  const rows = filterRows(doc.rows, ui)
  const counts = groupChipCounts(doc, ui)
  const title = heading(
    'Needs you',
    filteredTotal(doc, ui, rows),
    'amber',
    doc.total === 0 ? null : introWords(doc, ui),
  )
  if (doc.total === 0)
    return compact([
      title,
      showingLine(ui),
      h(
        'section',
        { class: 'card lcard' },
        emptyList(
          ui.repo === null
            ? 'Nothing needs you right now.'
            : `Nothing needs you in ${ui.repo} right now.`,
          null,
          'watching',
        ),
      ),
    ])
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
      'Filter by group',
      doc.groups.map((g) =>
        chip(GROUP_TITLES[g.key], counts.groups[g.key], `group:${g.key}`, ui.group === g.key),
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
    columns(
      listCard(
        'Waiting on you',
        'needs',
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
          ui.repo === null && ui.group === 'all' ? null : 'Over every waiting pull request.',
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
      h('span', { class: 'mono pf-where' }, where(finding)),
    ),
    h('p', { class: 'pf-title' }, finding.title),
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
      { class: 'pv-body', 'data-scroll': 'preview' },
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
  const cut = doc.truncated ? '+' : ''
  const title = heading(name, `${number(doc.total)}${cut}`, GROUP_MARKER[doc.group], null, {
    href: LIST_HREF.needs,
    words: 'Needs you',
  })
  if (doc.total === 0)
    return [
      title,
      h(
        'section',
        { class: 'card lcard' },
        emptyList('Nothing in this group right now.', null, 'watching'),
      ),
    ]
  return [
    title,
    h(
      'div',
      { class: 'ltools lbare' },
      chipRow(
        'Filter by repository',
        chip('All repositories', doc.total, 'repo:', ui.repo === null),
        repoChips(doc, ui),
      ),
    ),
    h(
      'div',
      { class: 'split' },
      h(
        'section',
        { class: 'gcol', 'aria-label': name },
        note(
          doc.part === 'draft'
            ? 'The worst finding decides the group. Oldest first.'
            : 'Oldest first.',
        ),
        h(
          'div',
          { class: 'lscroll', 'data-scroll': 'group' },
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
      ),
      previewPanel(on, now),
    ),
  ]
}

function finishedTabs(current, outcomes) {
  return h(
    'nav',
    { class: 'ftabs track-tabs', 'aria-label': 'Lists of the last 24 hours' },
    Object.entries(FINISHED_ROUTES)
      .filter(
        ([name, list]) =>
          name === current || list.outcome !== 'requested' || outcomes.requested > 0,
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
          marker(list.tone),
          h('span', { class: 'ltab-name' }, list.title),
          h('span', { class: 'ltab-n' }, String(outcomes[list.outcome])),
        ),
      ),
  )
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
            ? 'Requested changes'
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
    row.why === null ? null : h('span', { class: 'sub cut', title: row.why }, row.why),
    row.request === undefined || row.request === null
      ? null
      : h('span', { class: 'sub cut', title: row.request.detail }, row.request.label),
    againTag(row.review),
  )
}

/** What happened to the pull request since PRowlet spoke, as the head-move pass last read it; a dash when it never has. */
function nowCell(row) {
  const since = row.since
  if (since === null || since === undefined) {
    return h(
      'span',
      { class: 'now cut quiet', title: 'PRowlet has not read this pull request since it spoke.' },
      h('span', { class: 'sr' }, 'Now: '),
      '–',
    )
  }
  const title =
    since.asOf === null
      ? "From PRowlet's own records of its reviews of this pull request."
      : `As PRowlet last read it, ${absoluteTime(since.asOf)}`
  return h(
    'span',
    {
      class: `now cut now-${since.word.replaceAll(' ', '-')}`,
      title,
    },
    h('span', { class: 'sr' }, 'Now: '),
    since.word,
  )
}

/** What a review cost; a plus and the words say that a run reported none, so it is at least this much. */
function costCell(row) {
  if (typeof row.costUsd !== 'number') return null
  const partial = row.costPartial === true
  return h(
    'span',
    { title: partial ? 'At least this much: a run reported no cost.' : null },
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
          ? h('span', {}, named('Took '), compactDuration(row.tookMs))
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

/** What the Approved list says about pull requests that passed review and were not approved. */
function heldPanel(held) {
  if (held === undefined || held.count === 0) return null
  const max = Math.max(0, ...held.reasons.map((r) => r.count))
  return h(
    'section',
    { class: 'card lbars lheld', 'aria-labelledby': 'held-h' },
    h(
      'h2',
      { id: 'held-h' },
      'Kept from approval',
      h('span', { class: 'card-aside' }, String(held.count)),
    ),
    h(
      'p',
      { class: 'quiet' },
      held.cut
        ? 'These got a Comment review but no approval, among the newest Comment reviews.'
        : 'These got a Comment review but no approval.',
    ),
    h(
      'ul',
      { class: 'held-rows' },
      held.reasons.map((r) =>
        h(
          'li',
          { class: 'held-row' },
          h(
            'span',
            { class: 'held-s' },
            r.sentence,
            Array.isArray(r.pulls) && r.pulls.length > 0
              ? h('span', { class: 'quiet' }, ` ${r.pulls.join(', ')}`)
              : null,
          ),
          h('span', { class: 'held-n' }, String(r.count)),
          valueBar(r.count, max, 'amber'),
        ),
      ),
    ),
    held.reasonCount > held.reasons.length
      ? h(
          'p',
          { class: 'quiet' },
          `and ${plural(held.reasonCount - held.reasons.length, 'more reason', 'more reasons')}`,
        )
      : null,
  )
}

/** "as of 2 h ago": how old the oldest read behind a count is. */
function asOfWords(iso, now) {
  const age = rowAge(now - Date.parse(iso))
  return age === 'now' ? 'as of now' : `as of ${age} ago`
}

/** The Approved list's tiles: what became of the listed pull requests' approvals, and how many were kept from approval. */
function sinceTiles(doc, now) {
  if (doc.tiles === undefined) return null
  const kept = doc.held === undefined ? 0 : doc.held.count
  const tile = (label, value, line, tone = '') =>
    h(
      'li',
      { class: 'strip-cell kpi', 'data-key': `tile-${label.toLowerCase()}` },
      h('p', { class: 'strip-label kpi-l' }, label),
      h('p', { class: `strip-value kpi-v ${tone}`.trim() }, number(value)),
      h('p', { class: 'strip-note kpi-s' }, line),
    )
  return h(
    'ul',
    { class: 'card strip since-tiles', 'aria-label': 'What became of these approvals' },
    tile(
      'Standing',
      doc.tiles.standing,
      doc.tiles.standingAsOf === null
        ? 'approval still stands'
        : `approval still stands, ${asOfWords(doc.tiles.standingAsOf, now)}`,
      'good',
    ),
    tile('Merged', doc.tiles.merged, 'merged since'),
    tile('Withdrawn', doc.tiles.withdrawn, 'approval taken back'),
    tile('Kept', kept, 'kept from approval'),
  )
}

/** The words of the Now column, the tone of each. */
const SINCE_TONE = {
  merged: 'violet',
  'approved after the fix': 'green',
  'new commits since': 'amber',
  'approval withdrawn': 'pink',
}

/** How far the ring of "What happened since" goes round: a circle of radius 40. */
const RING = 2 * Math.PI * 40

/** What the pull requests of the list did after PRowlet spoke, as a ring and its numbers. Null when no row says. */
function sinceCard(rows, total) {
  const entries = tally(rows, (r) => r.since?.word)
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
    known < rows.length ? `${number(rows.length - known)} not read since.` : null,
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
  return barsCard(
    'What they found',
    plural(all, 'finding', 'findings'),
    items,
    countedOver(rows.length, total),
  )
}

/** The sentence beside the title of each list of what ended. */
const FINISHED_SAYS = {
  approved: 'PRowlet approved these on GitHub. Nothing here waits on you.',
  comments: 'Comment reviews of the last 24 hours. Nothing here waits on you.',
  requested: 'PRowlet requested changes on these. Nothing here waits on you.',
  'no-findings': 'Reviews that found nothing. Nothing here waits on you.',
  failed: 'These reviews did not finish.',
}

/** One of the lists of what ended in the last 24 hours, from `/api/lists/<name>`; `route.list` says which. */
export function finishedView(doc, now, ui = newListsUi(null), route = { list: 'comments' }) {
  const { title, tone } = FINISHED_ROUTES[route.list]
  const rows = doc.rows
  const body =
    rows.length === 0
      ? emptyList('Nothing finished in the last 24 hours.', null, 'watching')
      : listTable(title, finishedColumns(rows, now, ui), [{ rows }], { rowClass: 'frow' })
  return compact([
    heading(title, number(doc.total), tone, FINISHED_SAYS[route.list]),
    sinceTiles(doc, now),
    columns(
      listCard(
        title,
        `finished-${route.list}`,
        h('div', { class: 'ltools' }, finishedTabs(route.list, doc.outcomes)),
        body,
        compact([
          doc.truncated
            ? note(`${OLDER_NOT_SHOWN} Showing the newest ${rows.length} of ${doc.total}.`)
            : null,
          note(FINISHED_INTRO[route.list]),
        ]),
      ),
      compact([
        route.list === 'approved' ? heldPanel(doc.held) : null,
        sinceCard(rows, doc.total),
        foundCard(rows, doc.total),
        byRepository(rows, doc.total),
      ]),
    ),
  ])
}

const BACKLOG_INTRO =
  'These pull requests were already waiting for your review when PRowlet first started. PRowlet does not review them on its own; Review now puts one in the queue.'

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
    'How long they have waited',
    null,
    WEEKS.flatMap(([label]) =>
      counts.has(label)
        ? [{ label, value: counts.get(label), tone: label === 'Older' ? 'amber' : 'grey' }]
        : [],
    ),
    countedOver(rows.length, total),
  )
}

/** The square way to GitHub beside a row's own button. */
function githubIcon(repo, num, key) {
  const href = githubUrl(repo, num)
  if (href === null) return null
  const words = `Open in GitHub (${repo} number ${num}, opens in a new window)`
  return h(
    'a',
    {
      class: 'pbtn icon-only',
      href,
      target: '_blank',
      'aria-label': words,
      title: words,
      'data-key': key,
    },
    icon('external'),
  )
}

const backlogColumns = (now) => [
  nameColumn(),
  {
    key: 'why',
    head: 'Why it is here',
    of: (row) => h('span', { class: 'bwhy quiet', title: row.why }, named('Why: '), row.why),
  },
  {
    key: 'wait',
    head: 'Waiting',
    of: (row) => ageOf(row, now, 'Waiting ', `Held back ${absoluteTime(row.at)}`),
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
      githubIcon(row.repo, row.number, `gh-${row.id}`),
    ],
  },
]

/** The Backlog list, from `/api/lists/backlog`: what PRowlet held back at the first start, oldest first. */
export function backlogView(doc, now, _ui = newListsUi(null), health = null) {
  const hold = health === null ? null : holdWords(health)
  const rows = doc.rows
  const title = heading(
    'Backlog',
    number(doc.total),
    'grey',
    'Not reviewed yet. PRowlet reviews one when you ask for it.',
  )
  const held =
    hold === null ? null : banner({ title: hold, text: 'Nothing starts until that changes.' })
  const about = wordsCard('What the backlog is', h('p', {}, BACKLOG_INTRO))
  return compact([
    title,
    held,
    columns(
      listCard(
        'Backlog',
        'backlog',
        null,
        rows.length === 0
          ? emptyList('Nothing is in the backlog.', null, 'watching')
          : listTable('Backlog', backlogColumns(now), [{ rows }], { rowClass: 'brow' }),
        compact([
          doc.truncated
            ? note(
                `Showing the oldest ${number(rows.length)} of ${number(doc.total)}. Review the oldest ones to see the rest.`,
              )
            : null,
        ]),
      ),
      compact([about, waitedCard(rows, doc.total, now), byRepository(rows, doc.total)]),
    ),
  ])
}

/** The most authors with a chip of their own; every author keeps a group below. */
const AUTHOR_CHIPS = 30

const authorName = (author) => author ?? 'Author not recorded'

const botsLink = () => h('a', { href: LIST_HREF.bots, 'data-key': 'to-bots' }, 'Bots')

function authorBody(group, at, now) {
  const name = authorName(group.author)
  const oldest = group.rows[0]
  const rest = group.count - group.rows.length
  return {
    attrs: { class: 'lgroup agroup', 'aria-labelledby': `la-${at}` },
    head: [
      h('h2', { id: `la-${at}`, class: 'lgroup-name cut', title: name }, name),
      h('span', { class: 'grp-n' }, number(group.count)),
      oldest === undefined
        ? null
        : h(
            'span',
            { class: 'grp-meta cut' },
            `oldest ${compactDuration(now - Date.parse(oldest.at))}`,
          ),
      rest > 0
        ? h(
            'span',
            { class: 'agroup-more quiet' },
            `${number(rest)} more, shown as the ones above are dealt with.`,
          )
        : null,
    ],
    rows: group.rows,
  }
}

function authorChips(doc, ui) {
  const named = doc.authors.filter((a) => a.author !== null)
  const shown = named.filter((a, i) => i < AUTHOR_CHIPS || a.author === ui.author)
  if (shown.length === 0) return null
  return h(
    'div',
    { class: 'chips', role: 'group', 'aria-label': 'Filter by author' },
    chip('All authors', doc.total, 'author:', ui.author === null),
    shown.map((a) =>
      chip(a.author, a.count, `author:${a.author}`, ui.author === a.author, 'chip-author'),
    ),
    named.length > shown.length
      ? h('span', { class: 'quiet' }, `and ${number(named.length - shown.length)} more below`)
      : null,
  )
}

/** People and Bots are one screen in two parts. */
const peopleTabs = (current, count) =>
  h(
    'nav',
    { class: 'ftabs track-tabs', 'aria-label': 'People and bots' },
    [
      ['People', LIST_HREF.people, 'to-people'],
      ['Bots', LIST_HREF.bots, 'to-bots'],
    ].map(([label, href, key]) =>
      h(
        'a',
        {
          class: 'track-tab',
          href,
          'data-key': key,
          'aria-current': label === current ? 'page' : null,
        },
        h('span', {}, label),
        label === current ? h('span', { class: 'ltab-n' }, String(count)) : null,
      ),
    ),
  )

const PEOPLE_SAYS = 'The pull requests that need you, by who wrote them: the most waiting first.'

/** The People screen from `/api/lists/people`: what needs you, a group per author. */
export function peopleView(doc, now, ui = newListsUi(null)) {
  const chosen = doc.authors.find((a) => a.author !== null && a.author === ui.author)
  const groups = chosen === undefined ? doc.authors : [chosen]
  const total = chosen === undefined ? doc.total : chosen.count
  const listed = doc.authors.reduce((sum, a) => sum + a.rows.length, 0)
  const title = heading(
    'People',
    `${number(total)}${doc.truncated ? '+' : ''}`,
    'amber',
    doc.total === 0 ? null : PEOPLE_SAYS,
  )
  const showing =
    chosen === undefined
      ? null
      : h(
          'p',
          { class: 'showing' },
          `Showing ${chosen.author} · `,
          h(
            'button',
            { type: 'button', class: 'lquiet', 'data-chip': 'author:', 'data-key': 'show-all' },
            'Show all',
          ),
        )
  if (doc.total === 0)
    return [
      title,
      h(
        'section',
        { class: 'card lcard', 'aria-label': 'Pull requests by author' },
        h('div', { class: 'ltools' }, peopleTabs('People', 0)),
        emptyList('Nothing needs you right now.', null, 'watching'),
        note(
          'A pull request that needs you is listed here under its author. PRowlet does not review pull requests opened by bots: see ',
          botsLink(),
          '.',
        ),
      ),
    ]
  const named = doc.authors.filter((a) => a.author !== null)
  return [
    title,
    columns(
      listCard(
        'Pull requests by author',
        'people',
        h(
          'div',
          { class: 'ltools' },
          peopleTabs('People', doc.total),
          authorChips(doc, ui),
          showing,
        ),
        listTable(
          'Pull requests by author',
          waitingColumns(now, ui, { author: false }),
          groups.map((group, at) => authorBody(group, at, now)),
        ),
        compact([
          listed < doc.total
            ? note(
                `Only the ${number(listed)} that have waited longest are listed. The counts are of all of them.`,
              )
            : null,
          doc.truncated ? note(OLDEST_LOOKED) : null,
          note('Pull requests from bots are not reviewed, so none are here: see ', botsLink(), '.'),
        ]),
      ),
      compact([
        topBars(
          'Waiting per author',
          named.map((a) => [a.author, a.count]),
          null,
          'amber',
        ),
        barsCard(
          'Oldest one of each',
          null,
          named
            .filter((a) => a.rows.length > 0)
            .slice(0, SIDE_LINES)
            .map((a) => ({
              label: a.author,
              value: Math.max(1, now - Date.parse(a.rows[0].at)),
              words: rowAge(now - Date.parse(a.rows[0].at)),
            })),
        ),
        twoKinds(),
      ]),
    ),
  ]
}

/** A pull request PRowlet has no page for, so its name goes to GitHub. */
function githubName(repo, num) {
  const label = `${repo}#${num}`
  return h(
    'a',
    {
      class: 'repo',
      href: githubUrl(repo, num),
      target: '_blank',
      title: `${label} (opens GitHub in a new window)`,
      'data-key': `bot-${label}`,
      'data-keep': label.length - label.indexOf('/'),
    },
    repoName(repo),
    h('span', { class: 'rnum' }, `#${num}`),
  )
}

const botColumns = (now) => [
  { key: 'pr', head: 'Pull request', of: (row) => githubName(row.repo, row.number) },
  {
    key: 'why',
    head: 'Why it is left alone',
    of: (row) => h('span', { class: 'quiet bot-why' }, `Not reviewed: ${row.why}`),
  },
  {
    key: 'wait',
    head: 'Last read',
    of: (row) => ageOf(row, now, 'Last read ', `Last read ${absoluteTime(row.at)}`),
  },
]

/** The Bots screen from `/api/lists/bots`: the pull requests from bots that asked for your review. */
export function botsView(doc, now) {
  const days = `the past ${plural(doc.days, 'day', 'days')}`
  const card = listCard(
    'Bots',
    'bots',
    h('div', { class: 'ltools' }, peopleTabs('Bots', doc.total)),
    doc.total === 0
      ? emptyList(
          `No pull request from a bot in the repositories PRowlet watches has asked for your review in ${days}. One that does is listed here; review it on GitHub.`,
          null,
          'watching',
        )
      : listTable('Bots', botColumns(now), [{ rows: doc.rows }], { rowClass: 'botrow' }),
    compact([
      doc.truncated
        ? note(`Showing the newest ${number(doc.rows.length)} of ${number(doc.total)}.`)
        : null,
    ]),
  )
  return [
    heading('Bots', number(doc.total), 'grey', 'PRowlet does not review these.'),
    columns(
      card,
      compact([
        wordsCard(
          'What is listed',
          h(
            'p',
            {},
            `Pull requests from bots that asked for your review and that PRowlet last read in ${days}. Some may be merged or closed by now.`,
          ),
        ),
        byRepository(doc.rows, doc.total),
      ]),
    ),
  ]
}
