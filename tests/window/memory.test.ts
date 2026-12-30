// The Memory screen drawn from fixtures: the list of repositories, one repository's notes, the empty and unreadable
// states, that a note's text is only ever a text node, that the screen holds no control that writes, and the address
// the page routes it by. Fixtures are synthetic (acme/api).

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Fake = { name: string; attrs: Record<string, string>; kids: (Fake | string)[] }
type Doc = { createElement(tag: string): Fake & Methods; createTextNode(text: string): string }
type Methods = {
  style: { setProperty(name: string, value: string): void }
  setAttribute(name: string, value: string): void
  appendChild(child: Fake | string): void
}
type MemoryScreen = {
  memoryIndexView(doc: unknown): Node[]
  memoryRepoView(doc: unknown, now: number, ui?: { noteDraft?: string }): Node[]
  noteCount(text: string): string
  noteOver(text: string): boolean
}
type Render = {
  toDom(doc: Doc, node: Node | string): Fake | string
  parseRoute(hash: string): Record<string, unknown>
}
let screen: MemoryScreen
let render: Render
before(async () => {
  screen = (await import(pathToFileURL(join(FOLDER, 'memory.js')).href)) as MemoryScreen
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const NOW = Date.parse('2026-12-11T18:10:00.000Z')
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>"\'&'

const flat = (nodes: (Node | string | null)[]): Node[] => {
  const out: Node[] = []
  const visit = (node: Node | string | null): void => {
    if (node === null || typeof node === 'string') return
    out.push(node)
    node.children.forEach(visit)
  }
  nodes.forEach(visit)
  return out
}
const textOf = (node: Node | string | null): string =>
  node === null ? '' : typeof node === 'string' ? node : node.children.map(textOf).join('')
const said = (nodes: Node[]): string => nodes.map(textOf).join(' | ')

const doc: Doc & { querySelector: () => { namespaceURI: string }; createElementNS: unknown } = {
  createTextNode: (text) => text,
  querySelector: () => ({ namespaceURI: 'svg' }),
  createElementNS: (_namespace: string, name: string) => doc.createElement(name),
  createElement: (name) => {
    const element: Fake & Methods = {
      name,
      attrs: {},
      kids: [],
      style: { setProperty: () => undefined },
      setAttribute(attr, value) {
        element.attrs[attr] = value
      },
      appendChild(child) {
        element.kids.push(child)
      },
    }
    return element
  },
}
function built(nodes: Node[]): { elements: Fake[]; texts: string[] } {
  const elements: Fake[] = []
  const texts: string[] = []
  const walk = (node: Fake | string): void => {
    if (typeof node === 'string') texts.push(node)
    else {
      elements.push(node)
      node.kids.forEach(walk)
    }
  }
  for (const node of nodes) walk(render.toDom(doc, node))
  return { elements, texts }
}

const note = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'm-3f9a1c20',
  fact: 'SQL migrations are applied by hand',
  from: 'remember',
  knownOrigin: true,
  written: '2026-12-11T18:02:11Z',
  lastUsed: 'never',
  lastUsedAt: null,
  reviews: 0,
  setAside: 0,
  categories: null,
  paths: null,
  broad: true,
  reachesReview: true,
  ...over,
})
const repoDoc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  repository: 'acme/api',
  notes: [note()],
  ignored: [],
  unreadable: null,
  reviewLimit: 50,
  capped: false,
  usageKnown: true,
  omitted: 0,
  files: null,
  ...over,
})

describe('the figures over one repository’s notes', () => {
  const figuresOf = (over: Record<string, unknown>): string[] =>
    flat(screen.memoryRepoView(repoDoc(over), NOW))
      .filter((n) => n.attrs['class'] === 'strip-cell')
      .map((cell) => cell.children.map(textOf).join(' / '))

  it('counts the notes, those given to reviews, what they set aside and names the newest', () => {
    const cells = figuresOf({
      notes: [
        note({ written: '2026-12-09T18:10:00.000Z', setAside: 2 }),
        note({ id: 'n2', setAside: 1, reachesReview: false }),
      ],
      omitted: 1,
    })
    assert.equal(cells.length, 4)
    assert.match(cells[0] ?? '', /^Notes \/ 3 /)
    assert.match(cells[1] ?? '', /^Given to reviews \/ 1 /)
    assert.match(cells[2] ?? '', /^Findings set aside \/ 3 \/ by the notes shown here/)
    assert.match(cells[3] ?? '', /^Newest note \/ 2 d/)
  })

  it('says none or unknown, and keeps its four places', () => {
    assert.match(figuresOf({ notes: [] })[3] ?? '', /– \/ none yet/)
    const unread = figuresOf({ notes: [], unreadable: 'it cannot be read' })
    assert.deepEqual(
      unread.slice(0, 3).map((cell) => cell.split(' / ')[1]),
      ['Unknown', 'Unknown', 'Unknown'],
    )
    assert.equal(figuresOf({ notes: [note({ setAside: null })] })[2]?.split(' / ')[1], 'Unknown')
  })
})

describe('the list of repositories', () => {
  it('says what a note does and how to add and remove one, and links each repository', () => {
    const view = screen.memoryIndexView({
      repositories: [
        { repository: 'acme/api', notes: 2 },
        { repository: 'acme/old', notes: null },
      ],
      problem: null,
    })
    const text = said(view)
    assert.ok(text.includes('Every review of the repository is told its notes.'))
    assert.ok(
      text.includes('A note can set a finding aside, but never one about security.'),
      'what a note cannot do',
    )
    assert.match(text, /for a sensitive file, and for any file where the same review found/)
    assert.ok(text.includes('Open a repository to add or remove its notes.'))
    assert.ok(text.includes('prowlet remember <owner/repo> "<fact>"'))
    const links = flat(view).filter((n) => n.tag === 'a')
    assert.deepEqual(
      links.map((a) => a.attrs['href']),
      ['#/memory/acme/api', '#/memory/acme/old'],
    )
    assert.ok(text.includes('Could not be read as notes'))
  })

  it('lists a repository with no notes yet with 0, linked to its page, and says one that is not listed needs a terminal', () => {
    const view = screen.memoryIndexView({
      repositories: [{ repository: 'acme/new', notes: 0 }],
      problem: null,
    })
    const text = said(view)
    assert.ok(text.includes('acme/new'))
    assert.ok(text.includes('0'))
    assert.equal(text.includes('No notes yet'), false)
    assert.deepEqual(
      flat(view)
        .filter((n) => n.tag === 'a')
        .map((a) => a.attrs['href']),
      ['#/memory/acme/new'],
    )
    assert.ok(text.includes('For one that is not listed yet, use a terminal'))
  })

  it('has an empty state that says how to add the first note', () => {
    const text = said(screen.memoryIndexView({ repositories: [], problem: null }))
    assert.ok(text.includes('No notes yet'))
    assert.ok(text.includes('prowlet remember <owner/repo> "<fact>"'))
  })

  it('says the folder could not be read in its own sentence, with no empty state and no count', () => {
    const view = screen.memoryIndexView({
      repositories: [],
      problem: 'The notes folder could not be read just now.',
    })
    const text = said(view)
    assert.ok(text.includes('The notes folder could not be read just now.'))
    assert.equal(text.includes('No notes yet'), false)
    assert.equal(
      flat(view).some((n) => n.attrs['class'] === 'count'),
      false,
    )
    assert.equal(
      flat(view).some((n) => n.tag === 'table'),
      false,
    )
  })
})

describe('the figures over the repositories', () => {
  const cells = (repositories: unknown[]): string[] =>
    flat(screen.memoryIndexView({ repositories, problem: null }))
      .filter((n) => n.attrs['class'] === 'strip-cell')
      .map((n) => said([n]).replaceAll('|', ''))

  it('counts the notes and what they set aside, over the repositories that can be read', () => {
    const repositories = [
      { repository: 'acme/api', notes: 2, setAside: 3 },
      { repository: 'acme/web', notes: 0 },
      { repository: 'acme/old', notes: null },
    ]
    assert.deepEqual(cells(repositories), [
      'Notes2kept for your repositories',
      'With notes1repositories that have one',
      'Repositories3listed here',
      'Findings set aside3by the notes kept now',
    ])
    assert.deepEqual(cells([]), [
      'Notes0kept for your repositories',
      'With notes0repositories that have one',
      'Repositories0listed here',
      'Findings set aside0by the notes kept now',
    ])
  })
})

describe("one repository's notes", () => {
  it('shows each note with its id, text, source, time, use and what it may set aside', () => {
    const view = screen.memoryRepoView(
      repoDoc({
        notes: [
          note({
            lastUsed: '2026-12-11T18:05:00Z (3 reviews)',
            lastUsedAt: '2026-12-11T18:05:00Z',
            reviews: 3,
            setAside: 2,
            categories: ['reliability'],
            paths: ['src/**'],
            broad: false,
          }),
          note({ id: 'm-11111111', fact: 'plain', knownOrigin: false, from: 'edited by hand' }),
        ],
      }),
      NOW,
    )
    const text = said(view)
    for (const part of [
      'm-3f9a1c20',
      'SQL migrations are applied by hand',
      'kept with prowlet remember',
      'categories reliability · paths src/**',
      'm-11111111',
      'from edited by hand (not an origin this version writes)',
      'Any finding not about security',
    ]) {
      assert.ok(text.includes(part), part)
    }
    const rows = flat(view).filter((n) => n.tag === 'tr')
    assert.equal(rows.length, 3)
    const cells = (row: Node): string[] =>
      row.children.filter((c): c is Node => typeof c !== 'string').map((c) => textOf(c))
    assert.ok(cells(rows[1] as Node)[0]?.includes('m-3f9a1c20, kept with'))
    assert.equal(cells(rows[1] as Node)[1], '3')
    assert.equal(cells(rows[1] as Node)[2], '2')
    assert.ok(cells(rows[2] as Node)[0]?.includes('Last given to a review: Never'))
  })

  it('says how a note was kept in words, and the raw origin for anything else', () => {
    const text = said(
      screen.memoryRepoView(
        repoDoc({
          notes: [
            note({
              id: 'm-aaaaaaaa',
              from: 'dismiss-finding acme/api#412 F2 (major, tests, src/a.ts) at 2026-12-11T18:02:11Z',
            }),
            note({ id: 'm-bbbbbbbb', from: 'dismiss-finding' }),
          ],
        }),
        NOW,
      ),
    )
    assert.ok(text.includes('kept when you dismissed a finding on acme/api#412'))
    assert.equal(text.includes('from dismiss-finding acme'), false)
    assert.ok(text.includes('from dismiss-finding'), 'a bare origin stays as written')
  })

  it('puts the date alone under the relative time and the full date and time in the title', () => {
    const view = screen.memoryRepoView(
      repoDoc({ notes: [note({ lastUsedAt: '2026-12-11T18:05:00Z' })] }),
      NOW,
    )
    const times = flat(view).filter((n) => n.tag === 'time')
    assert.equal(times.length, 2)
    for (const t of times) {
      assert.match(String(t.attrs['title']), /2026.*\d:\d\d/)
      const abs = t.children.find((c): c is Node => typeof c !== 'string')
      assert.ok(abs !== undefined && abs.attrs['class'] === 'abs')
      assert.match(textOf(abs), /^[A-Z][a-z]{2} \d{1,2}, 2026$/)
      assert.equal(textOf(t).includes(':'), false, 'no clock time in the cell itself')
    }
  })

  it('shows Unknown, never 0, for the figures when the state database could not be read', () => {
    const view = screen.memoryRepoView(
      repoDoc({
        usageKnown: false,
        notes: [note({ lastUsed: 'unknown (x)', reviews: null, setAside: null })],
      }),
      NOW,
    )
    const row = flat(view).filter((n) => n.tag === 'tr')[1] as Node
    const cells = row.children.filter((c): c is Node => typeof c !== 'string').map((c) => textOf(c))
    assert.deepEqual(cells.slice(1, 3), ['Unknown', 'Unknown'])
    assert.ok(cells[0]?.includes('Last given to a review: Unknown'))
  })

  it('says how many older notes a long file holds that are not shown', () => {
    const text = said(screen.memoryRepoView(repoDoc({ omitted: 4800 }), NOW))
    assert.ok(text.includes('4800 older notes are not shown here; the newest 1 are.'))
    assert.equal(said(screen.memoryRepoView(repoDoc(), NOW)).includes('not shown here'), false)
  })

  it('shows a 500-character note whole, in a cell that wraps', () => {
    const long = 'word '.repeat(99) + 'end!!'
    assert.equal(long.length, 500)
    const view = screen.memoryRepoView(repoDoc({ notes: [note({ fact: long })] }), NOW)
    const cell = flat(view).find((n) => String(n.attrs['class'] ?? '').includes('note-fact'))
    assert.ok(cell !== undefined)
    assert.ok(textOf(cell).includes(long))
  })

  it('has an empty state for a repository with no notes', () => {
    const text = said(screen.memoryRepoView(repoDoc({ notes: [] }), NOW))
    assert.ok(text.includes('No notes yet'))
    assert.equal(
      flat(screen.memoryRepoView(repoDoc({ notes: [] }), NOW)).some((n) => n.tag === 'table'),
      false,
    )
  })

  it('says a file that cannot be read is its own problem and lists no notes', () => {
    const sentence = 'The notes for this repository could not be read as notes.'
    const view = screen.memoryRepoView(repoDoc({ notes: [], unreadable: sentence }), NOW)
    assert.ok(said(view).includes(sentence))
    assert.equal(said(view).includes('No notes yet'), false)
  })

  it('lists the entries PRowlet does not use with their line and the reason in plain words', () => {
    const text = said(
      screen.memoryRepoView(
        repoDoc({
          ignored: [
            { line: 14, why: 'no provenance' },
            { line: 20, why: 'names security' },
            { line: 31, why: 'not a valid note' },
          ],
        }),
        NOW,
      ),
    )
    assert.ok(text.includes('Line 14: it has no usable from: line'))
    assert.ok(text.includes('It stays in the file as it is.'))
    assert.ok(text.includes('Line 20: its categories: line names security'))
    assert.ok(text.includes('Line 31: it is not in the notes format'))
    assert.equal(text.includes('no provenance'), false)
  })

  it('says which notes a review is not given when the file holds more than the limit', () => {
    const text = said(
      screen.memoryRepoView(
        repoDoc({ notes: [note({ reachesReview: false })], capped: true }),
        NOW,
      ),
    )
    assert.ok(text.includes('Not given to reviews: only the newest 50 notes are.'))
    assert.ok(text.includes('a review is given only the newest 50'))
  })

  it('says the use figures are unknown when the state database could not be read', () => {
    const text = said(screen.memoryRepoView(repoDoc({ usageKnown: false }), NOW))
    assert.ok(text.includes('the use figures are unknown'))
  })

  it("shows the repository's own files under a heading that says they never set a finding aside", () => {
    const view = screen.memoryRepoView(
      repoDoc({
        files: {
          number: 9,
          at: '2026-12-11T17:00:00.000Z',
          files: [
            { name: 'AGENTS.md', words: 'Used whole', chars: 1200, leftOut: null },
            { name: 'README.md', words: 'Used, cut at the size limit', chars: 800, leftOut: 300 },
          ],
        },
      }),
      NOW,
    )
    const text = said(view)
    assert.ok(text.includes('inform reviews only'))
    assert.ok(text.includes('never set a finding aside'))
    assert.ok(text.includes('pull request #9'))
    assert.ok(text.includes('AGENTS.md') && text.includes('Used, cut at the size limit'))
    const none = said(screen.memoryRepoView(repoDoc(), NOW))
    assert.ok(none.includes('read none of its own files'))
  })
})

describe('what the page draws', () => {
  it('returns only nodes, never a hole, so the page can build every one', () => {
    const views = [
      screen.memoryIndexView({ repositories: [], problem: null }),
      screen.memoryRepoView(repoDoc(), NOW),
      screen.memoryRepoView(repoDoc({ notes: [], unreadable: 'x' }), NOW),
    ]
    for (const view of views) {
      for (const node of view) assert.ok(node !== null && typeof node === 'object')
      assert.doesNotThrow(() => built(view))
    }
  })
})

describe('a note is text and the screen draws it only as text', () => {
  it('draws hostile note text, repository names and reasons as text nodes, never as elements', () => {
    const view = [
      ...screen.memoryRepoView(
        repoDoc({
          repository: 'acme/api',
          notes: [note({ fact: HOSTILE, from: HOSTILE })],
          ignored: [{ line: 3, why: HOSTILE }],
          unreadable: null,
          files: {
            number: 1,
            at: '2026-12-11T17:00:00.000Z',
            files: [{ name: HOSTILE, words: HOSTILE, chars: null, leftOut: null }],
          },
        }),
        NOW,
      ),
      ...screen.memoryIndexView({
        repositories: [{ repository: HOSTILE, notes: 1 }],
        problem: HOSTILE,
      }),
    ]
    const { elements, texts } = built(view)
    assert.ok(texts.includes(HOSTILE), 'the note is a text node')
    assert.equal(
      elements.some((e) => ['img', 'script', 'iframe', 'style'].includes(e.name)),
      false,
    )
    assert.equal(
      elements.some((e) => Object.keys(e.attrs).some((a) => a.startsWith('on') || a === 'style')),
      false,
    )
    for (const e of elements) {
      if (e.attrs['href'] !== undefined)
        assert.match(e.attrs['href'], /^#\/memory(\/[\w.-]+\/[\w.-]+)?$/)
    }
  })

  it('has no control on the list of repositories, and on a repository page only the field that keeps a note and the buttons that keep and remove one', () => {
    const index = screen.memoryIndexView({
      repositories: [{ repository: 'acme/api', notes: 1 }],
      problem: null,
    })
    for (const n of flat(index)) {
      assert.equal(['button', 'form', 'input', 'textarea', 'select'].includes(n.tag), false, n.tag)
      assert.equal('data-action' in n.attrs, false)
    }
    for (const over of [{ ignored: [{ line: 3, why: 'no provenance' }] }, { notes: [] }, {}]) {
      for (const n of flat(screen.memoryRepoView(repoDoc(over), NOW))) {
        assert.equal(['form', 'input', 'select'].includes(n.tag), false, n.tag)
        if (n.tag === 'button') {
          assert.ok(['add-note', 'remove-note'].includes(String(n.attrs['data-action'])))
        }
      }
    }
  })

  it('draws the add field with its limit, the typed text back in it, and one Remove on each note', () => {
    const none = flat(screen.memoryRepoView(repoDoc(), NOW))
    const fields = none.filter((n) => n.tag === 'textarea')
    assert.equal(fields.length, 1)
    assert.equal(fields[0]?.attrs['id'], 'note-text')
    assert.deepEqual(fields[0]?.children, [])
    const text = said(screen.memoryRepoView(repoDoc(), NOW))
    assert.ok(text.includes('up to 500 characters'), 'the limit is on the label')
    assert.ok(text.includes('0 of 500 characters'), 'and under the field')
    const typed = screen.memoryRepoView(repoDoc(), NOW, { noteDraft: 'Retries are on purpose' })
    assert.deepEqual(flat(typed).find((n) => n.tag === 'textarea')?.children, [
      'Retries are on purpose',
    ])
    assert.ok(said(typed).includes('22 of 500 characters'))
    const add = flat(typed).filter((n) => n.attrs['data-action'] === 'add-note')
    assert.equal(add.length, 1)
    assert.equal(add[0]?.attrs['data-repo'], 'acme/api')
    const two = flat(
      screen.memoryRepoView(repoDoc({ notes: [note(), note({ id: 'm-00000002' })] }), NOW),
    ).filter((n) => n.attrs['data-action'] === 'remove-note')
    assert.deepEqual(
      two.map((b) => b.attrs['data-note']),
      ['m-3f9a1c20', 'm-00000002'],
    )
  })

  it('says before the click that the text is over the limit: the count in words and colour, the button off, the field tied to the count', () => {
    const over = screen.memoryRepoView(repoDoc(), NOW, { noteDraft: 'x'.repeat(501) })
    const count = flat(over).find((n) => n.attrs['id'] === 'note-count')
    assert.equal(textOf(count ?? null), '501 of 500 characters: 1 too many')
    assert.equal(count?.attrs['class'], 'field-note over')
    const field = flat(over).find((n) => n.tag === 'textarea')
    assert.equal(field?.attrs['aria-describedby'], 'note-count')
    const button = flat(over).find((n) => n.attrs['data-action'] === 'add-note')
    assert.equal(button?.attrs['disabled'], 'true')
    const ok = screen.memoryRepoView(repoDoc(), NOW, { noteDraft: 'x'.repeat(500) })
    assert.equal(flat(ok).find((n) => n.attrs['id'] === 'note-count')?.attrs['class'], 'field-note')
    assert.equal(
      flat(ok).find((n) => n.attrs['data-action'] === 'add-note')?.attrs['disabled'],
      null,
    )
    assert.equal(screen.noteOver('x'.repeat(500)), false)
    assert.equal(screen.noteOver('\u{1F600}'.repeat(501)), true)
  })

  it('has the add form in the notes card and the button in the primary style', () => {
    const view = screen.memoryRepoView(repoDoc(), NOW)
    const form = flat(view).find((n) => String(n.attrs['class']).includes('note-form'))
    assert.ok(form !== undefined)
    const button = flat(view).find((n) => n.attrs['data-action'] === 'add-note')
    assert.ok(String(button?.attrs['class']).split(' ').includes('primary'))
  })

  it('counts characters the way the command does: one for each character, not each code unit', () => {
    assert.equal(screen.noteCount('😀😀'), '2 of 500 characters')
    assert.equal(screen.noteCount(''), '0 of 500 characters')
  })

  it('draws the add field for a repository with no notes and one whose file is unreadable', () => {
    for (const over of [{ notes: [] }, { notes: [], unreadable: 'x' }]) {
      const view = screen.memoryRepoView(repoDoc(over), NOW)
      assert.equal(flat(view).filter((n) => n.tag === 'textarea').length, 1)
    }
  })

  it('has no way in its own source to write markup, run text or load another origin', () => {
    const code = readFileSync(join(FOLDER, 'memory.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    for (const banned of [
      /innerHTML/,
      /outerHTML/,
      /insertAdjacentHTML/,
      /document\.write/,
      /\beval\s*\(/,
      /new Function/,
      /\bfetch\s*\(/,
      /https?:\/\//,
    ]) {
      assert.equal(banned.test(code), false, `memory.js holds ${String(banned)}`)
    }
  })
})

describe('the addresses', () => {
  it('routes #/memory and #/memory/<owner>/<repo> to their own reads, and nothing else', () => {
    assert.deepEqual(render.parseRoute('#/memory'), {
      name: 'memory',
      title: 'Memory',
      api: '/api/memory',
    })
    const repo = render.parseRoute('#/memory/acme/api')
    assert.equal(repo['name'], 'memory')
    assert.equal(repo['repo'], 'acme/api')
    assert.equal(repo['api'], '/api/memory/acme/api')
    for (const hash of [
      '#/memory/acme/..',
      '#/memory/../api',
      '#/memory/a',
      '#/memory/a/b/c',
      '#/memory/a b/c',
    ]) {
      assert.equal(render.parseRoute(hash)['name'], 'home', hash)
    }
  })
})
