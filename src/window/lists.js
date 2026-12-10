// The list screens: Needs you, one group of it with a preview of the selected pull request, and the lists of what
// ended in the last 24 hours (Changes asked, Approved, No findings, Failed). Every row comes from the list endpoints
// (`/api/lists/...`), which read PRowlet's own records; a column the records cannot fill is left out. The shared helpers
// and the frame are in render.js, the row menu and the age words in home.js.
import {
  absoluteTime,
  findingWords,
  githubLink,
  h,
  kindTag,
  LIST_HREF,
  marker,
  number,
  OLDER_NOT_SHOWN,
  plural,
  pullActions,
  pullHref,
  pullName,
  GROUP_TITLES,
  HOME_GROUPS,
} from './render.js'
import { compactDuration, GROUP_MARKER, rowAge, rowMenu, titleOf } from './home.js'

const SEVERITY_ORDER = ['blocker', 'major', 'minor', 'nit', 'question']
const SEVERITY_MARKER = {
  blocker: 'coral',
  major: 'amber',
  minor: 'blue',
  nit: 'nit',
  question: 'purple',
}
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
  'no-findings':
    'These reviews found nothing to say, so PRowlet wrote no draft and posted nothing. Nothing here waits on you.',
  failed: 'These reviews did not finish: PRowlet gave up after its attempts ran out.',
}
const FINISHED_TABS = [
  ['approved', 'Approved', 'green', 'approved'],
  ['comments', 'Changes asked', 'blue', 'changesAsked'],
  ['no-findings', 'No findings', 'grey', 'noFindings'],
  ['failed', 'Failed', 'coral', 'failed'],
]
const FINISHED_MARKER = {
  approved: 'green',
  comments: 'blue',
  'no-findings': 'grey',
  failed: 'coral',
}

/** The words of the keys the group page answers to. */
export const GROUP_KEYS_HINT = 'Keys: j and k (or the arrows) move, Enter opens the pull request.'

/**
 * What a list screen remembers between refreshes: the group chip (`all`, `draft`, `call` or a group's key), the
 * repository chip (null for all), the selected row on a group's page (its id, null for the first) and the row menu
 * open. Needs you starts on the part its address names.
 */
export function newListsUi(route) {
  const preset =
    route !== undefined && route !== null && route.name === 'needs' ? route.preset : null
  return { group: preset ?? 'all', repo: null, selected: null, menu: null }
}

const isGroupChip = (value) =>
  value === 'all' || value === 'draft' || value === 'call' || HOME_GROUPS.includes(value)

/**
 * The state after a chip is pressed. `value` is `group:<chip>` or `repo:<owner/name>`; a repository the page does not list,
 * or anything else, changes nothing. Pressing the repository already chosen chooses all again.
 */
export function chooseChip(ui, value, doc) {
  if (typeof value !== 'string') return ui
  const at = value.indexOf(':')
  const kind = value.slice(0, at)
  const name = value.slice(at + 1)
  if (kind === 'group' && isGroupChip(name)) return ui.group === name ? ui : { ...ui, group: name }
  if (kind === 'repo' && name === '') return ui.repo === null ? ui : { ...ui, repo: null }
  if (kind === 'repo' && doc.repos.some((r) => r.repo === name))
    return { ...ui, repo: ui.repo === name ? null : name }
  return ui
}

const inGroup = (row, chip) =>
  chip === 'all' || (chip === 'draft' || chip === 'call' ? row.part === chip : row.group === chip)

/** The rows the chips leave: the chosen group (or part) and the chosen repository. */
export function filterRows(rows, ui) {
  return rows.filter((row) => inGroup(row, ui.group) && (ui.repo === null || row.repo === ui.repo))
}

/** The rows a group's page lists: all of them, or the chosen repository's. */
export const visibleRows = (doc, ui) =>
  ui.repo === null ? doc.rows : doc.rows.filter((r) => r.repo === ui.repo)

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

const heading = (text, count, tone) =>
  h(
    'h1',
    { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'lh' },
    text,
    ' ',
    h('span', { class: `lh-n ${tone}` }, count),
  )

function chip(label, count, value, on) {
  return h(
    'button',
    {
      type: 'button',
      class: on ? 'chip on' : 'chip',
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
  const owners = new Set(doc.repos.map((r) => r.repo.split('/')[0]))
  const owner = owners.size === 1 ? [...owners][0] : null
  return doc.repos.map((r) =>
    chip(
      owner === null ? r.repo : r.repo.slice(owner.length + 1),
      r.count,
      `repo:${r.repo}`,
      ui.repo === r.repo,
    ),
  )
}

/** The severities of a review's counts as coloured squares and words: "1 blocker  2 major". */
export function severityParts(counts) {
  if (counts === null || typeof counts !== 'object') return []
  return SEVERITY_ORDER.filter((s) => Number.isInteger(counts[s]) && counts[s] > 0).map((s) =>
    h(
      'span',
      { class: 'sev' },
      marker(SEVERITY_MARKER[s]),
      `${counts[s]} ${s === 'question' && counts[s] > 1 ? 'questions' : s}`,
    ),
  )
}

const where = (finding) =>
  finding.line === null ? finding.file : `${finding.file}:${finding.line}`

/** The line under a title: the worst finding of a draft (severity, its title and where), or the reason the item needs you. */
function subLine(row) {
  if (row.top !== null)
    return h(
      'span',
      { class: 'sub cut', title: `${row.top.title} ${where(row.top)}` },
      marker(SEVERITY_MARKER[row.top.severity] ?? 'grey'),
      `${row.top.title} `,
      h('span', { class: 'mono' }, where(row.top)),
    )
  const text = row.why ?? findingWords(row.counts)
  return text === null ? null : h('span', { class: 'sub cut', title: text }, text)
}

function waitingRow(row, now, ui) {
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
    ),
    h('span', { class: 'who cut' }, row.author ?? ''),
    h('time', { class: 'when', datetime: row.at, title: absoluteTime(row.at) }, rowAge(now - age)),
    rowMenu(row.repo, row.number, row.id, { dismiss: true, menu: ui.menu }),
  )
}

const cutLine = (shown, total) =>
  shown < total ? h('p', { class: 'panel-text quiet' }, `Showing ${shown} of ${total}.`) : null

function groupSection(key, rows, count, now, ui) {
  const name = GROUP_TITLES[key]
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
        'a',
        { class: 'btn small', href: `#/needs-you/${key}`, 'data-key': `open-${key}` },
        'Open group',
        h('span', { class: 'sr' }, `: ${name}`),
      ),
    ),
    h(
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
    return [groupSection(key, mine, doc.groups.find((g) => g.key === key).count, now, ui)]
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

/** The Needs you screen from `/api/lists/needs-you`: chips, then Drafts ready and Your call, each by group. */
export function needsYouView(doc, now, ui = newListsUi(null)) {
  const rows = filterRows(doc.rows, ui)
  const cut = doc.truncated ? '+' : ''
  const chips = [
    chip('All', doc.total, 'group:all', ui.group === 'all'),
    chip('Drafts ready', doc.drafts, 'group:draft', ui.group === 'draft'),
    chip('Your call', doc.yourCall, 'group:call', ui.group === 'call'),
    ...doc.groups.map((g) =>
      chip(GROUP_TITLES[g.key], g.count, `group:${g.key}`, ui.group === g.key),
    ),
  ]
  const empty = doc.total === 0
  const parts = [
    partPanel('draft', doc, rows, now, ui),
    partPanel('call', doc, rows, now, ui),
  ].filter((p) => p !== null)
  return [
    heading('Needs you', `${number(doc.total)}${cut}`, 'amber'),
    h(
      'div',
      { class: 'lists-screen' },
      empty
        ? h('p', { class: 'panel-text quiet' }, 'Nothing needs you right now.')
        : [
            h(
              'p',
              { class: 'lintro' },
              `Everything waiting on you. PRowlet wrote a private draft for ${number(doc.drafts)} and left ${number(doc.yourCall)} for you to review yourself. Nothing here was posted or approved.`,
            ),
            h(
              'div',
              { class: 'chips', role: 'group', 'aria-label': 'Filter by group and repository' },
              chips,
              doc.repos.length > 0 ? h('span', { class: 'chip-sep', 'aria-hidden': 'true' }) : null,
              repoChips(doc, ui),
            ),
            parts.length === 0
              ? h('p', { class: 'panel-text quiet' }, 'Nothing matches these filters.')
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
  ]
}

function findingBlock(finding) {
  return h(
    'li',
    { class: 'pfinding' },
    h(
      'p',
      { class: 'pf-h' },
      marker(SEVERITY_MARKER[finding.severity] ?? 'grey'),
      h('span', { class: 'pf-sev' }, SEVERITY_WORDS[finding.severity] ?? finding.severity),
      h('span', { class: 'mono pf-where' }, where(finding)),
    ),
    h('p', { class: 'pf-title' }, finding.title),
    finding.lens === '' ? null : h('p', { class: 'pf-by' }, `Found by ${finding.lens}`),
  )
}

/** The preview of one pull request: its findings from the newest review record, the reason, and its links. */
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
      kindTag(row.part === 'draft' ? 'draft_ready' : 'needs_you', row.counts),
    ),
    h('h2', { id: 'pv-h', class: 'pv-title' }, titleOf(row)),
    row.author === null ? null : h('p', { class: 'pv-meta' }, row.author),
    row.why === null ? null : h('p', { class: 'pv-why' }, row.why),
    p.findings.length === 0
      ? h('p', { class: 'quiet' }, 'PRowlet has no findings recorded for this pull request.')
      : h('ul', { class: 'pfindings', 'aria-label': 'Findings' }, p.findings.map(findingBlock)),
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

function groupRow(row, now, selected) {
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
    ),
    h('span', { class: 'sevs' }, severityParts(row.counts)),
    h('span', { class: 'who cut' }, row.author ?? ''),
    h('time', { class: 'when', datetime: row.at, title: absoluteTime(row.at) }, rowAge(now - age)),
  )
}

/** A group's page from `/api/lists/needs-you/<group>`: its pull requests with a preview of the selected one. */
export function groupPageView(doc, now, ui = newListsUi(null)) {
  const name = GROUP_TITLES[doc.group]
  const rows = visibleRows(doc, ui)
  const on = selectedRow(rows, ui.selected)
  const cut = doc.truncated ? '+' : ''
  return [
    heading(name, `${number(doc.total)}${cut}`, GROUP_MARKER[doc.group]),
    h(
      'div',
      { class: 'lists-screen' },
      h(
        'p',
        { class: 'crumb-line' },
        h('a', { href: LIST_HREF.needs, 'data-key': 'back' }, 'Needs you'),
        ` / ${name}`,
      ),
      doc.total === 0
        ? h('p', { class: 'panel-text quiet' }, 'Nothing in this group right now.')
        : [
            h(
              'div',
              { class: 'chips', role: 'group', 'aria-label': 'Filter by repository' },
              chip('All', doc.total, 'repo:', ui.repo === null),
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
                      rows.map((r) => groupRow(r, now, on !== null && r.id === on.id)),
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
    FINISHED_TABS.map(([name, words, tone, key]) =>
      h(
        'a',
        {
          class: name === current ? 'ftab on' : 'ftab',
          href: `#/posted/${name}`,
          'data-key': `ftab-${name}`,
          'aria-current': name === current ? 'page' : null,
        },
        marker(tone),
        h('span', { class: 'ltab-name' }, words),
        h('span', { class: 'ltab-n' }, String(outcomes[key])),
      ),
    ),
  )
}

/** What PRowlet posted for a row, in words: the findings of a Comment, whether an approval carried comments, or the failure. */
function postedCell(row) {
  const severities = severityParts(row.counts)
  const lead =
    row.kind === 'approved'
      ? row.why !== null && row.why.startsWith('Approved with')
        ? 'Approved with comments'
        : 'Approved'
      : row.kind === 'posted'
        ? severities.length === 0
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
      severities.length === 0 ? null : h('span', { class: 'sevs' }, severities),
    ),
    row.why === null ? null : h('span', { class: 'sub cut', title: row.why }, row.why),
  )
}

function finishedRow(row, now, ui, withAuthor) {
  const age = Date.parse(row.at)
  return h(
    'li',
    { class: withAuthor ? 'lrow frow' : 'lrow frow plain' },
    pullName(row.repo, row.number, `ref-${row.id}`),
    h('span', { class: 'cut ttl', title: titleOf(row) }, titleOf(row)),
    postedCell(row),
    withAuthor ? h('span', { class: 'who cut' }, row.author ?? '') : null,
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
          h('span', { class: 'held-s' }, r.sentence),
          h('span', { class: 'held-n' }, String(r.count)),
        ),
      ),
    ),
  )
}

/** One of the lists of what ended in the last 24 hours, from `/api/lists/<name>`; `route.list` says which. */
export function finishedView(doc, now, ui = newListsUi(null), route = { list: 'comments' }) {
  const title = {
    approved: 'Approved',
    comments: 'Changes asked',
    'no-findings': 'No findings',
    failed: 'Failed',
  }[route.list]
  return [
    heading(title, number(doc.total), FINISHED_MARKER[route.list]),
    h(
      'div',
      { class: 'lists-screen' },
      h('p', { class: 'lintro' }, FINISHED_INTRO[route.list]),
      finishedTabs(route.list, doc.outcomes),
      h(
        'div',
        { class: 'fgrid' },
        h(
          'section',
          { class: 'panel lpanel', 'aria-label': title },
          doc.rows.length === 0
            ? h('p', { class: 'panel-text quiet' }, 'Nothing finished in the last 24 hours.')
            : h(
                'ul',
                { class: 'lrows' },
                doc.rows.map((r) =>
                  finishedRow(
                    r,
                    now,
                    ui,
                    doc.rows.some((x) => x.author !== null),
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
