// What a real day's data showed: each case the window got wrong with many reviews and long names.

import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { before, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const FOLDER = join(dirname(fileURLToPath(import.meta.url)), '../../../src/window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Tree = Node | string | null | (Node | string | null)[]

let render: {
  repoName(repo: string): Node
  ownerless(repos: string[]): (repo: string) => string
  severityParts(counts: object): Node[]
  shortFigure(words: string | null): Tree
  shortWhy(why: string | null): string | null
}
let status: { situationOf(doc: object): { words: string } | null }
let pull: {
  summaryLine(detail: object): string
  passPanel(detail: object): Tree
}
let home: { compactDuration(ms: number): string }

before(async () => {
  const load = async (name: string): Promise<unknown> =>
    import(pathToFileURL(join(FOLDER, name)).href)
  render = (await load('render.js')) as typeof render
  status = (await load('pullStatus.js')) as typeof status
  pull = (await load('pull.js')) as typeof pull
  home = (await load('home.js')) as typeof home
})

const textOf = (node: Tree): string => {
  if (node === null) return ''
  if (typeof node === 'string') return node
  return (Array.isArray(node) ? node : node.children).map(textOf).join('')
}

describe("a table's figures and narrow words", () => {
  it('writes a time under a minute short, and says it whole to a screen reader', () => {
    const [seen, said] = render.shortFigure(home.compactDuration(20_000)) as Node[]
    assert.equal(textOf(seen ?? null), '<1 m')
    assert.equal(seen?.attrs['aria-hidden'], 'true')
    assert.equal(textOf(said ?? null), 'under 1 minute')
    assert.equal(render.shortFigure('3 m'), '3 m')
    assert.equal(home.compactDuration(20_000), 'under 1 m', 'a sentence keeps its words')
  })

  it('puts the reason a Comment was not an approval first', () => {
    assert.equal(
      render.shortWhy('Not approved because: approving is not turned on for this repository.'),
      'Approving is not turned on for this repository.',
    )
    assert.equal(render.shortWhy('did not finish'), 'did not finish')
  })

  it('counts nits in the plural', () => {
    assert.match(textOf(render.severityParts({ nit: 4 })), /4 nits/)
    assert.match(textOf(render.severityParts({ nit: 1 })), /1 nit$/)
  })
})

describe('repository names', () => {
  it('draws the owner, the slash and the name apart, so each gives way in turn', () => {
    const parts = render.repoName('acmecorp/shop_server').children as Node[]
    assert.deepEqual(
      parts.map((p) => [p.attrs['class'], textOf(p)]),
      [
        ['rhead', 'acmecorp'],
        ['rslash', '/'],
        ['rtail', 'shop_server'],
      ],
    )
  })

  it('leaves the owner out of a side list only when all share it', () => {
    const one = render.ownerless(['acmecorp/shop_server', 'acmecorp/shop_identity'])
    assert.equal(one('acmecorp/shop_server'), 'shop_server')
    const two = render.ownerless(['acmecorp/shop_server', 'acme/api'])
    assert.equal(two('acmecorp/shop_server'), 'acmecorp/shop_server')
  })
})

const sha = 'a'.repeat(40)
const detail = (over: object = {}) => ({
  headSha: sha,
  postedKind: 'approval',
  gate: 'REVISE',
  counts: { minor: 1 },
  reasons: [],
  passes: [],
  totalMs: null,
  filesInFull: [],
  filesDiffOnly: [],
  ...over,
})

describe('an approval with small findings', () => {
  it('does not say something needs fixing', () => {
    const line = pull.summaryLine(detail())
    assert.match(line, /what was found can follow later/)
    assert.doesNotMatch(line, /needs fixing/)
    const read = textOf(pull.passPanel(detail()))
    assert.doesNotMatch(read, /above a nit/)
    assert.match(pull.summaryLine(detail({ postedKind: 'comment' })), /something needs fixing/)
    assert.match(pull.summaryLine(detail({ gate: 'PASS' })), /nothing serious found/)
  })
})

describe('the chip over a pull request', () => {
  const doc = (over: object = {}) => ({
    jobs: [{ state: 'dropped', headSha: 'b'.repeat(40) }],
    detail: detail({ postedKind: 'comment', counts: {} }),
    outcomes: [],
    notifications: [],
    story: { ended: 'merged' },
    ...over,
  })

  it('says what the kept review did when a newer one was dropped because the pull request ended', () => {
    assert.equal(status.situationOf(doc())?.words, 'Commented')
  })

  it('still says Dropped when the pull request is open, or nothing was kept', () => {
    assert.equal(status.situationOf(doc({ story: { ended: null } }))?.words, 'Dropped')
    assert.equal(status.situationOf(doc({ detail: null }))?.words, 'Dropped')
  })

  it('calls a posted Comment with no finding Commented', () => {
    const done = doc({ jobs: [{ state: 'done', headSha: sha }], story: { ended: null } })
    assert.equal(status.situationOf(done)?.words, 'Commented')
  })
})
