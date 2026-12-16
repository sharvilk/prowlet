// The Memory screen: the notes the owner keeps about each repository, read only. Pure functions: data from the local
// API in, nodes out. Adding and removing a note is done in the terminal; nothing here writes. A note's text is the
// owner's own but is only ever drawn as text.
import { absoluteTime, compact, h, panel, timeNode } from './render.js'

const title = (text) =>
  h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'lh' }, text)

export const MEMORY_HREF = '#/memory'
/** The address of one repository's notes. */
export const memoryHref = (repo) => `#/memory/${repo}`

const WHAT_A_NOTE_DOES =
  'A note is told to every review of its repository. It may set a finding aside, never a security one.'
const HOW_TO = [
  'Add one in a terminal: ',
  h('code', {}, 'prowlet remember <owner/repo> "<fact>"'),
  '. Remove one: ',
  h('code', {}, 'prowlet memory remove <id>'),
  '. This window only shows them.',
]
const EMPTY = [
  'No notes yet. Add one in a terminal with ',
  h('code', {}, 'prowlet remember <owner/repo> "<fact>"'),
  '; every review of that repository is then told it.',
]
const REFRESH_WORDS = 'Your notes are read again about every ten seconds.'

const intro = () => [
  h('p', { class: 'big' }, WHAT_A_NOTE_DOES),
  h('p', { class: 'quiet' }, ...HOW_TO),
]

/** The list of repositories that have notes. */
export function memoryIndexView(doc) {
  const repos = doc.repositories
  return compact([
    title('Memory'),
    ...intro(),
    doc.problem === null ? null : h('p', { class: 'quiet', role: 'alert' }, doc.problem),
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

const APPLIES_TO_ANY = 'Any finding but a security one'

function appliesTo(note) {
  if (note.broad) return APPLIES_TO_ANY
  return [
    note.categories === null ? null : `categories ${note.categories.join(', ')}`,
    note.paths === null ? null : `paths ${note.paths.join(', ')}`,
  ]
    .filter((part) => part !== null)
    .join(' · ')
}

function lastUsedNode(note, now) {
  if (note.lastUsedAt !== null) return timeNode(note.lastUsedAt, now, true)
  return note.lastUsed === 'never' ? 'Never' : 'Unknown'
}

function noteRow(note, limit, now) {
  return h(
    'tr',
    {},
    h('td', {}, h('span', { class: 'mono' }, note.id)),
    h(
      'td',
      { class: 'note-fact' },
      h('span', {}, note.fact),
      h(
        'span',
        { class: 'note-meta' },
        `from ${note.from}`,
        note.knownOrigin ? '' : ' (not an origin this version writes)',
      ),
      note.reachesReview
        ? null
        : h(
            'span',
            { class: 'note-meta' },
            `Not given to reviews: only the newest ${limit} notes are.`,
          ),
    ),
    h('td', {}, timeNode(note.written, now, true) ?? note.written),
    h('td', {}, lastUsedNode(note, now)),
    h('td', {}, String(note.reviews)),
    h('td', {}, String(note.setAside)),
    h('td', {}, appliesTo(note)),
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
    return panel('mem-notes-h', 'Notes', 0, h('p', { class: 'panel-text quiet' }, ...EMPTY))
  }
  return panel(
    'mem-notes-h',
    'Notes',
    doc.notes.length,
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
            NOTE_COLUMNS.map((c) => h('th', { scope: 'col' }, c)),
          ),
        ),
        h(
          'tbody',
          {},
          doc.notes.map((n) => noteRow(n, doc.reviewLimit, now)),
        ),
      ),
    ),
    doc.usageKnown
      ? null
      : note(
          'PRowlet could not read its record of reviews just now, so the use figures are unknown.',
        ),
    doc.capped
      ? note(
          `This repository holds more than ${doc.reviewLimit} notes; a review is given only the newest ${doc.reviewLimit}.`,
        )
      : null,
  )
}

function ignoredPanel(doc) {
  if (doc.ignored.length === 0) return null
  return panel(
    'mem-ignored-h',
    'Entries PRowlet does not use',
    doc.ignored.length,
    h(
      'ul',
      { class: 'panel-text' },
      doc.ignored.map((entry) =>
        h('li', {}, `line ${entry.line} (${entry.why}); it stays in the file as it is`),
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

/** One repository's notes, the entries set aside and what its own files gave the last review. */
export function memoryRepoView(doc, now) {
  return compact([
    h(
      'p',
      { class: 'crumb' },
      h('a', { href: MEMORY_HREF, 'data-key': 'mem-back' }, 'Memory'),
      h('span', {}, doc.repository),
    ),
    title(doc.repository),
    ...intro(),
    notesPanel(doc, now),
    ignoredPanel(doc),
    doc.files === null && doc.notes.length === 0 ? null : filesPanel(doc.files),
    h('p', { class: 'quiet' }, REFRESH_WORDS),
  ])
}
