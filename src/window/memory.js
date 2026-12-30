// The Memory screen: the notes the owner keeps about each repository, with a field to add one and a button to remove
// one (the same two things `prowlet remember` and `prowlet memory remove` do). Pure functions: data from the local API
// in, nodes out; the buttons only ask, and the page's shell sends the request. A note's text is the owner's own but is
// only ever drawn as text.
import {
  absoluteDate,
  absoluteTime,
  agoWords,
  compact,
  h,
  pullName,
  removeNoteButton,
  charCount,
  countWords,
  NOTE_MAX,
  number,
  ownerless,
} from './render.js'
import { card, columns, pageHead, strip, valueBar } from './parts.js'

export const MEMORY_HREF = '#/memory'
/** The address of one repository's notes. */
export const memoryHref = (repo) => `#/memory/${repo}`

const WHAT_A_NOTE_DOES =
  'Every review of the repository is told its notes. A note can set a finding aside, but never one about security.'
const WHAT_A_NOTE_CANNOT =
  'That holds for a security finding, for a sensitive file, and for any file where the same review found a security problem.'
/** What the page says about changing notes: here on a repository's page, or in a terminal. */
const howTo = (onRepoPage) => [
  onRepoPage
    ? 'Add one here, or in a terminal: '
    : 'Open a repository to add or remove its notes. For one that is not listed yet, use a terminal: ',
  h('code', {}, 'prowlet remember <owner/repo> "<fact>"'),
  '.',
]
const EMPTY = [
  'No notes yet. Add one in a terminal with ',
  h('code', {}, 'prowlet remember <owner/repo> "<fact>"'),
  '.',
]
const EMPTY_HERE = ['No notes yet. Add the first one here.']

const SAYS = 'What PRowlet should know about your repositories.'

/** What a note does, and where notes are changed: the card beside the list and beside one repository's notes. */
const aboutNotes = (onRepoPage) =>
  card(
    { id: 'mem-about-h', title: 'What a note does' },
    h('p', { class: 'card-line strong' }, WHAT_A_NOTE_DOES),
    h('p', { class: 'card-line' }, WHAT_A_NOTE_CANNOT),
    h('p', { class: 'card-line' }, ...howTo(onRepoPage)),
  )

const sideLabel = 'About notes'

/** The figures over the list of repositories, counted over those whose notes can be read. */
function memoryStrip(repos) {
  const read = repos.filter((r) => r.notes !== null)
  const sum = (of) => read.reduce((total, r) => total + (of(r) ?? 0), 0)
  const holding = read.filter((r) => r.notes > 0).length
  return strip(
    [
      { label: 'Notes', value: number(sum((r) => r.notes)), note: 'kept for your repositories' },
      { label: 'With notes', value: number(holding), note: 'repositories that have one' },
      { label: 'Repositories', value: number(repos.length), note: 'listed here' },
      {
        label: 'Findings set aside',
        value: number(sum((r) => r.setAside)),
        note: 'by the notes kept now',
      },
    ],
    'Your notes',
  )
}

function reposCard(repos) {
  const known = repos.some((r) => typeof r.setAside === 'number')
  if (repos.length === 0)
    return card(
      { id: 'mem-repos-h', title: 'Repositories', extra: 'table-card scr' },
      h('p', { class: 'card-line' }, ...EMPTY),
    )
  return h(
    'section',
    { class: 'card table-card scr', 'aria-label': 'Repositories' },
    h(
      'div',
      { class: 'table-scroll', 'data-scroll': 'table' },
      h(
        'table',
        { class: 'grid mem-repos' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col' }, 'Repository'),
            h('th', { scope: 'col', class: 'num' }, 'Notes'),
            known ? h('th', { scope: 'col', class: 'num' }, 'Findings set aside') : null,
            h('th', {}, h('span', { class: 'sr' }, 'Open')),
          ),
        ),
        h(
          'tbody',
          {},
          repos.map((r) =>
            h(
              'tr',
              {},
              h('td', {}, pullName(r.repository, null)),
              h(
                'td',
                { class: 'num' },
                r.notes === null ? 'Could not be read as notes' : String(r.notes),
              ),
              known
                ? h(
                    'td',
                    { class: 'num' },
                    typeof r.setAside === 'number' ? String(r.setAside) : '',
                  )
                : null,
              h(
                'td',
                { class: 'num' },
                h(
                  'a',
                  {
                    class: 'pbtn',
                    href: memoryHref(r.repository),
                    'data-key': `mem-${r.repository}`,
                    'aria-label': `${r.notes === 0 ? 'Add the first note' : 'Open the notes'} of ${r.repository}`,
                  },
                  r.notes === 0 ? 'Add the first' : 'Open the notes',
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  )
}

/** What the notes kept now have set aside, one bar for each repository where they did. Null with none. */
function setAsideCard(repos) {
  const known = repos.filter((r) => r.setAside > 0)
  if (known.length === 0) return null
  const top = Math.max(0, ...known.map((r) => r.setAside))
  const short = ownerless(known.map((r) => r.repository))
  return card(
    { id: 'mem-aside-h', title: 'Findings set aside', aside: 'by the notes kept now' },
    h(
      'ul',
      { class: 'sharebars' },
      known.map((r) =>
        h(
          'li',
          { class: 'sharebar' },
          h('span', { class: 'cut', title: r.repository }, short(r.repository)),
          valueBar(r.setAside, top, 'grey'),
          h('span', { class: 'pv' }, String(r.setAside)),
        ),
      ),
    ),
  )
}

/** The list of repositories that have notes. */
export function memoryIndexView(doc) {
  const repos = doc.repositories
  const main =
    doc.problem !== null
      ? card(
          { extra: 'table-card scr' },
          h('p', { class: 'card-line', role: 'alert' }, doc.problem),
        )
      : reposCard(repos)
  return [
    pageHead('Memory', SAYS),
    memoryStrip(repos),
    columns(
      [main],
      compact([aboutNotes(false), doc.problem !== null ? null : setAsideCard(repos)]),
      sideLabel,
    ),
  ]
}

const APPLIES_TO_ANY = 'Any finding not about security'

function appliesTo(note) {
  if (note.broad) return APPLIES_TO_ANY
  return [
    note.categories === null ? null : `categories ${note.categories.join(', ')}`,
    note.paths === null ? null : `paths ${note.paths.join(', ')}`,
  ]
    .filter((part) => part !== null)
    .join(' · ')
}

/** How a note was kept, in words: the two origins this version writes, else the line as written. */
function originWords(note) {
  if (note.from === 'remember') return 'kept with prowlet remember'
  const dismissed = /^dismiss-finding ([\w.-]+\/[\w.-]+#\d+) /.exec(note.from)
  if (dismissed !== null) return `kept when you dismissed a finding on ${dismissed[1]}`
  return `from ${note.from}${note.knownOrigin ? '' : ' (not an origin this version writes)'}`
}

/** A time as its words and, under them on one line, the date alone; the date and time in full are the title. */
function whenNode(iso, now) {
  const words = agoWords(iso, now)
  if (words === '') return iso
  return h(
    'time',
    { datetime: iso, title: absoluteTime(iso), class: 'when-cell' },
    words,
    h('span', { class: 'abs' }, absoluteDate(iso)),
  )
}

function lastUsedNode(note, now) {
  if (note.lastUsedAt !== null) return whenNode(note.lastUsedAt, now)
  return note.lastUsed === 'never' ? 'Never' : 'Unknown'
}

const figure = (count) => (count === null ? 'Unknown' : String(count))

function noteRow(note, limit, now, repo) {
  return h(
    'tr',
    {},
    h(
      'td',
      { class: 'note-fact' },
      h('span', { class: 'note-text' }, note.fact),
      h(
        'span',
        { class: 'note-meta' },
        h('span', { class: 'mono' }, note.id),
        `, ${originWords(note)}`,
      ),
      h('span', { class: 'note-meta' }, 'Written ', whenNode(note.written, now)),
      h('span', { class: 'note-meta' }, 'Last given to a review: ', lastUsedNode(note, now)),
      h('span', { class: 'note-meta note-scope' }, `May set aside: ${appliesTo(note)}`),
      note.reachesReview
        ? null
        : h(
            'span',
            { class: 'note-meta warn' },
            `Not given to reviews: only the newest ${limit} notes are.`,
          ),
    ),
    h('td', { class: 'num' }, figure(note.reviews)),
    h('td', { class: 'num' }, figure(note.setAside)),
    h('td', { class: 'num note-remove' }, removeNoteButton(`remove-${note.id}`, repo, note.id)),
  )
}

const NOTE_COLUMNS = [
  ['Note'],
  ['Reviews', 'num'],
  ['Findings set aside', 'num'],
  ['Remove', 'num'],
]

function notesPart(doc, now) {
  const line = (text) => h('p', { class: 'card-line' }, text)
  const head = (count) =>
    h(
      'div',
      { class: 'card-head' },
      h('h2', { id: 'mem-notes-h' }, 'Notes'),
      count === null ? null : h('span', { class: 'card-aside' }, `${count}, newest first`),
    )
  if (doc.unreadable !== null) return [head(null), line(doc.unreadable)]
  if (doc.notes.length === 0) return [head(0), h('p', { class: 'card-line' }, ...EMPTY_HERE)]
  return [
    head(doc.notes.length + doc.omitted),
    h(
      'table',
      { class: 'grid note-table' },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          NOTE_COLUMNS.map(([words, extra]) =>
            h(
              'th',
              { scope: 'col', class: extra ?? '' },
              words === 'Remove' ? h('span', { class: 'sr' }, words) : words,
            ),
          ),
        ),
      ),
      h(
        'tbody',
        {},
        doc.notes.map((n) => noteRow(n, doc.reviewLimit, now, doc.repository)),
      ),
    ),
    doc.usageKnown
      ? null
      : line(
          'PRowlet could not read its record of reviews just now, so the use figures are unknown.',
        ),
    doc.omitted > 0
      ? line(
          `${doc.omitted} older ${doc.omitted === 1 ? 'note is' : 'notes are'} not shown here; the newest ${doc.notes.length} are.`,
        )
      : null,
    doc.capped
      ? line(
          `This repository holds more than ${doc.reviewLimit} notes; a review is given only the newest ${doc.reviewLimit}.`,
        )
      : null,
  ]
}

const IGNORED_WHY = {
  'no provenance': 'it has no usable from: line, so it does not say where it came from',
  'not a valid note':
    'it is not in the notes format (its id, fact, date or a categories: or paths: line is wrong)',
  'names security': 'its categories: line names security, which a note may never set aside',
}

function ignoredCard(doc) {
  if (doc.ignored.length === 0) return null
  return card(
    {
      id: 'mem-ignored-h',
      title: 'Entries PRowlet does not use',
      aside: String(doc.ignored.length),
    },
    doc.ignored.map((entry) =>
      h(
        'p',
        { class: 'card-line' },
        `Line ${entry.line}: ${IGNORED_WHY[entry.why] ?? entry.why}. It stays in the file as it is.`,
      ),
    ),
  )
}

const FILES_WORDS =
  "These come from the repository's own files and inform reviews only. They never set a finding aside."

function filesCard(files) {
  const head = { id: 'mem-files-h', title: 'Files from the repository, last review' }
  if (files === null || files.files.length === 0) {
    return card(
      head,
      h('p', { class: 'card-line' }, FILES_WORDS),
      h(
        'p',
        { class: 'card-line' },
        'The last review of this repository read none of its own files, or none is recorded.',
      ),
    )
  }
  return card(
    head,
    h(
      'ul',
      { class: 'own-files' },
      files.files.map((f) =>
        h(
          'li',
          {},
          h('span', { class: 'mono file-name' }, f.name),
          h(
            'span',
            { class: 'file-what' },
            [
              f.words,
              f.chars === null ? null : `${f.chars} characters used`,
              f.leftOut === null ? null : `${f.leftOut} characters left out`,
            ]
              .filter((part) => part !== null)
              .join(' · '),
          ),
        ),
      ),
    ),
    h(
      'p',
      { class: 'card-line' },
      `From the review of pull request #${files.number}, kept ${absoluteTime(files.at)}.`,
    ),
    h('p', { class: 'card-line' }, FILES_WORDS),
  )
}

/** How many characters a note's text holds, counted as the command counts them (one for each character, not each code unit). */
export const noteLength = charCount

/** Whether the text is longer than a note may be. */
export const noteOver = (text) => noteLength(text) > NOTE_MAX

/** The words under the field: what the limit is and how much of it the text uses, and by how much it is over. */
export const noteCount = (text) => countWords(noteLength(text), NOTE_MAX)

/**
 * The form that keeps a new note: one field with its limit shown, and the button. `draft` is what was typed so far; the
 * page's shell holds it, so a redraw of the screen does not lose it and a refusal leaves it for the owner to fix.
 */
function noteForm(doc, draft) {
  return h(
    'div',
    { class: 'note-form' },
    h('h2', {}, 'Keep a note'),
    h(
      'label',
      { for: 'note-text' },
      `A fact about ${doc.repository}, up to ${NOTE_MAX} characters, on one line`,
    ),
    h(
      'textarea',
      {
        id: 'note-text',
        rows: '3',
        'data-key': 'note-text',
        'data-repo': doc.repository,
        'aria-describedby': 'note-count',
      },
      draft === '' ? null : draft,
    ),
    h(
      'div',
      { class: 'note-form-foot' },
      h(
        'button',
        {
          type: 'button',
          class: 'pbtn primary',
          'data-key': 'add-note',
          'data-action': 'add-note',
          'data-repo': doc.repository,
          disabled: noteOver(draft) ? 'true' : null,
        },
        'Keep this note',
      ),
      h(
        'p',
        { class: noteOver(draft) ? 'field-note over' : 'field-note', id: 'note-count' },
        noteCount(draft),
      ),
    ),
  )
}

/** The figures over one repository's notes, in the places the list of repositories has its own. */
function repoStrip(doc, now) {
  const readable = doc.unreadable === null
  const reached = doc.notes.filter((n) => n.reachesReview).length
  const setAside = doc.notes.every((n) => n.setAside !== null)
    ? doc.notes.reduce((total, n) => total + n.setAside, 0)
    : null
  const newest = doc.notes[0]
  const value = (of) => (readable && of !== null ? number(of) : 'Unknown')
  return strip(
    [
      {
        label: 'Notes',
        value: value(doc.notes.length + doc.omitted),
        note: 'kept for this repository',
      },
      { label: 'Given to reviews', value: value(reached), note: 'told to each new review' },
      {
        label: 'Findings set aside',
        value: value(setAside),
        note: doc.omitted > 0 ? 'by the notes shown here' : 'by the notes kept now',
      },
      {
        label: 'Newest note',
        value: newest === undefined ? '–' : agoWords(newest.written, now) || newest.written,
        note: newest === undefined ? 'none yet' : absoluteDate(newest.written),
      },
    ],
    'The notes of this repository',
  )
}

/** One repository's notes, the entries set aside and what its own files gave the last review. `ui.noteDraft` is the text in the add field. */
export function memoryRepoView(doc, now, ui = {}) {
  return [
    pageHead(doc.repository, null, { back: { href: MEMORY_HREF, words: 'Memory' } }),
    repoStrip(doc, now),
    columns(
      [
        h(
          'section',
          { class: 'card table-card notes-card scr', 'aria-label': 'Notes of this repository' },
          h(
            'div',
            { class: 'table-scroll', 'data-scroll': 'table' },
            noteForm(doc, ui.noteDraft ?? ''),
            notesPart(doc, now),
          ),
        ),
      ],
      compact([
        doc.files === null && doc.notes.length === 0 ? null : filesCard(doc.files),
        ignoredCard(doc),
        aboutNotes(true),
      ]),
      'The repository files, and about notes',
    ),
  ]
}
