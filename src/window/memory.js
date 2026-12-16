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
  panel,
  removeNoteButton,
  charCount,
  countWords,
  NOTE_MAX,
} from './render.js'
import { title } from './screens.js'

export const MEMORY_HREF = '#/memory'
/** The address of one repository's notes. */
export const memoryHref = (repo) => `#/memory/${repo}`

const WHAT_A_NOTE_DOES =
  'A note is told to every review of its repository. It may set a finding aside, but never one about security.'
const WHAT_A_NOTE_CANNOT =
  'That includes findings on security-sensitive files, and in any file where the same review found a security problem.'
/** What the page says about changing notes: here on a repository's page, or in a terminal. */
const howTo = (onRepoPage) => [
  onRepoPage
    ? 'Add one below, or in a terminal: '
    : 'Open a repository to add or remove its notes. One that PRowlet has no review or note for yet is not listed; keep its first note in a terminal: ',
  h('code', {}, 'prowlet remember <owner/repo> "<fact>"'),
  onRepoPage
    ? '. Remove one on its row, or with '
    : ". Remove one on its repository's page, or with ",
  h('code', {}, 'prowlet memory remove <id>'),
  '.',
]
const EMPTY = [
  'No notes yet. Add one in a terminal with ',
  h('code', {}, 'prowlet remember <owner/repo> "<fact>"'),
  '; every review of that repository is then told it.',
]
const EMPTY_HERE = ['No notes yet. Add one below; every review of this repository is then told it.']
const REFRESH_WORDS = 'Your notes are read again about every ten seconds.'

const intro = (onRepoPage) => [
  h('p', { class: 'big' }, WHAT_A_NOTE_DOES),
  h('p', { class: 'quiet' }, WHAT_A_NOTE_CANNOT),
  h('p', { class: 'quiet' }, ...howTo(onRepoPage)),
]

/** The list of repositories that have notes. */
export function memoryIndexView(doc) {
  const repos = doc.repositories
  if (doc.problem !== null) {
    return [
      title('Memory'),
      ...intro(false),
      h('p', { class: 'quiet', role: 'alert' }, doc.problem),
      h('p', { class: 'quiet' }, REFRESH_WORDS),
    ]
  }
  return compact([
    title('Memory'),
    ...intro(false),
    panel(
      'mem-repos-h',
      'Repositories with notes',
      repos.length,
      repos.length === 0
        ? h('p', { class: 'panel-text quiet' }, ...EMPTY)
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
                  h('th', { scope: 'col' }, 'Repository'),
                  h('th', { scope: 'col' }, 'Notes'),
                ),
              ),
              h(
                'tbody',
                {},
                repos.map((r) =>
                  h(
                    'tr',
                    {},
                    h(
                      'td',
                      {},
                      h(
                        'a',
                        {
                          class: 'mono',
                          href: memoryHref(r.repository),
                          'data-key': `mem-${r.repository}`,
                        },
                        r.repository,
                      ),
                    ),
                    h('td', {}, r.notes === null ? 'Could not be read as notes' : String(r.notes)),
                  ),
                ),
              ),
            ),
          ),
    ),
    h('p', { class: 'quiet' }, REFRESH_WORDS),
  ])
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
    h('td', {}, h('span', { class: 'mono' }, note.id)),
    h(
      'td',
      { class: 'note-fact' },
      h('span', {}, note.fact),
      h('span', { class: 'note-meta' }, originWords(note)),
      note.reachesReview
        ? null
        : h(
            'span',
            { class: 'note-meta' },
            `Not given to reviews: only the newest ${limit} notes are.`,
          ),
      h('span', { class: 'note-actions' }, removeNoteButton(`remove-${note.id}`, repo, note.id)),
    ),
    h('td', {}, whenNode(note.written, now)),
    h('td', {}, lastUsedNode(note, now)),
    h('td', {}, figure(note.reviews)),
    h('td', {}, figure(note.setAside)),
    h('td', { class: 'note-scope' }, appliesTo(note)),
  )
}

const NOTE_COLUMNS = [
  'Id',
  'Note',
  'Written',
  'Last given to a review',
  'Reviews',
  'Findings set aside',
  'May set aside',
]

function notesPanel(doc, now) {
  const note = (text) => h('p', { class: 'panel-text quiet' }, text)
  if (doc.unreadable !== null) return panel('mem-notes-h', 'Notes', null, note(doc.unreadable))
  if (doc.notes.length === 0) {
    return panel('mem-notes-h', 'Notes', 0, h('p', { class: 'panel-text quiet' }, ...EMPTY_HERE))
  }
  return panel(
    'mem-notes-h',
    'Notes',
    doc.notes.length + doc.omitted,
    h(
      'div',
      { class: 'tw' },
      h(
        'table',
        { class: 'note-table' },
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            NOTE_COLUMNS.map((c) => h('th', { scope: 'col' }, c)),
          ),
        ),
        h(
          'tbody',
          {},
          doc.notes.map((n) => noteRow(n, doc.reviewLimit, now, doc.repository)),
        ),
      ),
    ),
    doc.usageKnown
      ? null
      : note(
          'PRowlet could not read its record of reviews just now, so the use figures are unknown.',
        ),
    doc.omitted > 0
      ? note(
          `${doc.omitted} older ${doc.omitted === 1 ? 'note is' : 'notes are'} not shown here; the newest ${doc.notes.length} are.`,
        )
      : null,
    doc.capped
      ? note(
          `This repository holds more than ${doc.reviewLimit} notes; a review is given only the newest ${doc.reviewLimit}.`,
        )
      : null,
  )
}

const IGNORED_WHY = {
  'no provenance': 'it has no usable from: line, so it does not say where it came from',
  'not a valid note':
    'it is not in the notes format (its id, fact, date or a categories: or paths: line is wrong)',
  'names security': 'its categories: line names security, which a note may never set aside',
}

function ignoredPanel(doc) {
  if (doc.ignored.length === 0) return null
  return panel(
    'mem-ignored-h',
    'Entries PRowlet does not use',
    doc.ignored.length,
    doc.ignored.map((entry) =>
      h(
        'p',
        { class: 'panel-text' },
        `Line ${entry.line}: ${IGNORED_WHY[entry.why] ?? entry.why}. It stays in the file as it is.`,
      ),
    ),
  )
}

const FILES_WORDS =
  "These come from the repository's own files and inform reviews only. They never set a finding aside."

function filesPanel(files) {
  const heading = 'Files from the repository, last review'
  if (files === null || files.files.length === 0) {
    return panel(
      'mem-files-h',
      heading,
      null,
      h('p', { class: 'panel-text quiet' }, FILES_WORDS),
      h(
        'p',
        { class: 'panel-text quiet' },
        'The last review of this repository read none of its own files, or none is recorded.',
      ),
    )
  }
  return panel(
    'mem-files-h',
    heading,
    null,
    h('p', { class: 'panel-text quiet' }, FILES_WORDS),
    h(
      'p',
      { class: 'panel-text quiet' },
      `From the review of pull request #${files.number}, kept ${absoluteTime(files.at)}.`,
    ),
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
            ['File', 'What happened', 'Characters used', 'Characters left out'].map((c) =>
              h('th', { scope: 'col' }, c),
            ),
          ),
        ),
        h(
          'tbody',
          {},
          files.files.map((f) =>
            h(
              'tr',
              {},
              h('td', {}, h('span', { class: 'mono' }, f.name)),
              h('td', {}, f.words),
              h('td', {}, f.chars === null ? '' : String(f.chars)),
              h('td', {}, f.leftOut === null ? '' : String(f.leftOut)),
            ),
          ),
        ),
      ),
    ),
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
function addNotePanel(doc, draft) {
  return panel(
    'mem-add-h',
    'Keep a note',
    null,
    h(
      'div',
      { class: 'dialog-field note-form panel-text' },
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
        'p',
        { class: noteOver(draft) ? 'field-note over' : 'field-note', id: 'note-count' },
        noteCount(draft),
      ),
      h(
        'div',
        { class: 'finding-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn small pri',
            'data-key': 'add-note',
            'data-action': 'add-note',
            'data-repo': doc.repository,
            disabled: noteOver(draft) ? 'true' : null,
          },
          'Keep this note',
        ),
      ),
    ),
  )
}

/** One repository's notes, the entries set aside and what its own files gave the last review. `ui.noteDraft` is the text in the add field. */
export function memoryRepoView(doc, now, ui = {}) {
  return compact([
    h(
      'p',
      { class: 'crumb' },
      h('a', { href: MEMORY_HREF, 'data-key': 'mem-back' }, 'Memory'),
      h('span', {}, doc.repository),
    ),
    title(doc.repository),
    ...intro(true),
    addNotePanel(doc, ui.noteDraft ?? ''),
    notesPanel(doc, now),
    ignoredPanel(doc),
    doc.files === null && doc.notes.length === 0 ? null : filesPanel(doc.files),
    h('p', { class: 'quiet' }, REFRESH_WORDS),
  ])
}
