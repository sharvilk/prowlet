// The list screens: Needs you, one group of it with a preview of the selected pull request, and the lists of what
// ended in the last 24 hours (Commented, Approved, No findings, Failed). Every row comes from the list endpoints
// (`/api/lists/...`), which read PRowlet's own records; a column the records cannot fill is left out. The shared helpers
// and the frame are in render.js, the row menu and the age words in home.js.
import {
  againTag,
  BACKLOG_LATER_ORIGIN,
  BACKLOG_ORIGIN,
  compact,
  mascot,
  absoluteTime,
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

const heading = (text, count, tone) =>
  h(
    'h1',
    { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'lh' },
    text,
    ' ',
    h('span', { class: `lh-n ${tone}` }, count),
  )

function chip(label, count, value, on, kind = null) {
  return h(
    'button',
    {
      type: 'button',
      class: ['chip', kind, on ? 'on' : null].filter((c) => c !== null).join(' '),
      title: kind === null ? null : label,
      'data-chip': value,
      'data-key': `chip-${value}`,
      'aria-pressed': on ? 'true' : 'false',
    },
    h('span', { class: 'chip-l' }, label),
    h('span', { class: 'chip-n' }, String(count)),
  )
}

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

/** The line under a title: the worst finding of a draft (severity, its title and where), or the reason the item needs you. */
function subLine(row) {
  if (row.top !== null)
    return h(
      'span',
      { class: 'sub cut', title: `${row.top.title} ${where(row.top)}` },
      marker(severityMarker(row.top.severity)),
      `${row.top.title} `,
      h('span', { class: 'mono' }, where(row.top)),
    )
  const text = row.why ?? findingWords(row.counts)
  return text === null ? null : h('span', { class: 'sub cut', title: text }, text)
}

/** One waiting pull request; `byAuthor` leaves the author out of a row already listed under it. */
function waitingRow(row, now, ui, byAuthor = false) {
  const age = Date.parse(row.at)
  return h(
    'li',
    { class: 'lrow' },
    pullName(row.repo, row.number, `ref-${row.id}`),
    h(
      'span',
      { class: 'lmain' },
      h('span', { class: 'cut ttl', title: titleOf(row) }, titleOf(row)),
      subLine(row),
      againTag(row.review),
    ),
    byAuthor ? null : h('span', { class: 'who cut' }, row.author ?? ''),
    h('time', { class: 'when', datetime: row.at, title: absoluteTime(row.at) }, rowAge(now - age)),
    rowMenu(row.repo, row.number, row.id, { dismiss: true, menu: ui.menu }),
  )
}

const cutLine = (shown, total) =>
  shown < total ? h('p', { class: 'panel-text quiet' }, `Showing ${shown} of ${total}.`) : null

function groupSection(key, rows, count, now, ui) {
  const name = GROUP_TITLES[key]
  const folded = isFolded(ui, key)
  const first = rows[0]
  const oldest = first === undefined ? null : compactDuration(now - Date.parse(first.at))
  return h(
    'section',
    { class: 'lgroup', 'aria-labelledby': `lg-${key}` },
    h(
      'div',
      { class: 'lgroup-h' },
      marker(GROUP_MARKER[key]),
      h('h3', { id: `lg-${key}`, class: 'lgroup-name' }, name),
      h('span', { class: 'grp-n' }, String(count)),
      oldest === null ? null : h('span', { class: 'grp-meta cut' }, `oldest ${oldest}`),
      h(
        'button',
        {
          type: 'button',
          class: 'btn small',
          'data-fold': key,
          'data-key': `fold-${key}`,
          'aria-expanded': folded ? 'false' : 'true',
        },
        folded ? 'Show' : 'Hide',
        h('span', { class: 'sr' }, `: ${name}`),
      ),
      h(
        'a',
        { class: 'btn small', href: `#/needs-you/${key}`, 'data-key': `open-${key}` },
        'Open group',
        h('span', { class: 'sr' }, `: ${name}`),
      ),
    ),
    folded
      ? null
      : h(
          'ul',
          { class: 'lrows', 'aria-label': name },
          rows.map((r) => waitingRow(r, now, ui)),
        ),
  )
}

function partPanel(part, doc, rows, now, ui) {
  const groups = HOME_GROUPS.filter((key) =>
    doc.groups.some((g) => g.key === key && g.part === part),
  )
  const sections = groups.flatMap((key) => {
    const mine = rows.filter((r) => r.group === key)
    if (mine.length === 0) return []
    // With a repository chosen the count is of that repository's rows, so it agrees with the rows under it; a plus
    // says the page holds fewer rows than there are items.
    const count =
      ui.repo === null
        ? doc.groups.find((g) => g.key === key).count
        : `${number(mine.length)}${doc.rows.length < doc.total ? '+' : ''}`
    return [groupSection(key, mine, count, now, ui)]
  })
  if (sections.length === 0) return null
  const draft = part === 'draft'
  return h(
    'section',
    { class: 'panel lpanel', 'aria-labelledby': `lp-${part}` },
    h(
      'h2',
      { id: `lp-${part}`, class: 'ph' },
      marker(draft ? 'green' : 'amber'),
      draft ? 'Drafts ready' : 'Your call',
      h(
        'span',
        { class: 'ph-n' },
        draft ? 'a private draft is waiting for you to read' : 'no review was posted; you decide',
      ),
    ),
    sections,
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

/** The sentence under the heading; with a repository chosen its numbers are that repository's. */
function introWords(doc, ui) {
  const whose =
    ui.repo === null ? 'Everything waiting on you' : `Everything waiting on you in ${ui.repo}`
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
  return `${whose}. PRowlet wrote a private draft for ${drafts} and left ${call} for you to review yourself. Nothing here was posted or approved.`
}

/** "Showing acme/api · Show all": said under the heading while one repository is chosen, with the way back. */
function showingLine(ui) {
  if (ui.repo === null) return null
  return h(
    'p',
    { class: 'showing' },
    `Showing ${ui.repo} · `,
    h(
      'button',
      { type: 'button', class: 'btn small', 'data-chip': 'repo:', 'data-key': 'show-all' },
      'Show all',
    ),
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

/** The Needs you screen from `/api/lists/needs-you`: chips, then Drafts ready and Your call, each by group. */
export function needsYouView(doc, now, ui = newListsUi(null)) {
  const rows = filterRows(doc.rows, ui)
  const counts = groupChipCounts(doc, ui)
  const chips = [
    chip('All', counts.all, 'group:all', ui.group === 'all'),
    chip('Drafts ready', counts.draft, 'group:draft', ui.group === 'draft'),
    chip('Your call', counts.call, 'group:call', ui.group === 'call'),
    ...doc.groups.map((g) =>
      chip(GROUP_TITLES[g.key], counts.groups[g.key], `group:${g.key}`, ui.group === g.key),
    ),
  ]
  const empty = doc.total === 0
  const parts = [
    partPanel('draft', doc, rows, now, ui),
    partPanel('call', doc, rows, now, ui),
  ].filter((p) => p !== null)
  return compact([
    heading('Needs you', filteredTotal(doc, ui, rows), 'amber'),
    showingLine(ui),
    h(
      'div',
      { class: 'lists-screen' },
      empty
        ? [
            mascot('watching'),
            h(
              'p',
              { class: 'panel-text quiet' },
              ui.repo === null
                ? 'Nothing needs you right now.'
                : `Nothing needs you in ${ui.repo} right now.`,
            ),
          ]
        : [
            h('p', { class: 'lintro' }, introWords(doc, ui)),
            h(
              'div',
              { class: 'chips', role: 'group', 'aria-label': 'Filter by group and repository' },
              chips,
              doc.repos.length > 0 ? h('span', { class: 'chip-sep', 'aria-hidden': 'true' }) : null,
              doc.repos.length > 0
                ? chip('All repositories', doc.total, 'repo:', ui.repo === null)
                : null,
              repoChips(doc, ui),
            ),
            parts.length === 0
              ? h(
                  'p',
                  { class: 'panel-text quiet' },
                  ui.repo !== null && ui.group === 'all'
                    ? `Nothing needs you in ${ui.repo} right now.`
                    : 'Nothing matches these filters.',
                )
              : parts,
            cutLine(doc.rows.length, doc.total),
            doc.truncated
              ? h(
                  'p',
                  { class: 'panel-text quiet' },
                  'Older items are not shown: only the newest 1000 are looked at.',
                )
              : null,
          ],
    ),
  ])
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

function previewPanel(row) {
  if (row === null) return null
  const name = row.repo === null ? 'PRowlet' : `${row.repo}#${row.number}`
  const p = row.preview
  return h(
    'aside',
    { class: 'panel preview', 'aria-labelledby': 'pv-h' },
    h(
      'div',
      { class: 'pv-top' },
      h('span', { class: 'mono' }, name),
      kindTag(
        row.part === 'draft' ? 'draft_ready' : 'needs_you',
        row.counts,
        row.why,
        row.headline,
      ),
    ),
    h('h2', { id: 'pv-h', class: 'pv-title' }, titleOf(row)),
    row.author === null ? null : h('p', { class: 'pv-meta' }, row.author),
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
    h(
      'div',
      { class: 'pv-links' },
      pullHref(row.repo, row.number) === null
        ? null
        : h(
            'a',
            { class: 'btn small pri', href: pullHref(row.repo, row.number), 'data-key': 'pv-open' },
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

function groupRow(row, now, selected, ui) {
  const age = Date.parse(row.at)
  return h(
    'li',
    {
      class: selected ? 'lrow grow-row sel' : 'lrow grow-row',
      'data-row': String(row.id),
      'aria-current': selected ? 'true' : null,
    },
    pullName(row.repo, row.number, `ref-${row.id}`),
    h(
      'span',
      { class: 'lmain' },
      h('span', { class: 'cut ttl', title: titleOf(row) }, titleOf(row)),
      subLine(row),
      againTag(row.review),
    ),
    h('span', { class: 'sevs' }, severityParts(row.counts)),
    h('span', { class: 'who cut' }, row.author ?? ''),
    h('time', { class: 'when', datetime: row.at, title: absoluteTime(row.at) }, rowAge(now - age)),
    rowMenu(row.repo, row.number, row.id, { dismiss: true, menu: ui.menu }),
  )
}

/** A group's page from `/api/lists/needs-you/<group>`: its pull requests with a preview of the selected one. */
export function groupPageView(doc, now, ui = newListsUi(null)) {
  const name = GROUP_TITLES[doc.group]
  const rows = visibleRows(doc, ui)
  const on = selectedRow(rows, ui.selected)
  const cut = doc.truncated ? '+' : ''
  return [
    h(
      'p',
      { class: 'crumb' },
      h('a', { href: LIST_HREF.needs, 'data-key': 'back' }, 'Needs you'),
      h('span', {}, name),
    ),
    heading(name, `${number(doc.total)}${cut}`, GROUP_MARKER[doc.group]),
    h(
      'div',
      { class: 'lists-screen' },
      doc.total === 0
        ? h('p', { class: 'panel-text quiet' }, 'Nothing in this group right now.')
        : [
            h(
              'div',
              { class: 'chips', role: 'group', 'aria-label': 'Filter by repository' },
              chip('All repositories', doc.total, 'repo:', ui.repo === null),
              repoChips(doc, ui),
            ),
            h(
              'div',
              { class: 'split' },
              h(
                'section',
                { class: 'panel lpanel', 'aria-label': name },
                rows.length === 0
                  ? h('p', { class: 'panel-text quiet' }, 'Nothing matches this filter.')
                  : h(
                      'ul',
                      { class: 'lrows' },
                      rows.map((r) => groupRow(r, now, on !== null && r.id === on.id, ui)),
                    ),
                cutLine(doc.rows.length, doc.total),
                h('p', { class: 'panel-text quiet keys' }, GROUP_KEYS_HINT),
              ),
              previewPanel(on),
            ),
          ],
    ),
  ]
}

function finishedTabs(current, outcomes) {
  return h(
    'nav',
    { class: 'ftabs', 'aria-label': 'Lists of the last 24 hours' },
    Object.entries(FINISHED_ROUTES)
      .filter(
        ([name, list]) =>
          name === current || list.outcome !== 'requested' || outcomes.requested > 0,
      )
      .map(([name, list]) =>
        h(
          'a',
          {
            class: name === current ? 'ftab on' : 'ftab',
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
      { class: 'cut' },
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

/** The column headings of a finished list, in the columns of its rows (not read aloud: each cell names itself). */
function finishedHead(withAuthor, withNow) {
  const cell = (text) => h('span', { class: 'cut' }, text)
  return h(
    'li',
    {
      class: `lhead${withAuthor ? '' : ' plain'}${withNow ? ' with-now' : ''}`,
      'aria-hidden': 'true',
    },
    cell('Pull request'),
    cell('Title'),
    cell('What PRowlet did'),
    withNow ? cell('Now') : null,
    withAuthor ? cell('Author') : null,
    cell('When'),
    h('span', {}),
  )
}

function finishedRow(row, now, ui, withAuthor, withNow) {
  const age = Date.parse(row.at)
  return h(
    'li',
    {
      class: `lrow frow${withAuthor ? '' : ' plain'}${withNow ? ' with-now' : ''}`,
    },
    pullName(row.repo, row.number, `ref-${row.id}`),
    h('span', { class: 'cut ttl', title: titleOf(row) }, titleOf(row)),
    postedCell(row),
    withNow ? nowCell(row) : null,
    withAuthor
      ? h('span', { class: 'who cut' }, h('span', { class: 'sr' }, 'Author: '), row.author ?? '')
      : null,
    h('time', { class: 'when', datetime: row.at, title: absoluteTime(row.at) }, rowAge(now - age)),
    rowMenu(row.repo, row.number, row.id, { dismiss: false, menu: ui.menu }),
  )
}

/** What the Approved list says about pull requests that passed review and were not approved. */
function heldPanel(held) {
  if (held === undefined || held.count === 0) return null
  return h(
    'section',
    { class: 'panel lside', 'aria-labelledby': 'held-h' },
    h(
      'h2',
      { id: 'held-h', class: 'ph' },
      'Kept from approval',
      h('span', { class: 'ph-n' }, String(held.count)),
    ),
    h(
      'p',
      { class: 'panel-text quiet' },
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
        ),
      ),
    ),
    held.reasonCount > held.reasons.length
      ? h(
          'p',
          { class: 'panel-text quiet' },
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
  const tile = (label, value, line) =>
    h(
      'li',
      { class: 'kpi', 'data-key': `tile-${label.toLowerCase()}` },
      h('p', { class: 'kpi-l' }, label),
      h('p', { class: 'kpi-row' }, h('span', { class: 'kpi-v' }, number(value))),
      h('p', { class: 'kpi-s' }, line),
    )
  return h(
    'ul',
    { class: 'kpis since-tiles', 'aria-label': 'What became of these approvals' },
    tile(
      'Standing',
      doc.tiles.standing,
      doc.tiles.standingAsOf === null
        ? 'approval still stands'
        : `approval still stands, ${asOfWords(doc.tiles.standingAsOf, now)}`,
    ),
    tile('Merged', doc.tiles.merged, 'merged since'),
    tile('Withdrawn', doc.tiles.withdrawn, 'approval taken back'),
    tile('Kept', kept, 'kept from approval'),
  )
}

/** One of the lists of what ended in the last 24 hours, from `/api/lists/<name>`; `route.list` says which. */
export function finishedView(doc, now, ui = newListsUi(null), route = { list: 'comments' }) {
  const { title, tone } = FINISHED_ROUTES[route.list]
  return [
    heading(title, number(doc.total), tone),
    h(
      'div',
      { class: 'lists-screen' },
      h('p', { class: 'lintro' }, FINISHED_INTRO[route.list]),
      finishedTabs(route.list, doc.outcomes),
      sinceTiles(doc, now),
      h(
        'div',
        { class: doc.rows.some((x) => x.since !== undefined) ? 'fgrid stacked' : 'fgrid' },
        h(
          'section',
          { class: 'panel lpanel', 'aria-label': title },
          doc.rows.length === 0
            ? h('p', { class: 'panel-text quiet' }, 'Nothing finished in the last 24 hours.')
            : h(
                'ul',
                { class: 'lrows' },
                finishedHead(
                  doc.rows.some((x) => x.author !== null),
                  doc.rows.some((x) => x.since !== undefined),
                ),
                doc.rows.map((r) =>
                  finishedRow(
                    r,
                    now,
                    ui,
                    doc.rows.some((x) => x.author !== null),
                    doc.rows.some((x) => x.since !== undefined),
                  ),
                ),
              ),
          doc.truncated
            ? h(
                'p',
                { class: 'panel-text quiet' },
                `${OLDER_NOT_SHOWN} Showing the newest ${doc.rows.length} of ${doc.total}.`,
              )
            : null,
        ),
        route.list === 'approved' ? heldPanel(doc.held) : null,
      ),
    ),
  ]
}

const BACKLOG_INTRO =
  'These pull requests were already waiting for your review when PRowlet first started. PRowlet does not review them on its own; Review now puts one in the queue.'

function backlogHead() {
  const cell = (text) => h('span', { class: 'cut' }, text)
  return h(
    'li',
    { class: 'lhead brow', 'aria-hidden': 'true' },
    cell('Pull request'),
    cell('Title'),
    cell('Why it is here'),
    cell('Author'),
    cell('Waiting'),
    h('span', {}),
  )
}

function backlogRow(row, now, ui) {
  return h(
    'li',
    { class: 'lrow brow' },
    pullName(row.repo, row.number, `ref-${row.id}`),
    h('span', { class: 'cut ttl', title: titleOf(row) }, titleOf(row)),
    h(
      'span',
      { class: 'bwhy quiet', title: row.why },
      h('span', { class: 'sr' }, 'Why: '),
      row.why,
    ),
    h('span', { class: 'who cut' }, h('span', { class: 'sr' }, 'Author: '), row.author ?? ''),
    h(
      'time',
      { class: 'when', datetime: row.at, title: `Held back ${absoluteTime(row.at)}` },
      h('span', { class: 'sr' }, 'Waiting '),
      rowAge(now - Date.parse(row.at)),
    ),
    rowMenu(row.repo, row.number, row.id, {
      dismiss: false,
      menu: ui.menu,
      backlog: row.why.startsWith('Found later') ? BACKLOG_LATER_ORIGIN : BACKLOG_ORIGIN,
    }),
  )
}

/** The Backlog list, from `/api/lists/backlog`: what PRowlet held back at the first start, oldest first. */
export function backlogView(doc, now, ui = newListsUi(null), health = null) {
  const hold = health === null ? null : holdWords(health)
  return [
    heading('Backlog', number(doc.total), 'grey'),
    h(
      'div',
      { class: 'lists-screen' },
      h(
        'p',
        { class: 'lintro' },
        hold === null
          ? BACKLOG_INTRO
          : `${BACKLOG_INTRO} ${hold} Nothing starts until that changes.`,
      ),
      h(
        'section',
        { class: 'panel lpanel', 'aria-label': 'Backlog' },
        doc.rows.length === 0
          ? h('p', { class: 'panel-text quiet' }, 'Nothing is in the backlog.')
          : h(
              'ul',
              { class: 'lrows' },
              backlogHead(),
              doc.rows.map((r) => backlogRow(r, now, ui)),
            ),
        doc.truncated
          ? h(
              'p',
              { class: 'panel-text quiet' },
              `Showing the oldest ${number(doc.rows.length)} of ${number(doc.total)}. Review the oldest ones to see the rest.`,
            )
          : null,
      ),
    ),
  ]
}

/** The most authors with a chip of their own; every author keeps a group below. */
const AUTHOR_CHIPS = 30

const authorName = (author) => author ?? 'Author not recorded'

const botsLink = () => h('a', { href: LIST_HREF.bots, 'data-key': 'to-bots' }, 'Bots')

function authorSection(group, at, now, ui) {
  const name = authorName(group.author)
  const oldest = group.rows[0]
  return h(
    'section',
    { class: 'lgroup agroup', 'aria-labelledby': `la-${at}` },
    h(
      'div',
      { class: 'lgroup-h' },
      h('h2', { id: `la-${at}`, class: 'lgroup-name cut', title: name }, name),
      h('span', { class: 'grp-n' }, number(group.count)),
      oldest === undefined
        ? null
        : h(
            'span',
            { class: 'grp-meta cut' },
            `oldest ${compactDuration(now - Date.parse(oldest.at))}`,
          ),
    ),
    h(
      'ul',
      { class: 'lrows', 'aria-label': name },
      group.rows.map((r) => waitingRow(r, now, ui, true)),
    ),
    group.count > group.rows.length
      ? h(
          'p',
          { class: 'panel-text quiet agroup-more' },
          `${number(group.count - group.rows.length)} more, shown as the ones above are dealt with.`,
        )
      : null,
  )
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

/** The People screen from `/api/lists/people`: what needs you, a group per author. */
export function peopleView(doc, now, ui = newListsUi(null)) {
  const chosen = doc.authors.find((a) => a.author !== null && a.author === ui.author)
  const groups = chosen === undefined ? doc.authors : [chosen]
  const total = chosen === undefined ? doc.total : chosen.count
  const listed = doc.authors.reduce((sum, a) => sum + a.rows.length, 0)
  return compact([
    heading('People', `${number(total)}${doc.truncated ? '+' : ''}`, 'amber'),
    chosen === undefined
      ? null
      : h(
          'p',
          { class: 'showing' },
          `Showing ${chosen.author} · `,
          h(
            'button',
            { type: 'button', class: 'btn small', 'data-chip': 'author:', 'data-key': 'show-all' },
            'Show all',
          ),
        ),
    h(
      'div',
      { class: 'lists-screen' },
      doc.total === 0
        ? [
            mascot('watching'),
            h('p', { class: 'panel-text quiet' }, 'Nothing needs you right now.'),
            h(
              'p',
              { class: 'panel-text quiet' },
              'A pull request that needs you is listed here under its author. PRowlet does not review pull requests opened by bots: see ',
              botsLink(),
              '.',
            ),
          ]
        : [
            h(
              'p',
              { class: 'lintro' },
              'The pull requests that need you, by who wrote them: the most waiting first. Pull requests from bots are not reviewed, so none are here: see ',
              botsLink(),
              '.',
            ),
            authorChips(doc, ui),
            listed < doc.total
              ? h(
                  'p',
                  { class: 'panel-text quiet' },
                  `Only the ${number(listed)} that have waited longest are listed. The counts are of all of them.`,
                )
              : null,
            h(
              'section',
              { class: 'panel lpanel', 'aria-label': 'Pull requests by author' },
              groups.map((group, at) => authorSection(group, at, now, ui)),
            ),
            doc.truncated
              ? h(
                  'p',
                  { class: 'panel-text quiet' },
                  'Older items are not shown: only the newest 1000 are looked at.',
                )
              : null,
          ],
    ),
  ])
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

function botRow(row, now) {
  return h(
    'li',
    { class: 'lrow botrow' },
    githubName(row.repo, row.number),
    h('span', { class: 'quiet bot-why' }, `Not reviewed: ${row.why}`),
    h(
      'time',
      { class: 'when', datetime: row.at, title: `Last read ${absoluteTime(row.at)}` },
      h('span', { class: 'sr' }, 'Last read '),
      rowAge(now - Date.parse(row.at)),
    ),
  )
}

/** The Bots screen from `/api/lists/bots`: the pull requests from bots that asked for your review. */
export function botsView(doc, now) {
  const days = `the past ${plural(doc.days, 'day', 'days')}`
  return [
    heading('Bots', number(doc.total), 'grey'),
    h(
      'div',
      { class: 'lists-screen' },
      h(
        'p',
        { class: 'lintro' },
        `Pull requests from bots that asked for your review and that PRowlet last read in ${days}. Some may be merged or closed by now. PRowlet does not review these.`,
      ),
      doc.total === 0
        ? [
            h(
              'p',
              { class: 'panel-text quiet' },
              `No pull request from a bot in the repositories PRowlet watches has asked for your review in ${days}. One that does is listed here; review it on GitHub.`,
            ),
          ]
        : [
            h(
              'section',
              { class: 'panel lpanel', 'aria-label': 'Bots' },
              h(
                'ul',
                { class: 'lrows' },
                doc.rows.map((r) => botRow(r, now)),
              ),
              doc.truncated
                ? h(
                    'p',
                    { class: 'panel-text quiet' },
                    `Showing the newest ${number(doc.rows.length)} of ${number(doc.total)}.`,
                  )
                : null,
            ),
          ],
    ),
  ]
}
